const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { getPool, query, closePool } = require('../src/config/db');
const { runMigrations } = require('../database/migrate');
const { seed: seedRolesPermissions } = require('../database/seeds/001_roles_permissions');
const { seed: seedGovernance } = require('../database/seeds/002_governance_defaults');
const { parseIsoDateOnly } = require('../src/middleware/validate');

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

test('parseIsoDateOnly accepts valid dates and rejects malformed or impossible dates', () => {
  assert.equal(parseIsoDateOnly('2026-06-15', 'effective_date'), '2026-06-15');
  assert.match(parseIsoDateOnly('', 'start_date', { defaultToday: true }), /^\d{4}-\d{2}-\d{2}$/);
  assert.throws(() => parseIsoDateOnly('2026/06/15', 'start_date'), /YYYY-MM-DD/);
  assert.throws(() => parseIsoDateOnly('2026-02-30', 'start_date'), /valid calendar date/);
});

test('Phase 3 Governance: Settings, Configurable Counties, Trainer Handover, Targets & Scoping', async () => {
  await runMigrations();
  const pool = getPool();
  await seedRolesPermissions(pool);
  await seedGovernance(pool);

  const app = createApp({ enableSessionCleanup: false });
  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const suffix = Date.now();
  const createdUserIds = [];
  let createdCountyId = null;
  let createdCategoryId = null;
  const createdTargetIds = [];

  try {
    const adminEmail = (process.env.SEED_ADMIN_EMAIL || 'admin@grantme.local').trim().toLowerCase();
    const adminPassword = process.env.SEED_ADMIN_PASSWORD || 'ChangeMe123!';
    const admin = await loginAs(baseUrl, adminEmail, adminPassword);

    // 1. Seeded baseline verification (AC-01: 10 configurable counties, unconfirmed visit target)
    const seededCountiesRes = await fetch(`${baseUrl}/api/v1/counties`, {
      headers: { Cookie: admin.cookie }
    });
    assert.equal(seededCountiesRes.status, 200);
    const seededCounties = (await seededCountiesRes.json()).data;
    assert.ok(seededCounties.length >= 10, 'Expected at least 10 seeded counties');
    const otherCountyId = seededCounties[0].id;

    const seededTargetsRes = await fetch(`${baseUrl}/api/v1/targets`, {
      headers: { Cookie: admin.cookie }
    });
    assert.equal(seededTargetsRes.status, 200);
    const seededTargets = (await seededTargetsRes.json()).data;
    const visitTarget = seededTargets.find((t) => t.indicator_code === 'schools_visited' && t.county_id === null);
    assert.ok(visitTarget, 'Expected baseline schools_visited target');

    // 2. Project settings read, typed validation, update & restore (FR-001)
    const settingsRes = await fetch(`${baseUrl}/api/v1/settings`, {
      headers: { Cookie: admin.cookie }
    });
    assert.equal(settingsRes.status, 200);
    const settingsBody = await settingsRes.json();
    const lateSetting = settingsBody.data.find((s) => s.setting_key === 'late_partial_qualifies');
    assert.ok(lateSetting);

    const badBoolRes = await fetch(`${baseUrl}/api/v1/settings/late_partial_qualifies`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({ setting_value: 'maybe' })
    });
    assert.equal(badBoolRes.status, 422);

    const updateSettingRes = await fetch(`${baseUrl}/api/v1/settings/late_partial_qualifies`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({ setting_value: true })
    });
    assert.equal(updateSettingRes.status, 200);
    assert.equal((await updateSettingRes.json()).data.parsed_value, true);

    // Restore original setting value
    const restoreSettingRes = await fetch(`${baseUrl}/api/v1/settings/late_partial_qualifies`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({ setting_value: lateSetting.setting_value })
    });
    assert.equal(restoreSettingRes.status, 200);

    // 3. School categories CRUD & duplicate guard
    const catCode = `test_cat_${suffix}`;
    const createCatRes = await fetch(`${baseUrl}/api/v1/settings/school-categories`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({ code: catCode, name: `Test Category ${suffix}` })
    });
    assert.equal(createCatRes.status, 201);
    createdCategoryId = (await createCatRes.json()).data.id;

    const dupCatRes = await fetch(`${baseUrl}/api/v1/settings/school-categories`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({ code: catCode, name: `Other Name ${suffix}` })
    });
    assert.equal(dupCatRes.status, 409);

    // 4. Configurable counties create, rename, duplicate check, soft deactivate & reactivate (FR-002, AC-01, FR-005)
    const countyCode = `TST-${String(suffix).slice(-6)}`;
    const createCountyRes = await fetch(`${baseUrl}/api/v1/counties`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({ code: countyCode, name: `Test County ${suffix}` })
    });
    assert.equal(createCountyRes.status, 201);
    createdCountyId = (await createCountyRes.json()).data.id;

    const dupCountyRes = await fetch(`${baseUrl}/api/v1/counties`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({ code: countyCode, name: `Duplicate ${suffix}` })
    });
    assert.equal(dupCountyRes.status, 409);

    const renameCountyRes = await fetch(`${baseUrl}/api/v1/counties/${createdCountyId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({ name: `Renamed County ${suffix}`, is_active: false })
    });
    assert.equal(renameCountyRes.status, 200);
    const renamedCounty = (await renameCountyRes.json()).data;
    assert.equal(renamedCounty.name, `Renamed County ${suffix}`);
    assert.equal(renamedCounty.is_active, 0);

    // Reactivate for trainer assignment tests
    const reactivateRes = await fetch(`${baseUrl}/api/v1/counties/${createdCountyId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({ is_active: true })
    });
    assert.equal(reactivateRes.status, 200);

    // 5. Create Trainer A, Trainer B, and an Overall Project Supervisor
    const rolesRes = await fetch(`${baseUrl}/api/v1/users/roles`, {
      headers: { Cookie: admin.cookie }
    });
    const roles = (await rolesRes.json()).data;
    const supervisorRole = roles.find((r) => r.code === 'overall_supervisor');
    const viewerRole = roles.find((r) => r.code === 'read_only_viewer');
    assert.ok(supervisorRole && viewerRole);

    const trainerAEmail = `trainer-a-${suffix}@example.test`;
    const trainerBEmail = `trainer-b-${suffix}@example.test`;
    const supEmail = `sup-${suffix}@example.test`;

    async function createUserAccount(fullName, email, scopeType, userRoles) {
      const res = await fetch(`${baseUrl}/api/v1/users`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: admin.cookie,
          'x-csrf-token': admin.csrfToken
        },
        body: JSON.stringify({
          full_name: fullName,
          email,
          password: 'Password123!',
          scope_type: scopeType,
          roles: userRoles
        })
      });
      assert.equal(res.status, 201);
      const created = (await res.json()).data;
      createdUserIds.push(created.id);
      return created;
    }

    const trainerA = await createUserAccount('Trainer Alpha', trainerAEmail, 'county', []);
    const trainerB = await createUserAccount('Trainer Beta', trainerBEmail, 'county', []);
    await createUserAccount('Overall Supervisor', supEmail, 'global', [{ role_id: supervisorRole.id }]);

    // 6. Assign Trainer A to test county (FR-003)
    const assignARes = await fetch(`${baseUrl}/api/v1/counties/${createdCountyId}/trainers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        user_id: trainerA.id,
        start_date: '2026-01-10',
        notes: 'Initial cohort trainer'
      })
    });
    assert.equal(assignARes.status, 201);

    // Reassigning identical active trainer returns 409
    const dupAssignRes = await fetch(`${baseUrl}/api/v1/counties/${createdCountyId}/trainers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({ user_id: trainerA.id, start_date: '2026-01-15' })
    });
    assert.equal(dupAssignRes.status, 409);

    // 7. Verify Trainer A county scoping (AC-17)
    const trainerASession = await loginAs(baseUrl, trainerAEmail, 'Password123!');
    const trainerACountiesRes = await fetch(`${baseUrl}/api/v1/counties`, {
      headers: { Cookie: trainerASession.cookie }
    });
    assert.equal(trainerACountiesRes.status, 200);
    const trainerACounties = (await trainerACountiesRes.json()).data;
    assert.equal(trainerACounties.length, 1);
    assert.equal(trainerACounties[0].id, createdCountyId);

    const forbiddenCountyRes = await fetch(`${baseUrl}/api/v1/counties/${otherCountyId}`, {
      headers: { Cookie: trainerASession.cookie }
    });
    assert.equal(forbiddenCountyRes.status, 403);
    assert.equal((await forbiddenCountyRes.json()).error.code, 'SCOPE_FORBIDDEN');

    const trainerSettingsRes = await fetch(`${baseUrl}/api/v1/settings`, {
      headers: { Cookie: trainerASession.cookie }
    });
    assert.equal(trainerSettingsRes.status, 403);

    // 8. Handover: Reassign county from Trainer A -> Trainer B
    const assignBRes = await fetch(`${baseUrl}/api/v1/counties/${createdCountyId}/trainers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        user_id: trainerB.id,
        start_date: '2026-03-01',
        notes: 'Mid-year handover'
      })
    });
    assert.equal(assignBRes.status, 201);
    const assignBData = (await assignBRes.json()).data;
    assert.equal(assignBData.previous_trainer_id, trainerA.id);

    // History retains both Trainer B (active) and Trainer A (closed with end_date)
    const historyRes = await fetch(`${baseUrl}/api/v1/counties/${createdCountyId}/trainers`, {
      headers: { Cookie: admin.cookie }
    });
    assert.equal(historyRes.status, 200);
    const history = (await historyRes.json()).data;
    assert.equal(history.length, 2);
    assert.equal(history[0].user_id, trainerB.id);
    assert.equal(history[0].end_date, null);
    assert.equal(history[1].user_id, trainerA.id);
    assert.equal(history[1].end_date, '2026-03-01');

    // Outgoing Trainer A immediately loses access to the reassigned county
    const revokedAccessRes = await fetch(`${baseUrl}/api/v1/counties/${createdCountyId}`, {
      headers: { Cookie: trainerASession.cookie }
    });
    assert.equal(revokedAccessRes.status, 403);

    // End active assignment for Trainer B
    const endBRes = await fetch(`${baseUrl}/api/v1/counties/${createdCountyId}/trainers/end`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({ end_date: '2026-04-01' })
    });
    assert.equal(endBRes.status, 200);
    const countyAfterEnd = (
      await (await fetch(`${baseUrl}/api/v1/counties/${createdCountyId}`, { headers: { Cookie: admin.cookie } })).json()
    ).data;
    assert.equal(countyAfterEnd.active_trainer_id, null);
    assert.equal(countyAfterEnd.trainer_history.length, 2);

    // 9. Overall Project Supervisor can manage targets (FR-004), but not counties/settings
    const supSession = await loginAs(baseUrl, supEmail, 'Password123!');

    const supSettingsRes = await fetch(`${baseUrl}/api/v1/settings`, {
      headers: { Cookie: supSession.cookie }
    });
    assert.equal(supSettingsRes.status, 403);

    const supCreateCountyRes = await fetch(`${baseUrl}/api/v1/counties`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: supSession.cookie,
        'x-csrf-token': supSession.csrfToken
      },
      body: JSON.stringify({ code: 'DENY-1', name: 'Denied County' })
    });
    assert.equal(supCreateCountyRes.status, 403);

    const createNullTargetRes = await fetch(`${baseUrl}/api/v1/targets`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: supSession.cookie,
        'x-csrf-token': supSession.csrfToken
      },
      body: JSON.stringify({
        indicator_code: 'schools_visited',
        county_id: createdCountyId,
        school_category_id: createdCategoryId,
        reporting_period: '2026-Q2',
        target_value: null,
        effective_date: '2026-04-01',
        notes: 'Unconfirmed county visit target'
      })
    });
    assert.equal(createNullTargetRes.status, 201);
    const createdTarget = (await createNullTargetRes.json()).data;
    createdTargetIds.push(createdTarget.id);
    assert.equal(createdTarget.target_value, null);

    const updateTargetRes = await fetch(`${baseUrl}/api/v1/targets/${createdTarget.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: supSession.cookie,
        'x-csrf-token': supSession.csrfToken
      },
      body: JSON.stringify({ target_value: 25 })
    });
    assert.equal(updateTargetRes.status, 200);
    assert.equal((await updateTargetRes.json()).data.target_value, 25);

    // 10. Governance UI pages render cleanly with CSP-safe external scripts
    for (const pagePath of ['/dashboard', '/admin/counties', '/admin/targets', '/admin/settings', '/admin/users']) {
      const pageRes = await fetch(`${baseUrl}${pagePath}`, {
        headers: { Cookie: admin.cookie }
      });
      assert.equal(pageRes.status, 200, `Expected 200 on ${pagePath}`);
      const html = await pageRes.text();
      assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i, `Inline script forbidden on ${pagePath}`);
    }

    // 11. Audit logs recorded for Phase 3 governance actions
    const auditRes = await fetch(`${baseUrl}/api/v1/audit-logs?action=county.trainer_reassigned`, {
      headers: { Cookie: admin.cookie }
    });
    assert.equal(auditRes.status, 200);
    const auditLogs = (await auditRes.json()).data;
    assert.ok(auditLogs.some((log) => String(log.entity_id) === String(createdCountyId)));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (createdTargetIds.length > 0) {
      const ph = createdTargetIds.map(() => '?').join(',');
      await query(`DELETE FROM project_targets WHERE id IN (${ph})`, createdTargetIds);
    }
    if (createdCountyId) {
      await query('DELETE FROM master_trainer_assignments WHERE county_id = ?', [createdCountyId]);
      await query('DELETE FROM user_roles WHERE county_id = ?', [createdCountyId]);
      await query('DELETE FROM counties WHERE id = ?', [createdCountyId]);
    }
    if (createdCategoryId) {
      await query('DELETE FROM school_categories WHERE id = ?', [createdCategoryId]);
    }
    if (createdUserIds.length > 0) {
      const ph = createdUserIds.map(() => '?').join(',');
      await query(`DELETE FROM users WHERE id IN (${ph})`, createdUserIds);
    }
    await closePool();
  }
});
