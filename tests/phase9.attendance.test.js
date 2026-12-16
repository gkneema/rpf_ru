const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { getPool, query, closePool } = require('../src/config/db');
const { runMigrations } = require('../database/migrate');
const { seed: seedRolesPermissions } = require('../database/seeds/001_roles_permissions');
const { seed: seedGovernance } = require('../database/seeds/002_governance_defaults');
const { isQualifyingStatus } = require('../src/modules/attendance/attendance.service');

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

test('isQualifyingStatus enforces strict Present rule and never qualifies Excused or Absent', () => {
  assert.equal(isQualifyingStatus('Present', false), true);
  assert.equal(isQualifyingStatus('Present', true), true);
  assert.equal(isQualifyingStatus('Late/Partial', false), false);
  assert.equal(isQualifyingStatus('Late/Partial', true), true);
  assert.equal(isQualifyingStatus('Excused', false), false);
  assert.equal(isQualifyingStatus('Excused', true), false);
  assert.equal(isQualifyingStatus('Absent', true), false);
});

test('Phase 9 Daily Attendance: bulk roll call, silent overwrite block, audited corrections & RBAC', async () => {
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
    const catPrimary = categories[0];

    // Setup school, 3 teachers, 2-day event, invitations, and check-ins
    const school = (
      await (
        await fetch(`${baseUrl}/api/v1/schools`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
          body: JSON.stringify({
            county_id: countyA.id,
            school_category_id: catPrimary.id,
            name: `Attendance School ${suffix}`
          })
        })
      ).json()
    ).data;
    createdSchoolIds.push(school.id);

    const teachers = [];
    for (const label of ['One', 'Two', 'Three']) {
      const t = (
        await (
          await fetch(`${baseUrl}/api/v1/teachers`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
            body: JSON.stringify({ school_id: school.id, full_name: `Att Teacher ${label} ${suffix}` })
          })
        ).json()
      ).data;
      createdTeacherIds.push(t.id);
      teachers.push(t);
    }

    const event = (
      await (
        await fetch(`${baseUrl}/api/v1/training-events`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
          body: JSON.stringify({
            event_type: 'initial',
            county_id: countyA.id,
            title: `Attendance Event ${suffix}`,
            venue: 'Main Lab',
            start_date: '2026-08-10',
            end_date: '2026-08-11',
            qualifying_days_required: 1
          })
        })
      ).json()
    ).data;
    createdEventIds.push(event.id);
    const day1 = event.days[0];
    const day2 = event.days[1];

    const invRes = await fetch(`${baseUrl}/api/v1/training-events/${event.id}/invitations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
      body: JSON.stringify({ teacher_ids: teachers.map((t) => t.id) })
    });
    const invitations = (await invRes.json()).data.invitations;

    const participants = [];
    for (const inv of invitations) {
      const p = (
        await (
          await fetch(`${baseUrl}/api/v1/logistics/events/${event.id}/check-in`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
            body: JSON.stringify({ invitation_id: inv.id })
          })
        ).json()
      ).data;
      participants.push(p);
    }
    const [p1, p2, p3] = participants;

    // Create Logistics Admin (event-scoped), Overall Supervisor (global), and Master Trainer (county-scoped)
    const roles = (await (await fetch(`${baseUrl}/api/v1/users/roles`, { headers: { Cookie: admin.cookie } })).json()).data;
    const logRole = roles.find((r) => r.code === 'logistics_admin');
    const supRole = roles.find((r) => r.code === 'overall_supervisor');
    const mtRole = roles.find((r) => r.code === 'master_trainer');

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

    const logEmail = `att-log-${suffix}@example.test`;
    const supEmail = `att-sup-${suffix}@example.test`;
    const mtEmail = `att-mt-${suffix}@example.test`;

    await createUser('Att Logistics Admin', logEmail, 'event', { role_id: logRole.id, event_id: event.id });
    await createUser('Att Supervisor', supEmail, 'global', { role_id: supRole.id });
    await createUser('Att Master Trainer', mtEmail, 'county', { role_id: mtRole.id, county_id: countyA.id });

    const logAdmin = await loginAs(baseUrl, logEmail, 'Password123!');
    const supervisor = await loginAs(baseUrl, supEmail, 'Password123!');
    const mt = await loginAs(baseUrl, mtEmail, 'Password123!');

    // Master Trainer can view attendance but cannot write (403 FORBIDDEN)
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/attendance/events/${event.id}`, { headers: { Cookie: mt.cookie } })).status,
      200
    );
    const mtWriteDenied = await fetch(`${baseUrl}/api/v1/attendance/events/${event.id}/days/${day1.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mt.cookie, 'x-csrf-token': mt.csrfToken },
      body: JSON.stringify({ records: [{ participant_id: p1.id, status: 'Present' }] })
    });
    assert.equal(mtWriteDenied.status, 403);

    // 1. Logistics Admin records Day 1 attendance in bulk
    const recordDay1Res = await fetch(`${baseUrl}/api/v1/attendance/events/${event.id}/days/${day1.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: logAdmin.cookie, 'x-csrf-token': logAdmin.csrfToken },
      body: JSON.stringify({
        records: [
          { participant_id: p1.id, status: 'Present' },
          { participant_id: p2.id, status: 'Late/Partial' },
          { participant_id: p3.id, status: 'Excused' }
        ]
      })
    });
    assert.equal(recordDay1Res.status, 201);
    const day1Result = (await recordDay1Res.json()).data;
    assert.equal(day1Result.recorded_count, 3);
    const p2AttendanceId = day1Result.records.find((r) => r.participant_id === p2.id).id;

    // 2. Verify qualifying computation under default strict Present rule
    const regBefore = (
      await (await fetch(`${baseUrl}/api/v1/attendance/events/${event.id}`, { headers: { Cookie: logAdmin.cookie } })).json()
    ).data;
    const row1 = regBefore.participants.find((p) => p.id === p1.id);
    const row2 = regBefore.participants.find((p) => p.id === p2.id);
    const row3 = regBefore.participants.find((p) => p.id === p3.id);
    assert.equal(row1.meets_qualifying_threshold, true);
    assert.equal(row2.meets_qualifying_threshold, false);
    assert.equal(row3.meets_qualifying_threshold, false);

    // 3. Silent overwrite via POST is blocked (409 ATTENDANCE_ALREADY_RECORDED)
    const silentOverwriteRes = await fetch(`${baseUrl}/api/v1/attendance/events/${event.id}/days/${day1.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: logAdmin.cookie, 'x-csrf-token': logAdmin.csrfToken },
      body: JSON.stringify({ participant_id: p2.id, status: 'Present' })
    });
    assert.equal(silentOverwriteRes.status, 409);
    assert.equal((await silentOverwriteRes.json()).error.code, 'ATTENDANCE_ALREADY_RECORDED');

    // 3b. Unified Day-of-Event Roll Call + Room Assignment (mark attendance & assign specific rooms together)
    const extraTeachers = [];
    for (const label of ['Four', 'Five']) {
      const t = (
        await (
          await fetch(`${baseUrl}/api/v1/teachers`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
            body: JSON.stringify({ school_id: school.id, full_name: `Att Teacher ${label} ${suffix}` })
          })
        ).json()
      ).data;
      createdTeacherIds.push(t.id);
      extraTeachers.push(t);
    }

    const extraInvRes = await fetch(`${baseUrl}/api/v1/training-events/${event.id}/invitations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
      body: JSON.stringify({ teacher_ids: extraTeachers.map((t) => t.id) })
    });
    assert.equal(extraInvRes.status, 201);
    const [inv4, inv5] = (await extraInvRes.json()).data.invitations;

    // Create a strict 1-seat room alongside default Room 1/2/3
    const cap1RoomRes = await fetch(`${baseUrl}/api/v1/logistics/events/${event.id}/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: logAdmin.cookie, 'x-csrf-token': logAdmin.csrfToken },
      body: JSON.stringify({ room_name: 'Cap1 Hall', capacity: 1 })
    });
    assert.equal(cap1RoomRes.status, 201);
    const cap1Room = (await cap1RoomRes.json()).data;

    const regUnifiedBefore = (
      await (await fetch(`${baseUrl}/api/v1/attendance/events/${event.id}`, { headers: { Cookie: logAdmin.cookie } })).json()
    ).data;
    assert.ok(regUnifiedBefore.rooms.some((r) => r.room_name === 'Room 1' && r.capacity === 50));
    assert.ok(regUnifiedBefore.rooms.some((r) => r.room_name === 'Room 3' && r.capacity === 46));
    assert.equal(regUnifiedBefore.pending_invitations.length, 2);
    const room2 = regUnifiedBefore.rooms.find((r) => r.room_name === 'Room 2');
    const room3 = regUnifiedBefore.rooms.find((r) => r.room_name === 'Room 3');

    // Logistics Admin checks in & marks Teacher Four Present in Cap1 Hall AND assigns p1 into Room 2 in one atomic request
    const unifiedRes = await fetch(`${baseUrl}/api/v1/attendance/events/${event.id}/days/${day1.id}/mark-with-rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: logAdmin.cookie, 'x-csrf-token': logAdmin.csrfToken },
      body: JSON.stringify({
        entries: [
          { invitation_id: inv4.id, room_id: cap1Room.id, status: 'Present' },
          { participant_id: p1.id, room_id: room2.id }
        ]
      })
    });
    assert.equal(unifiedRes.status, 201);
    const unifiedData = (await unifiedRes.json()).data;
    assert.equal(unifiedData.checked_in_count, 1);
    assert.equal(unifiedData.room_assigned_count, 2);
    assert.equal(unifiedData.attendance_recorded_count, 1);

    // Assigning Teacher Five to now-full Cap1 Hall fails atomically (409 CAPACITY_EXCEEDED) without leaving ghost check-in
    const capFailRes = await fetch(`${baseUrl}/api/v1/attendance/events/${event.id}/days/${day1.id}/mark-with-rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: logAdmin.cookie, 'x-csrf-token': logAdmin.csrfToken },
      body: JSON.stringify({
        entries: [{ invitation_id: inv5.id, room_id: cap1Room.id, status: 'Present' }]
      })
    });
    assert.equal(capFailRes.status, 409);
    assert.equal((await capFailRes.json()).error.code, 'CAPACITY_EXCEEDED');

    // Assigning Teacher Five into Room 3 succeeds
    const inv5Res = await fetch(`${baseUrl}/api/v1/attendance/events/${event.id}/days/${day1.id}/mark-with-rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: logAdmin.cookie, 'x-csrf-token': logAdmin.csrfToken },
      body: JSON.stringify({
        entries: [{ invitation_id: inv5.id, room_id: room3.id, status: 'Present' }]
      })
    });
    assert.equal(inv5Res.status, 201);

    const regUnifiedAfter = (
      await (await fetch(`${baseUrl}/api/v1/attendance/events/${event.id}`, { headers: { Cookie: logAdmin.cookie } })).json()
    ).data;
    assert.equal(regUnifiedAfter.pending_invitations.length, 0);
    const t4Row = regUnifiedAfter.participants.find((p) => p.teacher_id === extraTeachers[0].id);
    assert.equal(t4Row.room_name, 'Cap1 Hall');
    assert.equal(t4Row.meets_qualifying_threshold, true);

    // Open event UI renders unified attendance & room controls cleanly for Logistics Admin
    const openPageRes = await fetch(`${baseUrl}/training-events/${event.id}/attendance`, {
      headers: { Cookie: logAdmin.cookie }
    });
    assert.equal(openPageRes.status, 200);
    const openHtml = await openPageRes.text();
    assert.match(openHtml, /id="btn-auto-distribute-rooms"/);
    assert.match(openHtml, /id="attendance-search-input"/);
    assert.doesNotMatch(openHtml, /<script(?![^>]*\bsrc=)/i);

    // 4. Close event -> new Day 2 attendance blocked, but Overall Supervisor can still apply audited correction (FR-030)
    const closeRes = await fetch(`${baseUrl}/api/v1/training-events/${event.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
      body: JSON.stringify({ status: 'closed' })
    });
    assert.equal(closeRes.status, 200);

    const closedDay2Res = await fetch(`${baseUrl}/api/v1/attendance/events/${event.id}/days/${day2.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: logAdmin.cookie, 'x-csrf-token': logAdmin.csrfToken },
      body: JSON.stringify({ participant_id: p1.id, status: 'Present' })
    });
    assert.equal(closedDay2Res.status, 409);
    assert.equal((await closedDay2Res.json()).error.code, 'EVENT_NOT_OPEN');

    // Correction requires non-trivial reason (>= 5 chars)
    const shortReasonRes = await fetch(
      `${baseUrl}/api/v1/attendance/events/${event.id}/records/${p2AttendanceId}/correct`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: supervisor.cookie, 'x-csrf-token': supervisor.csrfToken },
        body: JSON.stringify({ status: 'Present', correction_reason: 'ok' })
      }
    );
    assert.equal(shortReasonRes.status, 422);

    const correctRes = await fetch(
      `${baseUrl}/api/v1/attendance/events/${event.id}/records/${p2AttendanceId}/correct`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Cookie: supervisor.cookie, 'x-csrf-token': supervisor.csrfToken },
        body: JSON.stringify({
          status: 'Present',
          correction_reason: 'Verified physical sign-in sheet from morning session'
        })
      }
    );
    assert.equal(correctRes.status, 200);
    const corrected = (await correctRes.json()).data;
    assert.equal(corrected.previous_status, 'Late/Partial');
    assert.equal(corrected.status, 'Present');

    // Re-check register: p2 now meets qualifying threshold
    const regAfter = (
      await (await fetch(`${baseUrl}/api/v1/attendance/events/${event.id}`, { headers: { Cookie: supervisor.cookie } })).json()
    ).data;
    const row2After = regAfter.participants.find((p) => p.id === p2.id);
    assert.equal(row2After.meets_qualifying_threshold, true);

    // Audit log records attendance.corrected
    const auditLogs = (
      await (
        await fetch(`${baseUrl}/api/v1/audit-logs?action=attendance.corrected`, {
          headers: { Cookie: admin.cookie }
        })
      ).json()
    ).data;
    assert.ok(auditLogs.some((log) => String(log.entity_id) === String(p2AttendanceId)));

    // 5. Closed Attendance UI renders cleanly with zero inline scripts and updated motion reveal rules
    const pageRes = await fetch(`${baseUrl}/training-events/${event.id}/attendance`, {
      headers: { Cookie: supervisor.cookie }
    });
    assert.equal(pageRes.status, 200);
    const html = await pageRes.text();
    assert.match(html, /Daily Attendance Register/);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i);

    const motionRes = await fetch(`${baseUrl}/public/js/app-motion.js`);
    assert.equal(motionRes.status, 200);
    const motionJs = await motionRes.text();
    assert.match(motionJs, /threshold:\s*0\b/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const evId of createdEventIds) {
      await query('DELETE FROM training_attendance WHERE event_id = ?', [evId]);
      await query('DELETE FROM room_allocations WHERE event_id = ?', [evId]);
      await query('DELETE FROM training_participants WHERE event_id = ?', [evId]);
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
