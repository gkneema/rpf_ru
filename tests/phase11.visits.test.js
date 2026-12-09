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

test('Phase 11 School Visits: 2-visit cap, supervisor exception authority, follow-ups & county scoping', async () => {
  await runMigrations();
  const pool = getPool();
  await seedRolesPermissions(pool);
  await seedGovernance(pool);

  const app = createApp({ enableSessionCleanup: false });
  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const suffix = Date.now();
  const createdVisitIds = [];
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

    async function createSchool(countyId, name) {
      const res = await fetch(`${baseUrl}/api/v1/schools`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
        body: JSON.stringify({ county_id: countyId, school_category_id: catPrimary.id, name })
      });
      assert.equal(res.status, 201);
      const s = (await res.json()).data;
      createdSchoolIds.push(s.id);
      return s;
    }

    const schoolA1 = await createSchool(countyA.id, `Visit School A1 ${suffix}`);
    const schoolA2 = await createSchool(countyA.id, `Visit School A2 ${suffix}`);

    const roles = (await (await fetch(`${baseUrl}/api/v1/users/roles`, { headers: { Cookie: admin.cookie } })).json()).data;
    const mtRole = roles.find((r) => r.code === 'master_trainer');
    const supRole = roles.find((r) => r.code === 'overall_supervisor');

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

    const mtAEmail = `vis-mt-a-${suffix}@example.test`;
    const mtBEmail = `vis-mt-b-${suffix}@example.test`;
    const supEmail = `vis-sup-${suffix}@example.test`;

    await createUser('County A Trainer', mtAEmail, 'county', { role_id: mtRole.id, county_id: countyA.id });
    await createUser('County B Trainer', mtBEmail, 'county', { role_id: mtRole.id, county_id: countyB.id });
    await createUser('Visits Supervisor', supEmail, 'global', { role_id: supRole.id });

    const mtA = await loginAs(baseUrl, mtAEmail, 'Password123!');
    const mtB = await loginAs(baseUrl, mtBEmail, 'Password123!');
    const sup = await loginAs(baseUrl, supEmail, 'Password123!');

    // Overall Supervisor cannot create routine Visit #1 (no visits:write)
    const supRoutineDenied = await fetch(`${baseUrl}/api/v1/visits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sup.cookie, 'x-csrf-token': sup.csrfToken },
      body: JSON.stringify({
        school_id: schoolA2.id,
        visit_date: '2026-09-01',
        purpose: 'Routine visit attempt by supervisor'
      })
    });
    assert.equal(supRoutineDenied.status, 403);

    // 1. County A Master Trainer records Visit #1 & Visit #2 for schoolA1
    const v1Res = await fetch(`${baseUrl}/api/v1/visits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: JSON.stringify({
        school_id: schoolA1.id,
        visit_date: '2026-09-01',
        purpose: 'Baseline classroom observation',
        implementation_status: 'in_progress',
        observations: 'Teachers using curriculum guide'
      })
    });
    assert.equal(v1Res.status, 201);
    const v1 = (await v1Res.json()).data;
    createdVisitIds.push(v1.id);
    assert.equal(v1.visit_sequence, 1);
    assert.equal(v1.is_exception, 0);

    const v2Res = await fetch(`${baseUrl}/api/v1/visits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: JSON.stringify({
        school_id: schoolA1.id,
        visit_date: '2026-09-15',
        purpose: 'Mid-term mentoring support',
        implementation_status: 'on_track'
      })
    });
    assert.equal(v2Res.status, 201);
    const v2 = (await v2Res.json()).data;
    createdVisitIds.push(v2.id);
    assert.equal(v2.visit_sequence, 2);

    // 2. 2-Visit Cap: Master Trainer blocked from Visit #3 (409 VISIT_CAP_EXCEEDED)
    const mtCapBlocked = await fetch(`${baseUrl}/api/v1/visits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: JSON.stringify({
        school_id: schoolA1.id,
        visit_date: '2026-09-30',
        purpose: 'Unauthorized 3rd visit',
        is_exception: true,
        exception_reason: 'Master trainer cannot self-authorize'
      })
    });
    assert.equal(mtCapBlocked.status, 409);
    assert.equal((await mtCapBlocked.json()).error.code, 'VISIT_CAP_EXCEEDED');

    // 3. Supervisor authorizing Visit #3 requires reason, then succeeds!
    const supNoReason = await fetch(`${baseUrl}/api/v1/visits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sup.cookie, 'x-csrf-token': sup.csrfToken },
      body: JSON.stringify({
        school_id: schoolA1.id,
        visit_date: '2026-09-30',
        purpose: 'Remedial lab visit',
        is_exception: true
      })
    });
    assert.equal(supNoReason.status, 422);

    const v3Res = await fetch(`${baseUrl}/api/v1/visits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sup.cookie, 'x-csrf-token': sup.csrfToken },
      body: JSON.stringify({
        school_id: schoolA1.id,
        master_trainer_id: mtA.user.id,
        visit_date: '2026-09-30',
        purpose: 'Remedial lab setup mentoring',
        implementation_status: 'needs_support',
        is_exception: true,
        exception_reason: 'School requested targeted remedial lab troubleshooting'
      })
    });
    assert.equal(v3Res.status, 201);
    const v3 = (await v3Res.json()).data;
    createdVisitIds.push(v3.id);
    assert.equal(v3.visit_sequence, 3);
    assert.equal(v3.is_exception, 1);
    assert.equal(v3.exception_approved_by, sup.user.id);

    // 4. Follow-Up Actions: overdue detection + completion timestamp
    const fuRes = await fetch(`${baseUrl}/api/v1/visits/${v1.id}/follow-ups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: JSON.stringify({
        action_description: 'Install offline coding materials on lab desktops',
        owner_name: 'ICT Champion Teacher',
        due_date: '2020-01-15'
      })
    });
    assert.equal(fuRes.status, 201);
    const fu = (await fuRes.json()).data;
    assert.equal(fu.is_overdue, true);

    const completeFuRes = await fetch(`${baseUrl}/api/v1/visits/${v1.id}/follow-ups/${fu.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: JSON.stringify({
        status: 'completed',
        completion_notes: 'Installed and verified across 20 workstations'
      })
    });
    assert.equal(completeFuRes.status, 200);
    const fuDone = (await completeFuRes.json()).data;
    assert.equal(fuDone.status, 'completed');
    assert.equal(fuDone.is_overdue, false);
    assert.ok(fuDone.completed_at !== null);

    // 5. County Scoping (AC-17): County B Trainer denied viewing or writing County A visit
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/visits/${v1.id}`, { headers: { Cookie: mtB.cookie } })).status,
      403
    );
    const crossCountyWrite = await fetch(`${baseUrl}/api/v1/visits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mtB.cookie, 'x-csrf-token': mtB.csrfToken },
      body: JSON.stringify({
        school_id: schoolA2.id,
        visit_date: '2026-09-05',
        purpose: 'Cross county attempt'
      })
    });
    assert.equal(crossCountyWrite.status, 403);

    // 6. Audit logs record school_visit.exception_created
    const auditLogs = (
      await (
        await fetch(`${baseUrl}/api/v1/audit-logs?action=school_visit.exception_created`, {
          headers: { Cookie: admin.cookie }
        })
      ).json()
    ).data;
    assert.ok(auditLogs.some((log) => String(log.entity_id) === String(v3.id)));

    // 7. UI pages render cleanly with zero inline scripts
    for (const p of ['/visits', `/visits/${v1.id}`]) {
      const pageRes = await fetch(`${baseUrl}${p}`, { headers: { Cookie: mtA.cookie } });
      assert.equal(pageRes.status, 200, `Expected 200 on ${p}`);
      const html = await pageRes.text();
      assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (createdVisitIds.length > 0) {
      const ph = createdVisitIds.map(() => '?').join(',');
      await query(`DELETE FROM school_visits WHERE id IN (${ph})`, createdVisitIds);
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
