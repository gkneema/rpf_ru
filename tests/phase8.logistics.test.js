const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { getPool, query, closePool } = require('../src/config/db');
const { runMigrations } = require('../database/migrate');
const { seed: seedRolesPermissions } = require('../database/seeds/001_roles_permissions');
const { seed: seedGovernance } = require('../database/seeds/002_governance_defaults');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return setCookieHeader.split(';')[0];
}

async function loginAs(baseUrl, email, password) {
  const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  });
  assert.equal(res.status, 200, `Expected login success for ${email}`);
  const body = await res.json();
  return {
    cookie: extractCookie(res.headers.get('set-cookie')),
    csrfToken: body.data.csrfToken,
    user: body.data.user
  };
}

test('Phase 8 Event Logistics: rooms, capacity locking, check-in, substitutions, transfers & RBAC', async () => {
  await runMigrations();
  const pool = getPool();
  await seedRolesPermissions(pool);
  await seedGovernance(pool);

  const app = createApp({ enableSessionCleanup: false });
  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const suffix = Date.now();
  const createdEventIds = [];
  const createdTeacherIds = [];
  const createdSchoolIds = [];
  const createdUserIds = [];

  try {
    const adminEmail = (process.env.SEED_ADMIN_EMAIL || 'admin@grantme.local').trim().toLowerCase();
    const adminPassword = process.env.SEED_ADMIN_PASSWORD || 'ChangeMe123!';
    const admin = await loginAs(baseUrl, adminEmail, adminPassword);

    const counties = (await (await fetch(`${baseUrl}/api/v1/counties`, { headers: { Cookie: admin.cookie } })).json()).data;
    const categories = (
      await (await fetch(`${baseUrl}/api/v1/settings/school-categories`, { headers: { Cookie: admin.cookie } })).json()
    ).data;
    const countyA = counties[0];
    const countyB = counties[1];
    const catPrimary = categories[0];

    // Seed school + 4 teachers in County A
    const schoolRes = await fetch(`${baseUrl}/api/v1/schools`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
      body: JSON.stringify({
        county_id: countyA.id,
        school_category_id: catPrimary.id,
        name: `Logistics Primary ${suffix}`
      })
    });
    const school = (await schoolRes.json()).data;
    createdSchoolIds.push(school.id);

    async function createTeacher(name) {
      const res = await fetch(`${baseUrl}/api/v1/teachers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
        body: JSON.stringify({ school_id: school.id, full_name: name })
      });
      const t = (await res.json()).data;
      createdTeacherIds.push(t.id);
      return t;
    }

    const t1 = await createTeacher(`Log Teacher One ${suffix}`);
    const t2 = await createTeacher(`Log Teacher Two ${suffix}`);
    const t3 = await createTeacher(`Log Teacher Three ${suffix}`);
    const t4Sub = await createTeacher(`Log Substitute Four ${suffix}`);

    // Create Event A (County A) and Event B (County B)
    async function createEvent(countyId, title) {
      const res = await fetch(`${baseUrl}/api/v1/training-events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
        body: JSON.stringify({
          event_type: 'initial',
          county_id: countyId,
          title,
          venue: 'Main Training Center',
          start_date: '2026-08-01',
          end_date: '2026-08-02'
        })
      });
      assert.equal(res.status, 201);
      const ev = (await res.json()).data;
      createdEventIds.push(ev.id);
      return ev;
    }

    const eventA = await createEvent(countyA.id, `Logistics Event A ${suffix}`);
    const eventB = await createEvent(countyB.id, `Logistics Event B ${suffix}`);

    // Invite t1, t2, t3 to Event A
    const invRes = await fetch(`${baseUrl}/api/v1/training-events/${eventA.id}/invitations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
      body: JSON.stringify({ teacher_ids: [t1.id, t2.id, t3.id] })
    });
    assert.equal(invRes.status, 201);
    const invitations = (await invRes.json()).data.invitations;
    const inv1 = invitations.find((i) => i.teacher_id === t1.id);
    const inv2 = invitations.find((i) => i.teacher_id === t2.id);
    const inv3 = invitations.find((i) => i.teacher_id === t3.id);

    // Create event-scoped Logistics Admin for Event A + County A Master Trainer
    const roles = (await (await fetch(`${baseUrl}/api/v1/users/roles`, { headers: { Cookie: admin.cookie } })).json()).data;
    const logisticsRole = roles.find((r) => r.code === 'logistics_admin');
    const mtRole = roles.find((r) => r.code === 'master_trainer');

    const logEmail = `log-admin-${suffix}@example.test`;
    const mtEmail = `mt-log-${suffix}@example.test`;

    async function createUser(fullName, email, scopeType, roleObj) {
      const res = await fetch(`${baseUrl}/api/v1/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
        body: JSON.stringify({
          full_name: fullName,
          email,
          password: 'Password123!',
          scope_type: scopeType,
          roles: [roleObj]
        })
      });
      assert.equal(res.status, 201);
      const u = (await res.json()).data;
      createdUserIds.push(u.id);
      return u;
    }

    await createUser('Event A Logistics Admin', logEmail, 'event', { role_id: logisticsRole.id, event_id: eventA.id });
    await createUser('County A Trainer', mtEmail, 'county', { role_id: mtRole.id, county_id: countyA.id });

    const logAdmin = await loginAs(baseUrl, logEmail, 'Password123!');
    const mt = await loginAs(baseUrl, mtEmail, 'Password123!');

    // Event-scoped Logistics Admin blocked from Event B
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/logistics/events/${eventB.id}`, { headers: { Cookie: logAdmin.cookie } })).status,
      403
    );

    // Master Trainer can view Event A logistics, but cannot create rooms (403 FORBIDDEN)
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/logistics/events/${eventA.id}`, { headers: { Cookie: mt.cookie } })).status,
      200
    );
    const mtRoomDenied = await fetch(`${baseUrl}/api/v1/logistics/events/${eventA.id}/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mt.cookie, 'x-csrf-token': mt.csrfToken },
      body: JSON.stringify({ room_name: 'Denied Room', capacity: 10 })
    });
    assert.equal(mtRoomDenied.status, 403);

    // 1. Logistics Admin creates Room A (cap=1) and Room B (cap=2)
    const roomARes = await fetch(`${baseUrl}/api/v1/logistics/events/${eventA.id}/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: logAdmin.cookie, 'x-csrf-token': logAdmin.csrfToken },
      body: JSON.stringify({ room_name: 'Lab Alpha', capacity: 1 })
    });
    assert.equal(roomARes.status, 201);
    const roomA = (await roomARes.json()).data;

    const dupRoomRes = await fetch(`${baseUrl}/api/v1/logistics/events/${eventA.id}/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: logAdmin.cookie, 'x-csrf-token': logAdmin.csrfToken },
      body: JSON.stringify({ room_name: 'Lab Alpha', capacity: 5 })
    });
    assert.equal(dupRoomRes.status, 409);

    const roomBRes = await fetch(`${baseUrl}/api/v1/logistics/events/${eventA.id}/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: logAdmin.cookie, 'x-csrf-token': logAdmin.csrfToken },
      body: JSON.stringify({ room_name: 'Lab Beta', capacity: 2 })
    });
    assert.equal(roomBRes.status, 201);
    const roomB = (await roomBRes.json()).data;

    // 2. Check in Teacher 1 into Room A (1/1)
    const checkIn1Res = await fetch(`${baseUrl}/api/v1/logistics/events/${eventA.id}/check-in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: logAdmin.cookie, 'x-csrf-token': logAdmin.csrfToken },
      body: JSON.stringify({ invitation_id: inv1.id, room_id: roomA.id })
    });
    assert.equal(checkIn1Res.status, 201);
    const part1 = (await checkIn1Res.json()).data;
    assert.equal(part1.room_allocation.room_id, roomA.id);

    // Duplicate check-in rejected (409 ALREADY_CHECKED_IN)
    const dupCheckInRes = await fetch(`${baseUrl}/api/v1/logistics/events/${eventA.id}/check-in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: logAdmin.cookie, 'x-csrf-token': logAdmin.csrfToken },
      body: JSON.stringify({ invitation_id: inv1.id })
    });
    assert.equal(dupCheckInRes.status, 409);
    assert.equal((await dupCheckInRes.json()).error.code, 'ALREADY_CHECKED_IN');

    // 3. Capacity enforcement: Teacher 2 into full Room A returns 409 CAPACITY_EXCEEDED and rolls back
    const overCapRes = await fetch(`${baseUrl}/api/v1/logistics/events/${eventA.id}/check-in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: logAdmin.cookie, 'x-csrf-token': logAdmin.csrfToken },
      body: JSON.stringify({ invitation_id: inv2.id, room_id: roomA.id })
    });
    assert.equal(overCapRes.status, 409);
    assert.equal((await overCapRes.json()).error.code, 'CAPACITY_EXCEEDED');

    // Verify Teacher 2 can now check into Room B (proving failed check-in rolled back cleanly!)
    const checkIn2Res = await fetch(`${baseUrl}/api/v1/logistics/events/${eventA.id}/check-in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: logAdmin.cookie, 'x-csrf-token': logAdmin.csrfToken },
      body: JSON.stringify({ invitation_id: inv2.id, room_id: roomB.id })
    });
    assert.equal(checkIn2Res.status, 201);

    // Deactivating occupied Room A blocked (409 ROOM_NOT_EMPTY)
    const deactivateRoomARes = await fetch(`${baseUrl}/api/v1/logistics/events/${eventA.id}/rooms/${roomA.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: logAdmin.cookie, 'x-csrf-token': logAdmin.csrfToken },
      body: JSON.stringify({ is_active: false })
    });
    assert.equal(deactivateRoomARes.status, 409);
    assert.equal((await deactivateRoomARes.json()).error.code, 'ROOM_NOT_EMPTY');

    // 4. Substitution: absent Teacher 3 -> Substitute Teacher 4 into Room B (2/2)
    const subRes = await fetch(`${baseUrl}/api/v1/logistics/events/${eventA.id}/substitutions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: logAdmin.cookie, 'x-csrf-token': logAdmin.csrfToken },
      body: JSON.stringify({
        invitation_id: inv3.id,
        substitute_teacher_id: t4Sub.id,
        room_id: roomB.id,
        reason: 'Medical leave approved by headteacher'
      })
    });
    assert.equal(subRes.status, 201);
    const subData = (await subRes.json()).data;
    assert.equal(subData.substitute_teacher_id, t4Sub.id);
    assert.equal(subData.room_allocation.room_id, roomB.id);

    // Original replaced invitee Teacher 3 cannot check in afterward (409 INVITATION_REPLACED)
    const replacedCheckInRes = await fetch(`${baseUrl}/api/v1/logistics/events/${eventA.id}/check-in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: logAdmin.cookie, 'x-csrf-token': logAdmin.csrfToken },
      body: JSON.stringify({ invitation_id: inv3.id })
    });
    assert.equal(replacedCheckInRes.status, 409);
    assert.equal((await replacedCheckInRes.json()).error.code, 'INVITATION_REPLACED');

    // 5. Room Transfer: transfer Teacher 1 from Room A -> full Room B fails (409 CAPACITY_EXCEEDED)
    const fullTransferRes = await fetch(
      `${baseUrl}/api/v1/logistics/events/${eventA.id}/participants/${part1.id}/transfer`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: logAdmin.cookie, 'x-csrf-token': logAdmin.csrfToken },
        body: JSON.stringify({ target_room_id: roomB.id, reason: 'Balance groups' })
      }
    );
    assert.equal(fullTransferRes.status, 409);
    assert.equal((await fullTransferRes.json()).error.code, 'CAPACITY_EXCEEDED');

    // Expand Room B capacity to 3 and retry transfer -> succeeds!
    const expandRoomBRes = await fetch(`${baseUrl}/api/v1/logistics/events/${eventA.id}/rooms/${roomB.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: logAdmin.cookie, 'x-csrf-token': logAdmin.csrfToken },
      body: JSON.stringify({ capacity: 3 })
    });
    assert.equal(expandRoomBRes.status, 200);

    const okTransferRes = await fetch(
      `${baseUrl}/api/v1/logistics/events/${eventA.id}/participants/${part1.id}/transfer`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: logAdmin.cookie, 'x-csrf-token': logAdmin.csrfToken },
        body: JSON.stringify({ target_room_id: roomB.id, reason: 'Moved to Lab Beta' })
      }
    );
    assert.equal(okTransferRes.status, 200);
    const transferBody = (await okTransferRes.json()).data;
    assert.equal(transferBody.from_room_id, roomA.id);
    assert.equal(transferBody.to_room_id, roomB.id);

    // Verify DB single-active allocation history for Teacher 1 (1 active in Room B + 1 released in Room A)
    const allocRows = await query(
      'SELECT room_id, is_active, released_at FROM room_allocations WHERE participant_id = ? ORDER BY id ASC',
      [part1.id]
    );
    assert.equal(allocRows.length, 2);
    assert.equal(allocRows[0].room_id, roomA.id);
    assert.equal(allocRows[0].is_active, 0);
    assert.ok(allocRows[0].released_at !== null);
    assert.equal(allocRows[1].room_id, roomB.id);
    assert.equal(allocRows[1].is_active, 1);

    // 6. Logistics UI page renders cleanly with zero inline scripts
    const pageRes = await fetch(`${baseUrl}/training-events/${eventA.id}/logistics`, {
      headers: { Cookie: logAdmin.cookie }
    });
    assert.equal(pageRes.status, 200);
    const html = await pageRes.text();
    assert.match(html, /Logistics Desk/);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const evId of createdEventIds) {
      await query('DELETE FROM teacher_substitutions WHERE event_id = ?', [evId]);
      await query('DELETE FROM room_allocations WHERE event_id = ?', [evId]);
      await query('DELETE FROM training_participants WHERE event_id = ?', [evId]);
      await query('DELETE FROM training_rooms WHERE event_id = ?', [evId]);
      await query('DELETE FROM training_events WHERE id = ?', [evId]);
    }
    if (createdTeacherIds.length > 0) {
      const ph = createdTeacherIds.map(() => '?').join(',');
      await query(`DELETE FROM teachers WHERE id IN (${ph})`, createdTeacherIds);
    }
    if (createdSchoolIds.length > 0) {
      const ph = createdSchoolIds.map(() => '?').join(',');
      await query(`DELETE FROM schools WHERE id IN (${ph})`, createdSchoolIds);
    }
    if (createdUserIds.length > 0) {
      const ph = createdUserIds.map(() => '?').join(',');
      await query(`DELETE FROM users WHERE id IN (${ph})`, createdUserIds);
    }
    await closePool();
  }
});
