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

test('Phase 13 Reports Workflow: draft, linkage uniqueness, versioning, return/resubmit, approve/lock & reopen', async () => {
  await runMigrations();
  const pool = getPool();
  await seedRolesPermissions(pool);
  await seedGovernance(pool);

  const app = createApp({ enableSessionCleanup: false });
  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const suffix = Date.now();
  const createdReportIds = [];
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

    const school = (
      await (
        await fetch(`${baseUrl}/api/v1/schools`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
          body: JSON.stringify({
            county_id: countyA.id,
            school_category_id: catPrimary.id,
            name: `Report School A ${suffix}`
          })
        })
      ).json()
    ).data;
    createdSchoolIds.push(school.id);

    const roles = (await (await fetch(`${baseUrl}/api/v1/users/roles`, { headers: { Cookie: admin.cookie } })).json()).data;
    const mtRole = roles.find((r) => r.code === 'master_trainer');
    const cSupRole = roles.find((r) => r.code === 'county_supervisor');
    const oSupRole = roles.find((r) => r.code === 'overall_supervisor');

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

    const mtAEmail = `rep-mt-a-${suffix}@example.test`;
    const mtBEmail = `rep-mt-b-${suffix}@example.test`;
    const cSupEmail = `rep-csup-a-${suffix}@example.test`;
    const oSupEmail = `rep-osup-${suffix}@example.test`;

    await createUser('Report MT A', mtAEmail, 'county', { role_id: mtRole.id, county_id: countyA.id });
    await createUser('Report MT B', mtBEmail, 'county', { role_id: mtRole.id, county_id: countyB.id });
    await createUser('County Supervisor A', cSupEmail, 'county', { role_id: cSupRole.id, county_id: countyA.id });
    await createUser('Overall Supervisor', oSupEmail, 'global', { role_id: oSupRole.id });

    const mtA = await loginAs(baseUrl, mtAEmail, 'Password123!');
    const mtB = await loginAs(baseUrl, mtBEmail, 'Password123!');
    const cSup = await loginAs(baseUrl, cSupEmail, 'Password123!');
    const oSup = await loginAs(baseUrl, oSupEmail, 'Password123!');

    // Create a school visit in County A to link into the report
    const visit = (
      await (
        await fetch(`${baseUrl}/api/v1/visits`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
          body: JSON.stringify({
            school_id: school.id,
            visit_date: '2026-10-15',
            purpose: 'Quarterly computing mentorship visit'
          })
        })
      ).json()
    ).data;
    createdVisitIds.push(visit.id);

    // 1. Create Draft Report without narrative/items -> submit rejected until complete
    const draftRes = await fetch(`${baseUrl}/api/v1/reports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: JSON.stringify({
        report_type: 'school_visit',
        county_id: countyA.id,
        title: `County A School Visits Q4 ${suffix}`
      })
    });
    assert.equal(draftRes.status, 201);
    const report1 = (await draftRes.json()).data;
    createdReportIds.push(report1.id);
    assert.equal(report1.status, 'Draft');

    const failSubmitNoNarrative = await fetch(`${baseUrl}/api/v1/reports/${report1.id}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: JSON.stringify({})
    });
    assert.equal(failSubmitNoNarrative.status, 422);

    // Update draft with narrative + linked visit
    const updateDraftRes = await fetch(`${baseUrl}/api/v1/reports/${report1.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: JSON.stringify({
        narrative_summary: 'Completed Q4 school visit with strong computing lab engagement.',
        item_ids: [visit.id]
      })
    });
    assert.equal(updateDraftRes.status, 200);

    // Anti-double-reporting: linking the same visit to a second report fails (409 ITEM_ALREADY_LINKED)
    const dupItemReportRes = await fetch(`${baseUrl}/api/v1/reports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: JSON.stringify({
        report_type: 'school_visit',
        county_id: countyA.id,
        title: `Duplicate Item Report ${suffix}`,
        item_ids: [visit.id]
      })
    });
    assert.equal(dupItemReportRes.status, 409);
    assert.equal((await dupItemReportRes.json()).error.code, 'ITEM_ALREADY_LINKED');

    // 2. Submit report -> v1 snapshot created & report locked for edits while pending
    const submit1Res = await fetch(`${baseUrl}/api/v1/reports/${report1.id}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: JSON.stringify({})
    });
    assert.equal(submit1Res.status, 200);
    const sub1 = (await submit1Res.json()).data;
    assert.equal(sub1.status, 'Submitted - Pending Approval');
    assert.equal(sub1.current_version, 1);
    assert.equal(sub1.snapshot.metrics.visits_count, 1);

    const editWhilePending = await fetch(`${baseUrl}/api/v1/reports/${report1.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: JSON.stringify({ title: 'Should fail while pending' })
    });
    assert.equal(editWhilePending.status, 409);

    // 3. County Supervisor can add pre-review note, but cannot approve (403)
    const preNoteRes = await fetch(`${baseUrl}/api/v1/reports/${report1.id}/prereview-note`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cSup.cookie, 'x-csrf-token': cSup.csrfToken },
      body: JSON.stringify({ comments: 'Verified county school visit logs match field schedule.' })
    });
    assert.equal(preNoteRes.status, 201);

    const cSupApproveDenied = await fetch(`${baseUrl}/api/v1/reports/${report1.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cSup.cookie, 'x-csrf-token': cSup.csrfToken },
      body: JSON.stringify({})
    });
    assert.equal(cSupApproveDenied.status, 403);

    // 4. Overall Project Supervisor returns report for correction -> Master Trainer edits & resubmits (v2)
    const returnRes = await fetch(`${baseUrl}/api/v1/reports/${report1.id}/return`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: oSup.cookie, 'x-csrf-token': oSup.csrfToken },
      body: JSON.stringify({ comments: 'Please expand narrative with follow-up milestones.' })
    });
    assert.equal(returnRes.status, 200);
    assert.equal((await returnRes.json()).data.status, 'Correction Required');

    const editAfterReturn = await fetch(`${baseUrl}/api/v1/reports/${report1.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: JSON.stringify({
        narrative_summary: 'Completed Q4 school visit with follow-up milestones scheduled for November.'
      })
    });
    assert.equal(editAfterReturn.status, 200);

    const resubmitRes = await fetch(`${baseUrl}/api/v1/reports/${report1.id}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: JSON.stringify({})
    });
    assert.equal(resubmitRes.status, 200);
    const sub2 = (await resubmitRes.json()).data;
    assert.equal(sub2.status, 'Resubmitted');
    assert.equal(sub2.current_version, 2);

    // 5. Overall Project Supervisor approves & locks -> edits blocked -> reopen unlocks with reason
    const approveRes = await fetch(`${baseUrl}/api/v1/reports/${report1.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: oSup.cookie, 'x-csrf-token': oSup.csrfToken },
      body: JSON.stringify({ comments: 'Approved for official Q4 reporting.' })
    });
    assert.equal(approveRes.status, 200);
    const approved = (await approveRes.json()).data;
    assert.equal(approved.status, 'Approved');
    assert.equal(approved.is_locked, 1);

    const editWhileApproved = await fetch(`${baseUrl}/api/v1/reports/${report1.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: JSON.stringify({ title: 'Blocked locked edit' })
    });
    assert.equal(editWhileApproved.status, 409);
    assert.equal((await editWhileApproved.json()).error.code, 'REPORT_LOCKED');

    const reopenRes = await fetch(`${baseUrl}/api/v1/reports/${report1.id}/reopen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: oSup.cookie, 'x-csrf-token': oSup.csrfToken },
      body: JSON.stringify({ comments: 'Amendment required to attach additional lab audit note.' })
    });
    assert.equal(reopenRes.status, 200);
    const reopened = (await reopenRes.json()).data;
    assert.equal(reopened.status, 'Correction Required');
    assert.equal(reopened.is_locked, 0);

    // Verify full version & review history
    const detail = (
      await (await fetch(`${baseUrl}/api/v1/reports/${report1.id}`, { headers: { Cookie: oSup.cookie } })).json()
    ).data;
    assert.equal(detail.versions.length, 2);
    assert.equal(detail.reviews.length, 4); // prereview_note, returned_for_correction, approved, reopened

    // 6. County Scoping (AC-17): County B Trainer cannot view County A report
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/reports/${report1.id}`, { headers: { Cookie: mtB.cookie } })).status,
      403
    );

    // 7. UI pages render cleanly with zero inline scripts
    for (const p of ['/reports', `/reports/${report1.id}`]) {
      const pageRes = await fetch(`${baseUrl}${p}`, { headers: { Cookie: oSup.cookie } });
      assert.equal(pageRes.status, 200, `Expected 200 on ${p}`);
      const html = await pageRes.text();
      assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (createdReportIds.length > 0) {
      const ph = createdReportIds.map(() => '?').join(',');
      await query(`DELETE FROM reports WHERE id IN (${ph})`, createdReportIds);
    }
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
