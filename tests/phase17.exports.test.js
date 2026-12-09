const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { getPool, query, closePool } = require('../src/config/db');
const { runMigrations } = require('../database/migrate');
const { seed: seedRolesPermissions } = require('../database/seeds/001_roles_permissions');
const { seed: seedGovernance } = require('../database/seeds/002_governance_defaults');
const { sanitizeExportCell, parseCsvBuffer, parseXlsxBuffer } = require('../src/utils/spreadsheet');
const { buildReportPdfBuffer } = require('../src/utils/pdf');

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

test('sanitizeExportCell neutralizes spreadsheet formulas while preserving negative numbers', () => {
  assert.equal(sanitizeExportCell('=SUM(A1:A5)'), "'=SUM(A1:A5)");
  assert.equal(sanitizeExportCell('+254700000000'), "'+254700000000");
  assert.equal(sanitizeExportCell('@HYPERLINK("http://evil")'), `'@HYPERLINK("http://evil")`);
  assert.equal(sanitizeExportCell('-cmd|calc'), "'-cmd|calc");
  assert.equal(sanitizeExportCell('-42.5'), '-42.5');
  assert.equal(sanitizeExportCell('Normal School'), 'Normal School');
});

test('buildReportPdfBuffer generates valid multi-page PDF 1.4 documents', () => {
  const manyRows = Array.from({ length: 65 }, (_, idx) => ({
    code: `SCH-${idx + 1}`,
    name: `Sample Primary School ${idx + 1}`,
    status: 'Active'
  }));
  const pdf = buildReportPdfBuffer({
    title: 'Multi-Page Verification Report',
    subtitle: 'Automated Unit Test',
    metadata: [{ label: 'Generated (EAT)', value: '2026-12-09 12:00:00 EAT' }],
    sections: [
      {
        heading: 'Sample Table',
        columns: [
          { key: 'code', label: 'Code', width: 1.5 },
          { key: 'name', label: 'School Name', width: 4.0 },
          { key: 'status', label: 'Status', width: 1.2 }
        ],
        rows: manyRows
      }
    ]
  });

  const text = pdf.toString('latin1');
  assert.ok(text.startsWith('%PDF-1.4\n'), 'PDF must start with %PDF-1.4');
  assert.ok(text.includes('Page 1 of 2'), 'PDF should paginate across multiple pages');
  assert.ok(text.includes('Page 2 of 2'), 'PDF should include Page 2 of 2');
  assert.ok(text.trim().endsWith('%%EOF'), 'PDF must end with %%EOF');
});

