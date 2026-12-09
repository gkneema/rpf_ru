const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { getPool, query, closePool } = require('../src/config/db');
const { runMigrations } = require('../database/migrate');
const { seed: seedRolesPermissions } = require('../database/seeds/001_roles_permissions');
const { seed: seedGovernance } = require('../database/seeds/002_governance_defaults');
const {
  parseCsvBuffer,
  parseXlsxBuffer,
  buildXlsxBuffer
} = require('../src/utils/spreadsheet');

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

async function uploadImport({ baseUrl, session, importType, filename, mimeType, buffer, mode = 'dry_run', updateExisting = false }) {
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mimeType }), filename);
  form.append('mode', mode);
  form.append('update_existing', String(updateExisting));
  return fetch(`${baseUrl}/api/v1/imports/${importType}`, {
    method: 'POST',
    headers: {
      Cookie: session.cookie,
      'x-csrf-token': session.csrfToken
    },
    body: form
  });
}

test('spreadsheet parser handles quoted CSV with BOM and XLSX ZIP round-trips', () => {
  const csvBuf = Buffer.from('\uFEFFname,sub_county,notes\r\n"St. Mary\'s, Primary",Westlands,"Quoted ""OK"""\r\n', 'utf8');
  const parsedCsv = parseCsvBuffer(csvBuf);
  assert.equal(parsedCsv.rows.length, 1);
  assert.equal(parsedCsv.rows[0].values.name, "St. Mary's, Primary");
  assert.equal(parsedCsv.rows[0].values.notes, 'Quoted "OK"');

  const xlsxBuf = buildXlsxBuffer(
    ['full_name', 'school_name', 'tsc_number'],
    [
      { full_name: 'Jane & Co.', school_name: "St. Anne's <North>", tsc_number: '' },
      { full_name: 'Peter Otieno', school_name: 'Kasarani Primary', tsc_number: 'TSC-999' }
    ],
    'Teachers'
  );
  assert.equal(xlsxBuf[0], 0x50);
  assert.equal(xlsxBuf[1], 0x4b);
  const parsedXlsx = parseXlsxBuffer(xlsxBuf);
  assert.equal(parsedXlsx.rows.length, 2);
  assert.equal(parsedXlsx.rows[0].values.full_name, 'Jane & Co.');
  assert.equal(parsedXlsx.rows[0].values.school_name, "St. Anne's <North>");
  assert.equal(parsedXlsx.rows[0].values.tsc_number, '');
  assert.equal(parsedXlsx.rows[1].values.tsc_number, 'TSC-999');
});

