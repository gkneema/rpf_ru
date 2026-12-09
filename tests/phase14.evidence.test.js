const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const config = require('../src/config/env');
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

const VALID_PDF_BUF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'utf8');
const VALID_PNG_BUF = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

test('Phase 14 Private Evidence: magic-byte validation, private storage, RBAC/scoped downloads & locked report guard', async () => {
  await runMigrations();
  const pool = getPool();
  await seedRolesPermissions(pool);
  await seedGovernance(pool);

  const app = createApp({ enableSessionCleanup: false });
  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const suffix = Date.now();
  const createdDocIds = [];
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
            name: `Evidence School A ${suffix}`
          })
        })
      ).json()
    ).data;
    createdSchoolIds.push(school.id);

    const roles = (await (await fetch(`${baseUrl}/api/v1/users/roles`, { headers: { Cookie: admin.cookie } })).json()).data;
    const mtRole = roles.find((r) => r.code === 'master_trainer');
    const viewerRole = roles.find((r) => r.code === 'read_only_viewer');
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

    const mtAEmail = `ev-mt-a-${suffix}@example.test`;
    const mtBEmail = `ev-mt-b-${suffix}@example.test`;
    const viewerAEmail = `ev-view-a-${suffix}@example.test`;
    const supEmail = `ev-sup-${suffix}@example.test`;

    await createUser('Ev MT A', mtAEmail, 'county', { role_id: mtRole.id, county_id: countyA.id });
    await createUser('Ev MT B', mtBEmail, 'county', { role_id: mtRole.id, county_id: countyB.id });
    await createUser('Ev Viewer A', viewerAEmail, 'county', { role_id: viewerRole.id, county_id: countyA.id });
    await createUser('Ev Supervisor', supEmail, 'global', { role_id: supRole.id });

    const mtA = await loginAs(baseUrl, mtAEmail, 'Password123!');
    const mtB = await loginAs(baseUrl, mtBEmail, 'Password123!');
    const viewerA = await loginAs(baseUrl, viewerAEmail, 'Password123!');
    const sup = await loginAs(baseUrl, supEmail, 'Password123!');

    // Create a school visit + draft report linked to that visit
    const visit = (
      await (
        await fetch(`${baseUrl}/api/v1/visits`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
          body: JSON.stringify({
            school_id: school.id,
            visit_date: '2026-10-20',
            purpose: 'Evidence attachment check visit'
          })
        })
      ).json()
    ).data;
    createdVisitIds.push(visit.id);

    const report = (
      await (
        await fetch(`${baseUrl}/api/v1/reports`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
          body: JSON.stringify({
            report_type: 'school_visit',
            county_id: countyA.id,
            title: `Evidence Report ${suffix}`,
            narrative_summary: 'Detailed narrative with signed attendance PDF and classroom photo.',
            item_ids: [visit.id]
          })
        })
      ).json()
    ).data;
    createdReportIds.push(report.id);

    // 1. Reject disguised PDF (bad magic bytes) and unsupported .html extension
    const fakePdfForm = new FormData();
    fakePdfForm.append('files', new Blob([Buffer.from('<html>not a pdf</html>')], { type: 'application/pdf' }), 'fake.pdf');
    const fakePdfRes = await fetch(`${baseUrl}/api/v1/evidence/report/${report.id}`, {
      method: 'POST',
      headers: { Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: fakePdfForm
    });
    assert.equal(fakePdfRes.status, 422);
    assert.equal((await fakePdfRes.json()).error.code, 'INVALID_FILE_SIGNATURE');

    const badExtForm = new FormData();
    badExtForm.append('files', new Blob([Buffer.from('<script>alert(1)</script>')], { type: 'text/html' }), 'xss.html');
    const badExtRes = await fetch(`${baseUrl}/api/v1/evidence/report/${report.id}`, {
      method: 'POST',
      headers: { Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: badExtForm
    });
    assert.equal(badExtRes.status, 422);
    assert.equal((await badExtRes.json()).error.code, 'UNSUPPORTED_FILE_TYPE');

    // Reject > 5 files in one upload
    const tooManyForm = new FormData();
    for (let i = 0; i < 6; i += 1) {
      tooManyForm.append('files', new Blob([VALID_PDF_BUF], { type: 'application/pdf' }), `doc-${i}.pdf`);
    }
    const tooManyRes = await fetch(`${baseUrl}/api/v1/evidence/report/${report.id}`, {
      method: 'POST',
      headers: { Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: tooManyForm
    });
    assert.equal(tooManyRes.status, 422);
    assert.equal((await tooManyRes.json()).error.code, 'TOO_MANY_FILES');

    // 2. Upload 2 valid evidence files (PDF + PNG) to the draft report
    const goodForm = new FormData();
    goodForm.append('files', new Blob([VALID_PDF_BUF], { type: 'application/pdf' }), 'signed-register.pdf');
    goodForm.append('files', new Blob([VALID_PNG_BUF], { type: 'image/png' }), 'classroom-photo.png');
    goodForm.append('description', 'Signed attendance scan and lab photo');

    const uploadRes = await fetch(`${baseUrl}/api/v1/evidence/report/${report.id}`, {
      method: 'POST',
      headers: { Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: goodForm
    });
    assert.equal(uploadRes.status, 201);
    const uploadedDocs = (await uploadRes.json()).data;
    assert.equal(uploadedDocs.length, 2);
    for (const d of uploadedDocs) createdDocIds.push(d.id);
    const pdfDoc = uploadedDocs.find((d) => d.original_name === 'signed-register.pdf');

    // Verify file is NOT exposed via /storage/uploads/...
    const storedRow = (await query('SELECT stored_name FROM documents WHERE id = ?', [pdfDoc.id]))[0];
    const directStorageRes = await fetch(`${baseUrl}/storage/uploads/${storedRow.stored_name}`);
    assert.equal(directStorageRes.status, 404);

    // 3. Authorized downloads vs RBAC & Scope blocks
    const unauthDl = await fetch(`${baseUrl}/api/v1/evidence/${pdfDoc.id}/download`);
    assert.equal(unauthDl.status, 401);

    const viewerDl = await fetch(`${baseUrl}/api/v1/evidence/${pdfDoc.id}/download`, {
      headers: { Cookie: viewerA.cookie }
    });
    assert.equal(viewerDl.status, 403);

    const crossCountyDl = await fetch(`${baseUrl}/api/v1/evidence/${pdfDoc.id}/download`, {
      headers: { Cookie: mtB.cookie }
    });
    assert.equal(crossCountyDl.status, 403);

    const supDl = await fetch(`${baseUrl}/api/v1/evidence/${pdfDoc.id}/download`, {
      headers: { Cookie: sup.cookie }
    });
    assert.equal(supDl.status, 200);
    assert.equal(supDl.headers.get('content-type'), 'application/pdf');
    assert.match(supDl.headers.get('content-disposition') || '', /attachment; filename="signed-register\.pdf"/);
    assert.equal(supDl.headers.get('x-content-type-options'), 'nosniff');
    const dlBuf = Buffer.from(await supDl.arrayBuffer());
    assert.deepEqual(dlBuf, VALID_PDF_BUF);

    // 4. Submit & Approve report -> locked report blocks new uploads & removals (409 REPORT_LOCKED)
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/reports/${report.id}/submit`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
          body: JSON.stringify({})
        })
      ).status,
      200
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/reports/${report.id}/approve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: sup.cookie, 'x-csrf-token': sup.csrfToken },
          body: JSON.stringify({ comments: 'Approved with evidence' })
        })
      ).status,
      200
    );

    const lockedUploadForm = new FormData();
    lockedUploadForm.append('files', new Blob([VALID_PDF_BUF], { type: 'application/pdf' }), 'late.pdf');
    const lockedUploadRes = await fetch(`${baseUrl}/api/v1/evidence/report/${report.id}`, {
      method: 'POST',
      headers: { Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: lockedUploadForm
    });
    assert.equal(lockedUploadRes.status, 409);
    assert.equal((await lockedUploadRes.json()).error.code, 'REPORT_LOCKED');

    const lockedRemoveRes = await fetch(`${baseUrl}/api/v1/evidence/${pdfDoc.id}`, {
      method: 'DELETE',
      headers: { Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken }
    });
    assert.equal(lockedRemoveRes.status, 409);

    // 5. Upload & soft-remove on unlocked school_visit entity
    const visitForm = new FormData();
    visitForm.append('files', new Blob([VALID_PNG_BUF], { type: 'image/png' }), 'visit-snap.png');
    const visitUploadRes = await fetch(`${baseUrl}/api/v1/evidence/school_visit/${visit.id}`, {
      method: 'POST',
      headers: { Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken },
      body: visitForm
    });
    assert.equal(visitUploadRes.status, 201);
    const visitDoc = (await visitUploadRes.json()).data[0];
    createdDocIds.push(visitDoc.id);

    const removeVisitDocRes = await fetch(`${baseUrl}/api/v1/evidence/${visitDoc.id}`, {
      method: 'DELETE',
      headers: { Cookie: mtA.cookie, 'x-csrf-token': mtA.csrfToken }
    });
    assert.equal(removeVisitDocRes.status, 200);
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/evidence/${visitDoc.id}/download`, { headers: { Cookie: mtA.cookie } })).status,
      404
    );

    // 6. Report detail page renders Evidence panel with zero inline scripts
    const pageRes = await fetch(`${baseUrl}/reports/${report.id}`, { headers: { Cookie: sup.cookie } });
    assert.equal(pageRes.status, 200);
    const html = await pageRes.text();
    assert.match(html, /Supporting Documents &amp; Photos/);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (createdDocIds.length > 0) {
      const ph = createdDocIds.map(() => '?').join(',');
      const docRows = await query(`SELECT stored_name FROM documents WHERE id IN (${ph})`, createdDocIds);
      for (const row of docRows) {
        await fs.unlink(path.join(config.uploads.dir, row.stored_name)).catch(() => {});
      }
      await query(`DELETE FROM documents WHERE id IN (${ph})`, createdDocIds);
    }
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
