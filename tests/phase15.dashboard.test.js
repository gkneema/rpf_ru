const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { getPool, query, closePool } = require('../src/config/db');
const { runMigrations } = require('../database/migrate');
const { seed: seedRolesPermissions } = require('../database/seeds/001_roles_permissions');
const { seed: seedGovernance } = require('../database/seeds/002_governance_defaults');
const { buildAttainment } = require('../src/modules/dashboard/dashboard.service');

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

test('buildAttainment displays N/A when target is null or zero and calculates 1-decimal percentages', () => {
  assert.deepEqual(buildAttainment(5, null), {
    actual: 5,
    target_value: null,
    attainment_pct: null,
    attainment_label: 'N/A'
  });
  assert.deepEqual(buildAttainment(5, 0), {
    actual: 5,
    target_value: null,
    attainment_pct: null,
    attainment_label: 'N/A'
  });
  assert.deepEqual(buildAttainment(1, 3), {
    actual: 1,
    target_value: 3,
    attainment_pct: 33.3,
    attainment_label: '33.3%'
  });
});

test('Phase 15 Dashboards: Official Approved vs Provisional gating, reopen drop, RBAC, Chart.js & scoping', async () => {
  await runMigrations();
  const pool = getPool();
  await seedRolesPermissions(pool);
  await seedGovernance(pool);

  const app = createApp({ enableSessionCleanup: false });
  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const suffix = Date.now();
  let testCountyId = null;
  const createdReportIds = [];
  const createdSessionIds = [];
  const createdVisitIds = [];
  const createdEventIds = [];
  const createdTeacherIds = [];
  const createdSchoolIds = [];
  const createdUserIds = [];

  try {
    const adminEmail = (process.env.SEED_ADMIN_EMAIL || 'admin@grantme.local').trim().toLowerCase();
    const adminPassword = process.env.SEED_ADMIN_PASSWORD || 'ChangeMe123!';
    const admin = await loginAs(baseUrl, adminEmail, adminPassword);

    const existingCounties = (
      await (await fetch(`${baseUrl}/api/v1/counties`, { headers: { Cookie: admin.cookie } })).json()
    ).data;
    const otherCountyId = existingCounties[0].id;
    const categories = (
      await (await fetch(`${baseUrl}/api/v1/settings/school-categories`, { headers: { Cookie: admin.cookie } })).json()
    ).data;
    const catPrimary = categories[0];

    // Create isolated test county so counts are 100% exact
    const countyRes = await fetch(`${baseUrl}/api/v1/counties`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
      body: JSON.stringify({ code: `DSH-${String(suffix).slice(-5)}`, name: `Dash County ${suffix}` })
    });
    assert.equal(countyRes.status, 201);
    testCountyId = (await countyRes.json()).data.id;

    // Create school + 2 teachers
    const school = (
      await (
        await fetch(`${baseUrl}/api/v1/schools`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
          body: JSON.stringify({
            county_id: testCountyId,
            school_category_id: catPrimary.id,
            name: `Dash School ${suffix}`
          })
        })
      ).json()
    ).data;
    createdSchoolIds.push(school.id);

    async function createTeacher(name) {
      const t = (
        await (
          await fetch(`${baseUrl}/api/v1/teachers`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
            body: JSON.stringify({ school_id: school.id, full_name: name })
          })
        ).json()
      ).data;
      createdTeacherIds.push(t.id);
      return t;
    }

    const t1 = await createTeacher(`Dash Teacher One ${suffix}`);
    const t2 = await createTeacher(`Dash Teacher Two ${suffix}`);

    // Activity 1: Initial Training Event + Check-In + Present attendance for t1
    const initEvent = (
      await (
        await fetch(`${baseUrl}/api/v1/training-events`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
          body: JSON.stringify({
            event_type: 'initial',
            county_id: testCountyId,
            title: `Dash Initial ${suffix}`,
            venue: 'Dash Hall',
            start_date: '2026-11-01',
            end_date: '2026-11-01'
          })
        })
      ).json()
    ).data;
    createdEventIds.push(initEvent.id);

    const inv = (
      await (
        await fetch(`${baseUrl}/api/v1/training-events/${initEvent.id}/invitations`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
          body: JSON.stringify({ teacher_id: t1.id })
        })
      ).json()
    ).data.invitations[0];

    const part = (
      await (
        await fetch(`${baseUrl}/api/v1/logistics/events/${initEvent.id}/check-in`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
          body: JSON.stringify({ invitation_id: inv.id })
        })
      ).json()
    ).data;

    await fetch(`${baseUrl}/api/v1/attendance/events/${initEvent.id}/days/${initEvent.days[0].id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
      body: JSON.stringify({ participant_id: part.id, status: 'Present' })
    });

    // Activity 2: School Visit
    const visit = (
      await (
        await fetch(`${baseUrl}/api/v1/visits`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
          body: JSON.stringify({ school_id: school.id, visit_date: '2026-11-05', purpose: 'Dash Visit' })
        })
      ).json()
    ).data;
    createdVisitIds.push(visit.id);

    // Activity 3: Cascading Session (t1 -> t2)
    const casc = (
      await (
        await fetch(`${baseUrl}/api/v1/cascading`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
          body: JSON.stringify({
            conducting_teacher_id: t1.id,
            session_date: '2026-11-10',
            topics_covered: 'Dash Cascading Topic'
          })
        })
      ).json()
    ).data;
    createdSessionIds.push(casc.id);

    await fetch(`${baseUrl}/api/v1/cascading/${casc.id}/participants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
      body: JSON.stringify({ recipient_teacher_id: t2.id })
    });

    function getIndicator(summary, code) {
      return summary.indicators.find((i) => i.code === code);
    }

    // 1. Before any Approved reports: Provisional sees 1/1/1, Official MUST see 0/0/0 (FR-064)
    const provBefore = (
      await (
        await fetch(`${baseUrl}/api/v1/dashboard/summary?mode=provisional&county_id=${testCountyId}`, {
          headers: { Cookie: admin.cookie }
        })
      ).json()
    ).data;
    assert.equal(getIndicator(provBefore, 'teachers_initial_trained').actual, 1);
    assert.equal(getIndicator(provBefore, 'schools_visited').actual, 1);
    assert.equal(getIndicator(provBefore, 'schools_visited').attainment_label, 'N/A');
    assert.equal(getIndicator(provBefore, 'teachers_cascaded').actual, 1);

    const offBefore = (
      await (
        await fetch(`${baseUrl}/api/v1/dashboard/summary?mode=official&county_id=${testCountyId}`, {
          headers: { Cookie: admin.cookie }
        })
      ).json()
    ).data;
    assert.equal(getIndicator(offBefore, 'teachers_initial_trained').actual, 0);
    assert.equal(getIndicator(offBefore, 'schools_visited').actual, 0);
    assert.equal(getIndicator(offBefore, 'teachers_cascaded').actual, 0);

    // 2. Create, Submit & Approve reports for all 3 streams
    async function createSubmitApprove(reportType, itemId) {
      const rep = (
        await (
          await fetch(`${baseUrl}/api/v1/reports`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
            body: JSON.stringify({
              report_type: reportType,
              county_id: testCountyId,
              title: `Dash ${reportType} ${suffix}`,
              narrative_summary: 'Verified field narrative for official grant reporting.',
              item_ids: [itemId]
            })
          })
        ).json()
      ).data;
      createdReportIds.push(rep.id);
      await fetch(`${baseUrl}/api/v1/reports/${rep.id}/submit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
        body: JSON.stringify({})
      });
      await fetch(`${baseUrl}/api/v1/reports/${rep.id}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
        body: JSON.stringify({ comments: 'Approved' })
      });
      return rep;
    }

    await createSubmitApprove('initial_training', initEvent.id);
    const visitRep = await createSubmitApprove('school_visit', visit.id);
    await createSubmitApprove('cascading', casc.id);

    const offAfter = (
      await (
        await fetch(`${baseUrl}/api/v1/dashboard/summary?mode=official&county_id=${testCountyId}`, {
          headers: { Cookie: admin.cookie }
        })
      ).json()
    ).data;
    assert.equal(getIndicator(offAfter, 'teachers_initial_trained').actual, 1);
    assert.equal(getIndicator(offAfter, 'schools_visited').actual, 1);
    assert.equal(getIndicator(offAfter, 'teachers_cascaded').actual, 1);
    assert.equal(offAfter.report_pipeline.Approved, 3);

    // 3. Reopening the visit report immediately removes it from Official counts while Provisional retains it
    await fetch(`${baseUrl}/api/v1/reports/${visitRep.id}/reopen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
      body: JSON.stringify({ comments: 'Reopened for verification' })
    });

    const offAfterReopen = (
      await (
        await fetch(`${baseUrl}/api/v1/dashboard/summary?mode=official&county_id=${testCountyId}`, {
          headers: { Cookie: admin.cookie }
        })
      ).json()
    ).data;
    assert.equal(getIndicator(offAfterReopen, 'schools_visited').actual, 0);

    // 4. RBAC & Scoping: Read-Only Viewer allowed Official only, denied Provisional (403) and other county (403)
    const roles = (await (await fetch(`${baseUrl}/api/v1/users/roles`, { headers: { Cookie: admin.cookie } })).json()).data;
    const viewerRole = roles.find((r) => r.code === 'read_only_viewer');
    const viewerEmail = `dash-viewer-${suffix}@example.test`;
    const viewerUser = (
      await (
        await fetch(`${baseUrl}/api/v1/users`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
          body: JSON.stringify({
            full_name: 'Dash Viewer',
            email: viewerEmail,
            password: 'Password123!',
            scope_type: 'county',
            roles: [{ role_id: viewerRole.id, county_id: testCountyId }]
          })
        })
      ).json()
    ).data;
    createdUserIds.push(viewerUser.id);

    const viewer = await loginAs(baseUrl, viewerEmail, 'Password123!');
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/dashboard/summary?mode=official`, { headers: { Cookie: viewer.cookie } })).status,
      200
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/dashboard/summary?mode=provisional`, { headers: { Cookie: viewer.cookie } })).status,
      403
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/dashboard/summary?mode=official&county_id=${otherCountyId}`, {
          headers: { Cookie: viewer.cookie }
        })
      ).status,
      403
    );

    // 5. Local Chart.js asset & CSP-safe /dashboard UI
    const chartJsRes = await fetch(`${baseUrl}/public/vendor/chart.umd.min.js`);
    assert.equal(chartJsRes.status, 200);

    const dashPageRes = await fetch(`${baseUrl}/dashboard`, { headers: { Cookie: admin.cookie } });
    assert.equal(dashPageRes.status, 200);
    const html = await dashPageRes.text();
    assert.match(html, /\/public\/vendor\/chart\.umd\.min\.js/);
    assert.match(html, /\/public\/js\/dashboard-charts\.js/);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (createdReportIds.length > 0) {
      const ph = createdReportIds.map(() => '?').join(',');
      await query(`DELETE FROM reports WHERE id IN (${ph})`, createdReportIds);
    }
    if (createdSessionIds.length > 0) {
      const ph = createdSessionIds.map(() => '?').join(',');
      await query(`DELETE FROM cascading_sessions WHERE id IN (${ph})`, createdSessionIds);
    }
    if (createdVisitIds.length > 0) {
      const ph = createdVisitIds.map(() => '?').join(',');
      await query(`DELETE FROM school_visits WHERE id IN (${ph})`, createdVisitIds);
    }
    for (const evId of createdEventIds) {
      await query('DELETE FROM training_attendance WHERE event_id = ?', [evId]);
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
    if (testCountyId) {
      await query('DELETE FROM counties WHERE id = ?', [testCountyId]);
    }
    await closePool();
  }
});
