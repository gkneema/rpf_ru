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

test('Phase 5 Central Teacher Register: TSC NULL coercion, duplicate screening, transfers, RBAC & scoping', async () => {
  await runMigrations();
  const pool = getPool();
  await seedRolesPermissions(pool);
  await seedGovernance(pool);

  const app = createApp({ enableSessionCleanup: false });
  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const suffix = Date.now();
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
    assert.ok(counties.length >= 2 && categories.length >= 2);
    const countyA = counties[0];
    const countyB = counties[1];
    const catPrimary = categories[0];
    const catSecondary = categories[1];

    async function createSchool(countyId, categoryId, name) {
      const res = await fetch(`${baseUrl}/api/v1/schools`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: admin.cookie,
          'x-csrf-token': admin.csrfToken
        },
        body: JSON.stringify({ county_id: countyId, school_category_id: categoryId, name })
      });
      assert.equal(res.status, 201);
      const data = (await res.json()).data;
      createdSchoolIds.push(data.id);
      return data;
    }

    const schoolA1 = await createSchool(countyA.id, catPrimary.id, `TchrReg Primary A1 ${suffix}`);
    const schoolA2 = await createSchool(countyA.id, catSecondary.id, `TchrReg JSS A2 ${suffix}`);
    const schoolB1 = await createSchool(countyB.id, catPrimary.id, `TchrReg Primary B1 ${suffix}`);

    // 1. Multiple teachers with blank/whitespace TSC number must NOT collide on UNIQUE index
    const blankTsc1Res = await fetch(`${baseUrl}/api/v1/teachers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        school_id: schoolA1.id,
        full_name: `Alice NoTsc ${suffix}`,
        tsc_number: '   ',
        teaching_grades: 'Grade 4-6',
        subject_area: 'Computing'
      })
    });
    assert.equal(blankTsc1Res.status, 201);
    const blankTsc1 = (await blankTsc1Res.json()).data;
    createdTeacherIds.push(blankTsc1.id);
    assert.equal(blankTsc1.tsc_number, null);
    assert.equal(blankTsc1.school_category_id, catPrimary.id);

    const blankTsc2Res = await fetch(`${baseUrl}/api/v1/teachers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        school_id: schoolA1.id,
        full_name: `Brian NoTsc ${suffix}`,
        tsc_number: ''
      })
    });
    assert.equal(blankTsc2Res.status, 201);
    const blankTsc2 = (await blankTsc2Res.json()).data;
    createdTeacherIds.push(blankTsc2.id);
    assert.equal(blankTsc2.tsc_number, null);

    // 2. Teacher with TSC number, email, phone — global hard block on duplicate normalized TSC
    const tscCode = `TSC-${String(suffix).slice(-6)}`;
    const teacherEmail = `grace.${suffix}@schools.example.org`;
    const teacherPhone = `+254711${String(suffix).slice(-6)}`;

    const codedRes = await fetch(`${baseUrl}/api/v1/teachers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        school_id: schoolA1.id,
        full_name: `Grace O'Connor ${suffix}`,
        tsc_number: ` ${tscCode.toLowerCase()} `,
        phone: teacherPhone,
        email: teacherEmail
      })
    });
    assert.equal(codedRes.status, 201);
    const codedTeacher = (await codedRes.json()).data;
    createdTeacherIds.push(codedTeacher.id);
    assert.equal(codedTeacher.tsc_number, tscCode);

    const dupTscRes = await fetch(`${baseUrl}/api/v1/teachers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        school_id: schoolB1.id,
        full_name: `Completely Different Teacher ${suffix}`,
        tsc_number: tscCode,
        confirm_duplicate: true
      })
    });
    assert.equal(dupTscRes.status, 409);
    assert.equal((await dupTscRes.json()).error.code, 'DUPLICATE_TSC_NUMBER');

    // 3. Fallback duplicate screening (FR-011): email, phone, and same-school normalized name
    const dupPhoneRes = await fetch(`${baseUrl}/api/v1/teachers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        school_id: schoolA1.id,
        full_name: `Another Person ${suffix}`,
        phone: teacherPhone
      })
    });
    assert.equal(dupPhoneRes.status, 409);
    assert.equal((await dupPhoneRes.json()).error.code, 'POTENTIAL_DUPLICATE_TEACHER');

    const dupEmailRes = await fetch(`${baseUrl}/api/v1/teachers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        school_id: schoolA1.id,
        full_name: `Email Clone ${suffix}`,
        email: teacherEmail.toUpperCase()
      })
    });
    assert.equal(dupEmailRes.status, 409);
    assert.equal((await dupEmailRes.json()).error.code, 'POTENTIAL_DUPLICATE_TEACHER');

    const sameNameBlockedRes = await fetch(`${baseUrl}/api/v1/teachers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        school_id: schoolA1.id,
        full_name: `grace oconnor ${suffix}`
      })
    });
    assert.equal(sameNameBlockedRes.status, 409);
    assert.equal((await sameNameBlockedRes.json()).error.code, 'POTENTIAL_DUPLICATE_TEACHER');

    // Explicit confirm_duplicate allows distinct non-TSC fallback match
    const confirmedDupRes = await fetch(`${baseUrl}/api/v1/teachers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        school_id: schoolA1.id,
        full_name: `grace oconnor ${suffix}`,
        confirm_duplicate: true
      })
    });
    assert.equal(confirmedDupRes.status, 201);
    createdTeacherIds.push((await confirmedDupRes.json()).data.id);

    // Screening endpoint flags matches cleanly
    const screenRes = await fetch(`${baseUrl}/api/v1/teachers/screen-duplicates`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        school_id: schoolA1.id,
        full_name: `Grace O'Connor ${suffix}`,
        tsc_number: tscCode
      })
    });
    assert.equal(screenRes.status, 200);
    const screenData = (await screenRes.json()).data;
    assert.equal(screenData.has_tsc_conflict, true);
    assert.ok(screenData.matches.some((m) => m.id === codedTeacher.id));

    // 4. County scoping (AC-17) & RBAC enforcement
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

    const mtEmail = `mt-teachers-${suffix}@example.test`;
    const viewerEmail = `viewer-teachers-${suffix}@example.test`;
    await createUser('County A Trainer', mtEmail, mtRole.id, countyA.id);
    await createUser('County A Viewer', viewerEmail, viewerRole.id, countyA.id);

    // Create a County B teacher as SA
    const countyBTeacherRes = await fetch(`${baseUrl}/api/v1/teachers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        school_id: schoolB1.id,
        full_name: `County B Isolated Teacher ${suffix}`
      })
    });
    assert.equal(countyBTeacherRes.status, 201);
    const countyBTeacher = (await countyBTeacherRes.json()).data;
    createdTeacherIds.push(countyBTeacher.id);

    const mt = await loginAs(baseUrl, mtEmail, 'Password123!');

    // Master Trainer only sees County A teachers
    const mtListRes = await fetch(`${baseUrl}/api/v1/teachers?search=${suffix}`, {
      headers: { Cookie: mt.cookie }
    });
    assert.equal(mtListRes.status, 200);
    const mtTeachers = (await mtListRes.json()).data;
    assert.ok(mtTeachers.length >= 3);
    assert.ok(mtTeachers.every((t) => t.county_id === countyA.id));

    // Master Trainer blocked from reading, creating, or transferring to County B
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/teachers/${countyBTeacher.id}`, { headers: { Cookie: mt.cookie } })).status,
      403
    );

    const mtCreateBRes = await fetch(`${baseUrl}/api/v1/teachers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: mt.cookie,
        'x-csrf-token': mt.csrfToken
      },
      body: JSON.stringify({
        school_id: schoolB1.id,
        full_name: `Unauthorized County B Teacher ${suffix}`
      })
    });
    assert.equal(mtCreateBRes.status, 403);
    assert.equal((await mtCreateBRes.json()).error.code, 'SCOPE_FORBIDDEN');

    const mtTransferCrossCountyRes = await fetch(`${baseUrl}/api/v1/teachers/${blankTsc1.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: mt.cookie,
        'x-csrf-token': mt.csrfToken
      },
      body: JSON.stringify({ school_id: schoolB1.id })
    });
    assert.equal(mtTransferCrossCountyRes.status, 403);

    // Master Trainer transfers teacher within County A (updates school_category_id automatically + audits teacher.transferred)
    const mtTransferSameCountyRes = await fetch(`${baseUrl}/api/v1/teachers/${blankTsc1.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: mt.cookie,
        'x-csrf-token': mt.csrfToken
      },
      body: JSON.stringify({ school_id: schoolA2.id })
    });
    assert.equal(mtTransferSameCountyRes.status, 200);
    const transferred = (await mtTransferSameCountyRes.json()).data;
    assert.equal(transferred.school_id, schoolA2.id);
    assert.equal(transferred.school_category_id, catSecondary.id);

    // Soft deactivation
    const deactivateRes = await fetch(`${baseUrl}/api/v1/teachers/${blankTsc2.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: mt.cookie,
        'x-csrf-token': mt.csrfToken
      },
      body: JSON.stringify({ is_active: false })
    });
    assert.equal(deactivateRes.status, 200);
    assert.equal((await deactivateRes.json()).data.is_active, 0);

    // Read-Only Viewer can view County A teachers but cannot write
    const viewer = await loginAs(baseUrl, viewerEmail, 'Password123!');
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/teachers`, { headers: { Cookie: viewer.cookie } })).status,
      200
    );
    const viewerWriteRes = await fetch(`${baseUrl}/api/v1/teachers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: viewer.cookie,
        'x-csrf-token': viewer.csrfToken
      },
      body: JSON.stringify({
        school_id: schoolA1.id,
        full_name: `Denied Viewer Teacher ${suffix}`
      })
    });
    assert.equal(viewerWriteRes.status, 403);

    // 5. /teachers UI page renders cleanly with zero inline scripts (CSP)
    const pageRes = await fetch(`${baseUrl}/teachers`, {
      headers: { Cookie: admin.cookie }
    });
    assert.equal(pageRes.status, 200);
    const html = await pageRes.text();
    assert.match(html, /Central Teacher Register/);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i);

    // 6. Audit logs record teacher.transferred and teacher.deactivated
    const transferAudit = (
      await (
        await fetch(`${baseUrl}/api/v1/audit-logs?action=teacher.transferred`, {
          headers: { Cookie: admin.cookie }
        })
      ).json()
    ).data;
    assert.ok(transferAudit.some((log) => String(log.entity_id) === String(blankTsc1.id)));
  } finally {
    await new Promise((resolve) => server.close(resolve));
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