test('Phase 17 Exports: Dashboard & Register CSV/XLSX/PDF, RBAC/Scope gating, Formula guard & Audit', async () => {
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
  const createdUserIds = [];
  const createdSchoolIds = [];
  const createdTeacherIds = [];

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

    const countyRes = await fetch(`${baseUrl}/api/v1/counties`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
      body: JSON.stringify({ code: `EXP-${String(suffix).slice(-5)}`, name: `Export County ${suffix}` })
    });
    assert.equal(countyRes.status, 201);
    testCountyId = (await countyRes.json()).data.id;

    // Create school with a formula-injection payload name & a teacher
    const schoolRes = await fetch(`${baseUrl}/api/v1/schools`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
      body: JSON.stringify({
        county_id: testCountyId,
        school_category_id: catPrimary.id,
        name: `=SUM(1,2) Export Academy ${suffix}`,
        institution_code: `EXS-${String(suffix).slice(-6)}`
      })
    });
    assert.equal(schoolRes.status, 201);
    const school = (await schoolRes.json()).data;
    createdSchoolIds.push(school.id);

    const teacherRes = await fetch(`${baseUrl}/api/v1/teachers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
      body: JSON.stringify({
        school_id: school.id,
        full_name: `Export Teacher ${suffix}`,
        tsc_number: `TSC-EXP-${String(suffix).slice(-6)}`
      })
    });
    assert.equal(teacherRes.status, 201);
    createdTeacherIds.push((await teacherRes.json()).data.id);

    // Create county-scoped Read-Only Viewer & Logistics Admin users
    const roles = (await (await fetch(`${baseUrl}/api/v1/users/roles`, { headers: { Cookie: admin.cookie } })).json()).data;
    const viewerRole = roles.find((r) => r.code === 'read_only_viewer');
    const logRole = roles.find((r) => r.code === 'logistics_admin');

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

    const viewerEmail = `exp-viewer-${suffix}@example.test`;
    const logEmail = `exp-log-${suffix}@example.test`;
    await createUser('County Export Viewer', viewerEmail, 'county', { role_id: viewerRole.id, county_id: testCountyId });
    await createUser('County Logistics User', logEmail, 'county', { role_id: logRole.id, county_id: testCountyId });

    const viewer = await loginAs(baseUrl, viewerEmail, 'Password123!');
    const logUser = await loginAs(baseUrl, logEmail, 'Password123!');

    // 1. Dashboard exports (CSV, multi-sheet XLSX, PDF)
    const dashCsvRes = await fetch(
      `${baseUrl}/api/v1/exports/dashboard?format=csv&mode=official&county_id=${testCountyId}`,
      { headers: { Cookie: admin.cookie } }
    );
    assert.equal(dashCsvRes.status, 200);
    assert.match(dashCsvRes.headers.get('content-type') || '', /text\/csv/i);
    assert.match(dashCsvRes.headers.get('content-disposition') || '', /attachment; filename="grant-me-dashboard-official-/);
    const dashCsvParsed = parseCsvBuffer(Buffer.from(await dashCsvRes.arrayBuffer()));
    assert.equal(dashCsvParsed.rows.length, 4, 'Dashboard CSV should export all 4 core indicators');

    const dashXlsxRes = await fetch(
      `${baseUrl}/api/v1/exports/dashboard?format=xlsx&mode=provisional&county_id=${testCountyId}`,
      { headers: { Cookie: admin.cookie } }
    );
    assert.equal(dashXlsxRes.status, 200);
    assert.match(dashXlsxRes.headers.get('content-type') || '', /spreadsheetml\.sheet/i);
    const dashXlsxBuf = Buffer.from(await dashXlsxRes.arrayBuffer());
    assert.equal(dashXlsxBuf.subarray(0, 2).toString('utf8'), 'PK', 'XLSX must be a valid ZIP archive');
    const dashXlsxParsed = parseXlsxBuffer(dashXlsxBuf);
    assert.equal(dashXlsxParsed.rows.length, 4);

    const dashPdfRes = await fetch(
      `${baseUrl}/api/v1/exports/dashboard?format=pdf&mode=official&county_id=${testCountyId}`,
      { headers: { Cookie: admin.cookie } }
    );
    assert.equal(dashPdfRes.status, 200);
    assert.equal(dashPdfRes.headers.get('content-type'), 'application/pdf');
    const dashPdfText = Buffer.from(await dashPdfRes.arrayBuffer()).toString('latin1');
    assert.ok(dashPdfText.startsWith('%PDF-1.4\n'));
    assert.ok(dashPdfText.includes('Official Approved Metrics Only'));
    assert.ok(dashPdfText.trim().endsWith('%%EOF'));

    // 2. RBAC & Scope Gating (FR-073 / FR-074 / Sec. 2 RBAC Matrix)
    // Read-Only Viewer: Official allowed, Provisional denied, Cross-county denied
    const viewerOfficialOk = await fetch(
      `${baseUrl}/api/v1/exports/dashboard?format=pdf&mode=official&county_id=${testCountyId}`,
      { headers: { Cookie: viewer.cookie } }
    );
    assert.equal(viewerOfficialOk.status, 200);

    const viewerProvisionalDenied = await fetch(
      `${baseUrl}/api/v1/exports/dashboard?format=pdf&mode=provisional&county_id=${testCountyId}`,
      { headers: { Cookie: viewer.cookie } }
    );
    assert.equal(viewerProvisionalDenied.status, 403);

    const viewerCrossCountyDenied = await fetch(
      `${baseUrl}/api/v1/exports/dashboard?format=csv&mode=official&county_id=${otherCountyId}`,
      { headers: { Cookie: viewer.cookie } }
    );
    assert.equal(viewerCrossCountyDenied.status, 403);
    assert.equal((await viewerCrossCountyDenied.json()).error.code, 'SCOPE_FORBIDDEN');

    // Logistics Admin: Denied visits export (no visits:view) & official dashboard, allowed attendance export
    const logVisitsDenied = await fetch(
      `${baseUrl}/api/v1/exports/registers/visits?format=csv&county_id=${testCountyId}`,
      { headers: { Cookie: logUser.cookie } }
    );
    assert.equal(logVisitsDenied.status, 403);

    const logAttendanceOk = await fetch(
      `${baseUrl}/api/v1/exports/registers/attendance?format=xlsx&county_id=${testCountyId}`,
      { headers: { Cookie: logUser.cookie } }
    );
    assert.equal(logAttendanceOk.status, 200);

    // Invalid format & unknown dataset validation
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/exports/dashboard?format=exe`, { headers: { Cookie: admin.cookie } })).status,
      422
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/exports/registers/unknown-table?format=csv`, { headers: { Cookie: admin.cookie } })).status,
      404
    );

    // 3. Register exports + CSV/XLSX Formula Injection Neutralization
    const schoolsCsvRes = await fetch(
      `${baseUrl}/api/v1/exports/registers/schools?format=csv&county_id=${testCountyId}`,
      { headers: { Cookie: admin.cookie } }
    );
    assert.equal(schoolsCsvRes.status, 200);
    const schoolsCsvParsed = parseCsvBuffer(Buffer.from(await schoolsCsvRes.arrayBuffer()));
    assert.equal(schoolsCsvParsed.rows.length, 1);
    assert.ok(
      schoolsCsvParsed.rows[0].values.school_name.startsWith("'=SUM(1,2)"),
      'CSV export must neutralize leading formula characters'
    );

    const schoolsXlsxRes = await fetch(
      `${baseUrl}/api/v1/exports/registers/schools?format=xlsx&county_id=${testCountyId}`,
      { headers: { Cookie: admin.cookie } }
    );
    assert.equal(schoolsXlsxRes.status, 200);
    const schoolsXlsxParsed = parseXlsxBuffer(Buffer.from(await schoolsXlsxRes.arrayBuffer()));
    assert.ok(
      schoolsXlsxParsed.rows[0].values.school_name.startsWith("'=SUM(1,2)"),
      'XLSX export must neutralize leading formula characters'
    );

    // Verify all remaining register datasets export cleanly as PDF
    for (const ds of ['schools', 'teachers', 'training-events', 'visits', 'cascading', 'reports']) {
      const res = await fetch(`${baseUrl}/api/v1/exports/registers/${ds}?format=pdf&county_id=${testCountyId}`, {
        headers: { Cookie: admin.cookie }
      });
      assert.equal(res.status, 200, `PDF export for ${ds} should succeed`);
      const buf = Buffer.from(await res.arrayBuffer());
      assert.ok(buf.toString('latin1').startsWith('%PDF-1.4\n'), `${ds} PDF must be valid PDF 1.4`);
    }

    // 4. Audit trail verification
    const auditRows = await query(
      "SELECT action, entity_id FROM audit_logs WHERE actor_user_id = ? AND action = 'export.generated' ORDER BY id DESC LIMIT 10",
      [admin.user.id]
    );
    assert.ok(auditRows.length >= 3, 'Export executions must be recorded in audit_logs');

    // 5. Dashboard UI renders export buttons & keeps strict CSP (no inline scripts)
    const dashUiRes = await fetch(`${baseUrl}/dashboard`, { headers: { Cookie: viewer.cookie } });
    assert.equal(dashUiRes.status, 200);
    const dashHtml = await dashUiRes.text();
    assert.match(dashHtml, /Export CSV/);
    assert.match(dashHtml, /Export Excel/);
    assert.match(dashHtml, /Export PDF/);
    assert.ok(!/<script(?![^>]*\bsrc=)/i.test(dashHtml), 'Dashboard must have zero inline scripts');
  } finally {
    server.close();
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
      await query(`DELETE FROM user_roles WHERE user_id IN (${ph})`, createdUserIds);
      await query(`DELETE FROM users WHERE id IN (${ph})`, createdUserIds);
    }
    if (testCountyId) {
      await query('DELETE FROM counties WHERE id = ?', [testCountyId]);
    }
    await closePool();
  }
});
