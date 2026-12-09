const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { getPool, query, closePool } = require('../src/config/db');
const { runMigrations } = require('../database/migrate');
const { seed: seedRolesPermissions } = require('../database/seeds/001_roles_permissions');
const { seed: seedGovernance } = require('../database/seeds/002_governance_defaults');
const {
  normalizeOptionalCode,
  normalizeName,
  computeNameSimilarity
} = require('../src/utils/normalize');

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

test('school normalization helpers coerce blank codes to null and score similar names', () => {
  assert.equal(normalizeOptionalCode('   '), null);
  assert.equal(normalizeOptionalCode(''), null);
  assert.equal(normalizeOptionalCode(' sch-101 '), 'SCH-101');
  assert.equal(normalizeName("St. Mary's Primary  School"), 'st marys primary school');
  assert.equal(normalizeName('st marys primary school'), 'st marys primary school');
  assert.ok(computeNameSimilarity('kasarani primary', 'kasarani primary school') >= 0.72);
  assert.ok(computeNameSimilarity('kilimani primary', 'mombasa girls high') < 0.5);
});

test('Phase 4 Central School Register: NULL code coercion, duplicate screening, RBAC & county scoping', async () => {
  await runMigrations();
  const pool = getPool();
  await seedRolesPermissions(pool);
  await seedGovernance(pool);

  const app = createApp({ enableSessionCleanup: false });
  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const suffix = Date.now();
  const createdSchoolIds = [];
  const createdUserIds = [];

  try {
    const adminEmail = (process.env.SEED_ADMIN_EMAIL || 'admin@grantme.local').trim().toLowerCase();
    const adminPassword = process.env.SEED_ADMIN_PASSWORD || 'ChangeMe123!';
    const admin = await loginAs(baseUrl, adminEmail, adminPassword);

    const countiesRes = await fetch(`${baseUrl}/api/v1/counties`, {
      headers: { Cookie: admin.cookie }
    });
    const counties = (await countiesRes.json()).data;
    assert.ok(counties.length >= 2);
    const countyA = counties[0];
    const countyB = counties[1];

    const catsRes = await fetch(`${baseUrl}/api/v1/settings/school-categories`, {
      headers: { Cookie: admin.cookie }
    });
    const categories = (await catsRes.json()).data;
    assert.ok(categories.length >= 1);
    const primaryCat = categories[0];

    // 1. Multiple schools with blank/whitespace institution_code must NOT collide on UNIQUE index
    const blankSchool1Res = await fetch(`${baseUrl}/api/v1/schools`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        county_id: countyA.id,
        school_category_id: primaryCat.id,
        name: `Alpha Blank Code ${suffix} Primary`,
        institution_code: '   ',
        sub_county: 'Central'
      })
    });
    assert.equal(blankSchool1Res.status, 201);
    const blankSchool1 = (await blankSchool1Res.json()).data;
    createdSchoolIds.push(blankSchool1.id);
    assert.equal(blankSchool1.institution_code, null);

    const blankSchool2Res = await fetch(`${baseUrl}/api/v1/schools`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        county_id: countyA.id,
        school_category_id: primaryCat.id,
        name: `Beta Blank Code ${suffix} Primary`,
        institution_code: '',
        sub_county: 'West'
      })
    });
    assert.equal(blankSchool2Res.status, 201);
    const blankSchool2 = (await blankSchool2Res.json()).data;
    createdSchoolIds.push(blankSchool2.id);
    assert.equal(blankSchool2.institution_code, null);

    // 2. Register school with institution_code and verify hard-block on exact code duplicate across counties
    const code = `SCH-${String(suffix).slice(-6)}`;
    const codedSchoolRes = await fetch(`${baseUrl}/api/v1/schools`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        county_id: countyA.id,
        school_category_id: primaryCat.id,
        name: `St. Mary's Beacon ${suffix} School`,
        institution_code: ` ${code.toLowerCase()} `,
        sub_county: 'North',
        contact_name: 'Jane Headteacher',
        contact_phone: '+254700111222',
        contact_email: 'head@beacon.example.org'
      })
    });
    assert.equal(codedSchoolRes.status, 201);
    const codedSchool = (await codedSchoolRes.json()).data;
    createdSchoolIds.push(codedSchool.id);
    assert.equal(codedSchool.institution_code, code);

    const dupCodeRes = await fetch(`${baseUrl}/api/v1/schools`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        county_id: countyB.id,
        school_category_id: primaryCat.id,
        name: `Completely Different ${suffix} Academy`,
        institution_code: code,
        confirm_duplicate: true
      })
    });
    assert.equal(dupCodeRes.status, 409);
    assert.equal((await dupCodeRes.json()).error.code, 'DUPLICATE_INSTITUTION_CODE');

    // 3. Duplicate screening detects exact normalized name AND fuzzy similar name in same county
    const screenRes = await fetch(`${baseUrl}/api/v1/schools/screen-duplicates`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        county_id: countyA.id,
        name: `st marys beacon ${suffix}`
      })
    });
    assert.equal(screenRes.status, 200);
    const screenData = (await screenRes.json()).data;
    assert.equal(screenData.has_potential_duplicates, true);
    assert.ok(screenData.matches.some((m) => m.id === codedSchool.id));

    // Exact normalized name in same county blocks unless confirm_duplicate=true
    const sameNameBlockedRes = await fetch(`${baseUrl}/api/v1/schools`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        county_id: countyA.id,
        school_category_id: primaryCat.id,
        name: `st marys beacon ${suffix} school`
      })
    });
    assert.equal(sameNameBlockedRes.status, 409);
    const blockedBody = await sameNameBlockedRes.json();
    assert.equal(blockedBody.error.code, 'POTENTIAL_DUPLICATE_SCHOOL');
    assert.ok(Array.isArray(blockedBody.error.details) && blockedBody.error.details.length >= 1);

    const sameNameConfirmedRes = await fetch(`${baseUrl}/api/v1/schools`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        county_id: countyA.id,
        school_category_id: primaryCat.id,
        name: `st marys beacon ${suffix} school`,
        sub_county: 'South Wing',
        confirm_duplicate: true
      })
    });
    assert.equal(sameNameConfirmedRes.status, 201);
    createdSchoolIds.push((await sameNameConfirmedRes.json()).data.id);

    // 4. Create county-scoped Master Trainer (County A) & Read-Only Viewer (County A)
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
      const user = (await res.json()).data;
      createdUserIds.push(user.id);
      return user;
    }

    const mtEmail = `mt-schools-${suffix}@example.test`;
    const viewerEmail = `viewer-schools-${suffix}@example.test`;
    await createUser('County A Trainer', mtEmail, mtRole.id, countyA.id);
    await createUser('County A Viewer', viewerEmail, viewerRole.id, countyA.id);

    // Create a County B school as SA so we can verify County A users cannot see or touch it
    const countyBSchoolRes = await fetch(`${baseUrl}/api/v1/schools`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        county_id: countyB.id,
        school_category_id: primaryCat.id,
        name: `County B Isolated ${suffix} School`
      })
    });
    assert.equal(countyBSchoolRes.status, 201);
    const countyBSchool = (await countyBSchoolRes.json()).data;
    createdSchoolIds.push(countyBSchool.id);

    const mt = await loginAs(baseUrl, mtEmail, 'Password123!');

    // Master Trainer sees only County A schools
    const mtListRes = await fetch(`${baseUrl}/api/v1/schools?search=${suffix}`, {
      headers: { Cookie: mt.cookie }
    });
    assert.equal(mtListRes.status, 200);
    const mtSchools = (await mtListRes.json()).data;
    assert.ok(mtSchools.length >= 3);
    assert.ok(mtSchools.every((s) => s.county_id === countyA.id));

    // Master Trainer blocked from reading, creating, or updating in County B
    const mtReadBRes = await fetch(`${baseUrl}/api/v1/schools/${countyBSchool.id}`, {
      headers: { Cookie: mt.cookie }
    });
    assert.equal(mtReadBRes.status, 403);

    const mtCreateBRes = await fetch(`${baseUrl}/api/v1/schools`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: mt.cookie,
        'x-csrf-token': mt.csrfToken
      },
      body: JSON.stringify({
        county_id: countyB.id,
        school_category_id: primaryCat.id,
        name: `Unauthorized County B ${suffix}`
      })
    });
    assert.equal(mtCreateBRes.status, 403);
    assert.equal((await mtCreateBRes.json()).error.code, 'SCOPE_FORBIDDEN');

    // Master Trainer can update and soft-deactivate a County A school
    const mtPatchRes = await fetch(`${baseUrl}/api/v1/schools/${blankSchool2.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: mt.cookie,
        'x-csrf-token': mt.csrfToken
      },
      body: JSON.stringify({ sub_county: 'East Updated', is_active: false })
    });
    assert.equal(mtPatchRes.status, 200);
    const patched = (await mtPatchRes.json()).data;
    assert.equal(patched.sub_county, 'East Updated');
    assert.equal(patched.is_active, 0);

    // Read-Only Viewer can view County A schools but cannot write
    const viewer = await loginAs(baseUrl, viewerEmail, 'Password123!');
    const viewerListRes = await fetch(`${baseUrl}/api/v1/schools`, {
      headers: { Cookie: viewer.cookie }
    });
    assert.equal(viewerListRes.status, 200);

    const viewerWriteRes = await fetch(`${baseUrl}/api/v1/schools`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: viewer.cookie,
        'x-csrf-token': viewer.csrfToken
      },
      body: JSON.stringify({
        county_id: countyA.id,
        school_category_id: primaryCat.id,
        name: `Denied Viewer School ${suffix}`
      })
    });
    assert.equal(viewerWriteRes.status, 403);

    // 5. /schools UI page renders cleanly with CSP compliance
    const pageRes = await fetch(`${baseUrl}/schools`, {
      headers: { Cookie: admin.cookie }
    });
    assert.equal(pageRes.status, 200);
    const html = await pageRes.text();
    assert.match(html, /Central School Register/);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i);

    // 6. Audit trail contains school.deactivated entry
    const auditRes = await fetch(`${baseUrl}/api/v1/audit-logs?action=school.deactivated`, {
      headers: { Cookie: admin.cookie }
    });
    assert.equal(auditRes.status, 200);
    const auditLogs = (await auditRes.json()).data;
    assert.ok(auditLogs.some((log) => String(log.entity_id) === String(blankSchool2.id)));
  } finally {
    await new Promise((resolve) => server.close(resolve));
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
