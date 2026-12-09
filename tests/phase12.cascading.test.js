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

test('Phase 12 Curriculum Cascading: snapshots, duplicate flagging, anti-double-counting & scoping', async () => {
  await runMigrations();
  const pool = getPool();
  await seedRolesPermissions(pool);
  await seedGovernance(pool);

  const app = createApp({ enableSessionCleanup: false });
  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const suffix = Date.now();
  const createdSessionIds = [];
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
    const catSecondary = categories[1];

    async function createSchool(countyId, catId, name) {
      const res = await fetch(`${baseUrl}/api/v1/schools`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
        body: JSON.stringify({ county_id: countyId, school_category_id: catId, name })
      });
      assert.equal(res.status, 201);
      const s = (await res.json()).data;
      createdSchoolIds.push(s.id);
      return s;
    }

    async function createTeacher(schoolId, name) {
      const res = await fetch(`${baseUrl}/api/v1/teachers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
        body: JSON.stringify({ school_id: schoolId, full_name: name })
      });
      assert.equal(res.status, 201);
      const t = (await res.json()).data;
      createdTeacherIds.push(t.id);
      return t;
    }

    const schoolA1 = await createSchool(countyA.id, catPrimary.id, `Casc Primary A1 ${suffix}`);
    const schoolA2 = await createSchool(countyA.id, catSecondary.id, `Casc JSS A2 ${suffix}`);

    const conductor = await createTeacher(schoolA1.id, `Casc Conductor ${suffix}`);
    const recipient1 = await createTeacher(schoolA1.id, `Casc Recipient One ${suffix}`);
    const recipient2 = await createTeacher(schoolA1.id, `Casc Recipient Two ${suffix}`);

    const roles = (await (await fetch(`${baseUrl}/api/v1/users/roles`, { headers: { Cookie: admin.cookie } })).json()).data;
    const mtRole = roles.find((r) => r.code === 'master_trainer');
    const viewerRole = roles.find((r) => r.code === 'read_only_viewer');

    async function createUser(fullName, email, roleId, countyId) {
      const res = await fetch(`${baseUrl}/api/v1/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
        body: JSON.stringify({
          full_name: fullName,
          email,
          password: 'Password123!',
          scope_type: 'county',
          roles: [{ role_id: roleId, county_id: countyId }]
        })
      });
      assert.equal(res.status, 201);
      const u = (await res.json()).data;
      createdUserIds.push(u.id);
      return u;
    }

    const mtAEmail = `casc-mt-a-${suffix}@example.test`;
    const mtBEmail = `casc-mt-b-${suffix}@example.test`;
    const viewerAEmail = `casc-view-a-${suffix}@example.test`;

    await createUser('Cascading MT A', mtAEmail, mtRole.id, countyA.id);
    await createUser('Cascading MT B', mtBEmail, mtRole.id, countyB.id);
    await createUser('Cascading Viewer A', viewerAEmail, viewerRole.id, countyA.id);

    const mtA = await loginAs(baseUrl, mtAEmail, 'Password123!');
    const mtB = await loginAs(baseUrl, mtBEmail, 'Password123!');
    const viewerA = await loginAs(baseUrl, viewerAEmail, 'Password123!');

    // 1. Create Cascading Session #1
    const s1Res = await fetch(`${baseUrl}/api/v1/cascading`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: JSON.stringify({
        conducting_teacher_id: conductor.id,
        session_date: '2026-10-12',
        topics_covered: `Python & Algorithms ${suffix}`,
        reported_participant_count: 1
      })
    });
    assert.equal(s1Res.status, 201);
    const s1 = (await s1Res.json()).data;
    createdSessionIds.push(s1.id);
    assert.equal(s1.school_id_snapshot, schoolA1.id);
    assert.equal(s1.school_category_id_snapshot, catPrimary.id);

    // 2. Same-day duplicate session blocked until confirmed with duplicate_flag_reason
    const dupBlocked = await fetch(`${baseUrl}/api/v1/cascading`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: JSON.stringify({
        conducting_teacher_id: conductor.id,
        session_date: '2026-10-12',
        topics_covered: `Afternoon Scratch Stream ${suffix}`
      })
    });
    assert.equal(dupBlocked.status, 409);
    assert.equal((await dupBlocked.json()).error.code, 'POTENTIAL_DUPLICATE_SESSION');

    const dupNoReason = await fetch(`${baseUrl}/api/v1/cascading`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: JSON.stringify({
        conducting_teacher_id: conductor.id,
        session_date: '2026-10-12',
        topics_covered: `Afternoon Scratch Stream ${suffix}`,
        confirm_duplicate: true
      })
    });
    assert.equal(dupNoReason.status, 422);

    const s2Res = await fetch(`${baseUrl}/api/v1/cascading`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: JSON.stringify({
        conducting_teacher_id: conductor.id,
        session_date: '2026-10-12',
        topics_covered: `Afternoon Scratch Stream ${suffix}`,
        confirm_duplicate: true,
        duplicate_flag_reason: 'Separate afternoon session for upper primary stream'
      })
    });
    assert.equal(s2Res.status, 201);
    const s2 = (await s2Res.json()).data;
    createdSessionIds.push(s2.id);
    assert.match(s2.duplicate_flag_reason, /afternoon session/i);

    // 3. Self-cascading blocked (422 SELF_CASCADING_INVALID)
    const selfRes = await fetch(`${baseUrl}/api/v1/cascading/${s1.id}/participants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: JSON.stringify({ recipient_teacher_id: conductor.id })
    });
    assert.equal(selfRes.status, 422);
    assert.equal((await selfRes.json()).error.code, 'SELF_CASCADING_INVALID');

    // Add recipients 1 & 2 to Session #1, and recipient 1 again to Session #2
    const addS1 = await fetch(`${baseUrl}/api/v1/cascading/${s1.id}/participants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: JSON.stringify({ recipient_teacher_ids: [recipient1.id, recipient2.id] })
    });
    assert.equal(addS1.status, 201);
    const addS1Data = (await addS1.json()).data;
    assert.equal(addS1Data.added_count, 2);

    const addS2 = await fetch(`${baseUrl}/api/v1/cascading/${s2.id}/participants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: JSON.stringify({ recipient_teacher_id: recipient1.id })
    });
    assert.equal(addS2.status, 201);
    const s2Part1Id = (await addS2.json()).data.participants[0].id;

    // 4. Anti-double-counting: 3 total recipient rows across s1+s2, but ONLY 2 unique named recipients!
    const listFiltered = (
      await (await fetch(`${baseUrl}/api/v1/cascading?search=${suffix}`, { headers: { Cookie: mtA.cookie } })).json()
    ).data;
    assert.equal(listFiltered.summary.active_sessions, 2);
    assert.equal(listFiltered.summary.distinct_recipients_reached, 2);
    assert.equal(listFiltered.summary.flagged_sessions, 1);

    // 5. Historical snapshot preserved after recipient1 transfers to JSS School A2
    const transferRes = await fetch(`${baseUrl}/api/v1/teachers/${recipient1.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
      body: JSON.stringify({ school_id: schoolA2.id })
    });
    assert.equal(transferRes.status, 200);

    const s1Detail = (
      await (await fetch(`${baseUrl}/api/v1/cascading/${s1.id}`, { headers: { Cookie: mtA.cookie } })).json()
    ).data;
    const rec1Row = s1Detail.participants.find((p) => p.recipient_teacher_id === recipient1.id);
    assert.equal(rec1Row.school_id_snapshot, schoolA1.id);
    assert.equal(rec1Row.school_category_id_snapshot, catPrimary.id);
    assert.equal(rec1Row.current_school_id, schoolA2.id);
    assert.equal(Number(rec1Row.other_sessions_count), 1);

    // Remove recipient from s2
    const delPartRes = await fetch(`${baseUrl}/api/v1/cascading/${s2.id}/participants/${s2Part1Id}`, {
      method: 'DELETE',
      headers: { Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken }
    });
    assert.equal(delPartRes.status, 200);

    // 6. County Scoping (AC-17) & RBAC
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/cascading/${s1.id}`, { headers: { Cookie: mtB.cookie } })).status,
      403
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/cascading/${s1.id}`, { headers: { Cookie: viewerA.cookie } })).status,
      200
    );
    const viewerWriteDenied = await fetch(`${baseUrl}/api/v1/cascading`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: viewerA.cookie, 'x-csrf-token': viewerA.csrfToken },
      body: JSON.stringify({
        conducting_teacher_id: conductor.id,
        session_date: '2026-10-20',
        topics_covered: 'Denied'
      })
    });
    assert.equal(viewerWriteDenied.status, 403);

    // 7. UI pages render cleanly with zero inline scripts
    for (const p of ['/cascading', `/cascading/${s1.id}`]) {
      const pageRes = await fetch(`${baseUrl}${p}`, { headers: { Cookie: mtA.cookie } });
      assert.equal(pageRes.status, 200, `Expected 200 on ${p}`);
      const html = await pageRes.text();
      assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (createdSessionIds.length > 0) {
      const ph = createdSessionIds.map(() => '?').join(',');
      await query(`DELETE FROM cascading_sessions WHERE id IN (${ph})`, createdSessionIds);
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