test('Phase 6 Bulk CSV/XLSX Imports: templates, dry-run, commit, updates, scoping & RBAC', async () => {
  await runMigrations();
  const pool = getPool();
  await seedRolesPermissions(pool);
  await seedGovernance(pool);

  const app = createApp({ enableSessionCleanup: false });
  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const suffix = Date.now();
  const createdImportIds = [];
  const createdSchoolIds = [];
  const createdTeacherIds = [];
  const createdUserIds = [];

  try {
    const adminEmail = (process.env.SEED_ADMIN_EMAIL || 'admin@grantme.local').trim().toLowerCase();
    const adminPassword = process.env.SEED_ADMIN_PASSWORD || 'ChangeMe123!';
    const admin = await loginAs(baseUrl, adminEmail, adminPassword);

    const counties = (await (await fetch(`${baseUrl}/api/v1/counties`, { headers: { Cookie: admin.cookie } })).json()).data;
    assert.ok(counties.length >= 2);
    const countyA = counties[0];
    const countyB = counties[1];

    // 1. Downloadable CSV and XLSX templates
    const csvTplRes = await fetch(`${baseUrl}/api/v1/imports/templates/schools?format=csv`, {
      headers: { Cookie: admin.cookie }
    });
    assert.equal(csvTplRes.status, 200);
    assert.match(csvTplRes.headers.get('content-type') || '', /text\/csv/i);
    const csvTplText = await csvTplRes.text();
    assert.match(csvTplText, /county_code,school_category_code,name/);

    const xlsxTplRes = await fetch(`${baseUrl}/api/v1/imports/templates/teachers?format=xlsx`, {
      headers: { Cookie: admin.cookie }
    });
    assert.equal(xlsxTplRes.status, 200);
    const xlsxTplBuf = Buffer.from(await xlsxTplRes.arrayBuffer());
    assert.equal(xlsxTplBuf[0], 0x50);
    assert.equal(xlsxTplBuf[1], 0x4b);

    // 2. Reject invalid file extension & fake .xlsx signature
    const badExtRes = await uploadImport({
      baseUrl,
      session: admin,
      importType: 'schools',
      filename: 'payload.exe',
      mimeType: 'application/octet-stream',
      buffer: Buffer.from('MZfake')
    });
    assert.equal(badExtRes.status, 422);
    assert.equal((await badExtRes.json()).error.code, 'UNSUPPORTED_FILE_TYPE');

    const fakeXlsxRes = await uploadImport({
      baseUrl,
      session: admin,
      importType: 'schools',
      filename: 'fake.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: Buffer.from('not-a-zip-archive')
    });
    assert.equal(fakeXlsxRes.status, 422);
    assert.equal((await fakeXlsxRes.json()).error.code, 'INVALID_FILE_SIGNATURE');

    // 3. Schools CSV Dry-Run vs Commit + Update Existing
    const schCode = `IMP-${String(suffix).slice(-6)}`;
    const schoolsCsv = [
      'county_code,school_category_code,name,institution_code,sub_county',
      `${countyA.code},primary,"Import Horizon ${suffix} Primary",${schCode},Westlands`,
      `${countyA.code},primary,"Import Horizon ${suffix} Primary",${schCode},Westlands`,
      `INVALID-CTY,primary,"Invalid County School ${suffix}",,Nowhere`
    ].join('\r\n');

    const dryRunRes = await uploadImport({
      baseUrl,
      session: admin,
      importType: 'schools',
      filename: 'schools.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from(schoolsCsv, 'utf8'),
      mode: 'dry_run'
    });
    assert.equal(dryRunRes.status, 201);
    const dryRunBatch = (await dryRunRes.json()).data;
    createdImportIds.push(dryRunBatch.id);
    assert.equal(dryRunBatch.mode, 'dry_run');
    assert.equal(dryRunBatch.created_count, 1);
    assert.equal(dryRunBatch.skipped_count, 1);
    assert.equal(dryRunBatch.error_count, 1);

    // Dry-run must NOT persist school to DB
    const afterDryRows = await query('SELECT id FROM schools WHERE institution_code = ?', [schCode]);
    assert.equal(afterDryRows.length, 0);

    // Commit schools CSV
    const commitSchoolsRes = await uploadImport({
      baseUrl,
      session: admin,
      importType: 'schools',
      filename: 'schools.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from(schoolsCsv, 'utf8'),
      mode: 'commit'
    });
    assert.equal(commitSchoolsRes.status, 201);
    const commitSchoolsBatch = (await commitSchoolsRes.json()).data;
    createdImportIds.push(commitSchoolsBatch.id);
    assert.equal(commitSchoolsBatch.status, 'completed_with_errors');
    assert.equal(commitSchoolsBatch.created_count, 1);
    assert.equal(commitSchoolsBatch.skipped_count, 1);
    assert.equal(commitSchoolsBatch.error_count, 1);
    const importedSchoolId = commitSchoolsBatch.rows.find((r) => r.action === 'created')?.entityId;
    assert.ok(importedSchoolId);
    createdSchoolIds.push(importedSchoolId);

    // Re-import with update_existing=true updates existing school
    const updateCsv = [
      'county_code,school_category_code,name,institution_code,sub_county',
      `${countyA.code},primary,"Import Horizon ${suffix} Primary",${schCode},Kasarani`
    ].join('\r\n');
    const updateSchoolRes = await uploadImport({
      baseUrl,
      session: admin,
      importType: 'schools',
      filename: 'schools-update.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from(updateCsv, 'utf8'),
      mode: 'commit',
      updateExisting: true
    });
    assert.equal(updateSchoolRes.status, 201);
    const updateBatch = (await updateSchoolRes.json()).data;
    createdImportIds.push(updateBatch.id);
    assert.equal(updateBatch.updated_count, 1);

    // 4. Teachers .xlsx Import (with TSC + blank TSC + invalid school row)
    const tscCode = `IMPT-${String(suffix).slice(-6)}`;
    const teachersXlsx = buildXlsxBuffer(
      ['county_code', 'school_institution_code', 'school_name', 'full_name', 'tsc_number', 'phone', 'subject_area'],
      [
        {
          county_code: countyA.code,
          school_institution_code: schCode,
          school_name: '',
          full_name: `Imported Teacher One ${suffix}`,
          tsc_number: tscCode,
          phone: `+254722${String(suffix).slice(-6)}`,
          subject_area: 'Computing'
        },
        {
          county_code: countyA.code,
          school_institution_code: schCode,
          school_name: '',
          full_name: `Imported Teacher Two ${suffix}`,
          tsc_number: '',
          phone: '',
          subject_area: 'Mathematics'
        },
        {
          county_code: countyA.code,
          school_institution_code: 'NO-SUCH-SCHOOL',
          school_name: '',
          full_name: `Broken Row Teacher ${suffix}`,
          tsc_number: '',
          phone: '',
          subject_area: ''
        }
      ],
      'Teachers'
    );

    const teachersImportRes = await uploadImport({
      baseUrl,
      session: admin,
      importType: 'teachers',
      filename: 'teachers.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: teachersXlsx,
      mode: 'commit'
    });
    assert.equal(teachersImportRes.status, 201);
    const teachersBatch = (await teachersImportRes.json()).data;
    createdImportIds.push(teachersBatch.id);
    assert.equal(teachersBatch.created_count, 2);
    assert.equal(teachersBatch.error_count, 1);
    for (const r of teachersBatch.rows) {
      if (r.action === 'created' && r.entityId) createdTeacherIds.push(r.entityId);
    }

    // 5. County Scoping (AC-17) & RBAC enforcement
    const roles = (await (await fetch(`${baseUrl}/api/v1/users/roles`, { headers: { Cookie: admin.cookie } })).json()).data;
    const mtRole = roles.find((r) => r.code === 'master_trainer');
    const viewerRole = roles.find((r) => r.code === 'read_only_viewer');

    async function createUser(fullName, email, roleId, countyId) {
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
          scope_type: 'county',
          roles: [{ role_id: roleId, county_id: countyId }]
        })
      });
      assert.equal(res.status, 201);
      const u = (await res.json()).data;
      createdUserIds.push(u.id);
      return u;
    }

    const mtEmail = `mt-imports-${suffix}@example.test`;
    const viewerEmail = `viewer-imports-${suffix}@example.test`;
    await createUser('County A Importer', mtEmail, mtRole.id, countyA.id);
    await createUser('County A Viewer', viewerEmail, viewerRole.id, countyA.id);

    const mt = await loginAs(baseUrl, mtEmail, 'Password123!');
    const scopedCsv = [
      'county_code,school_category_code,name',
      `${countyA.code},primary,"Scoped Allowed ${suffix} Primary"`,
      `${countyB.code},primary,"Scoped Denied ${suffix} Primary"`
    ].join('\r\n');

    const mtImportRes = await uploadImport({
      baseUrl,
      session: mt,
      importType: 'schools',
      filename: 'scoped.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from(scopedCsv, 'utf8'),
      mode: 'commit'
    });
    assert.equal(mtImportRes.status, 201);
    const mtBatch = (await mtImportRes.json()).data;
    createdImportIds.push(mtBatch.id);
    assert.equal(mtBatch.created_count, 1);
    assert.equal(mtBatch.error_count, 1);
    assert.match(mtBatch.rows[1].errorMessage, /outside your assigned scope/i);
    if (mtBatch.rows[0].entityId) createdSchoolIds.push(mtBatch.rows[0].entityId);

    // Master Trainer can inspect own batch, blocked from SA's batch
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/imports/${mtBatch.id}`, { headers: { Cookie: mt.cookie } })).status,
      200
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/imports/${commitSchoolsBatch.id}`, { headers: { Cookie: mt.cookie } })).status,
      403
    );

    // Read-Only Viewer blocked from imports completely
    const viewer = await loginAs(baseUrl, viewerEmail, 'Password123!');
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/imports`, { headers: { Cookie: viewer.cookie } })).status,
      403
    );

    // 6. /imports UI page renders cleanly with zero inline scripts
    const pageRes = await fetch(`${baseUrl}/imports`, { headers: { Cookie: admin.cookie } });
    assert.equal(pageRes.status, 200);
    const html = await pageRes.text();
    assert.match(html, /Bulk CSV \/ Excel Imports/);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i);

    // 7. Audit logs record import.committed
    const auditLogs = (
      await (
        await fetch(`${baseUrl}/api/v1/audit-logs?action=import.committed`, {
          headers: { Cookie: admin.cookie }
        })
      ).json()
    ).data;
    assert.ok(auditLogs.some((log) => String(log.entity_id) === String(commitSchoolsBatch.id)));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (createdImportIds.length > 0) {
      const ph = createdImportIds.map(() => '?').join(',');
      await query(`DELETE FROM imports WHERE id IN (${ph})`, createdImportIds);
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
