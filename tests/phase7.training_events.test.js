const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { getPool, query, closePool } = require('../src/config/db');
const { runMigrations } = require('../database/migrate');
const { seed: seedRolesPermissions } = require('../database/seeds/001_roles_permissions');
const { seed: seedGovernance } = require('../database/seeds/002_governance_defaults');
const { computeDateRangeDays } = require('../src/modules/training/training.service');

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

test('computeDateRangeDays generates inclusive consecutive dates and enforces bounds', () => {
  const days = computeDateRangeDays('2026-05-01', '2026-05-03');
  assert.equal(days.length, 3);
  assert.deepEqual(days, [
    { dayNumber: 1, sessionDate: '2026-05-01' },
    { dayNumber: 2, sessionDate: '2026-05-02' },
    { dayNumber: 3, sessionDate: '2026-05-03' }
  ]);
  assert.throws(() => computeDateRangeDays('2026-05-05', '2026-05-01'), /earlier/);
  assert.throws(() => computeDateRangeDays('2026-05-01', '2026-06-15'), /exceed 30 days/);
});

test('Phase 7 Training Events, Auto Days, Invitations, Historical Snapshots & Scoping', async () => {
  await runMigrations();
  const pool = getPool();
  await seedRolesPermissions(pool);
  await seedGovernance(pool);

  const app = createApp({ enableSessionCleanup: false });
  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const suffix = Date.now();
  const createdEventIds = [];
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
      const s = (await res.json()).data;
      createdSchoolIds.push(s.id);
      return s;
    }

    async function createTeacher(schoolId, fullName) {
      const res = await fetch(`${baseUrl}/api/v1/teachers`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: admin.cookie,
          'x-csrf-token': admin.csrfToken
        },
        body: JSON.stringify({ school_id: schoolId, full_name: fullName })
      });
      assert.equal(res.status, 201);
      const t = (await res.json()).data;
      createdTeacherIds.push(t.id);
      return t;
    }

    const schoolA1 = await createSchool(countyA.id, catPrimary.id, `Trn Primary A1 ${suffix}`);
    const schoolA2 = await createSchool(countyA.id, catSecondary.id, `Trn JSS A2 ${suffix}`);
    const schoolB1 = await createSchool(countyB.id, catPrimary.id, `Trn Primary B1 ${suffix}`);

    const teacherA1 = await createTeacher(schoolA1.id, `Trn Teacher A1 ${suffix}`);
    const teacherA2 = await createTeacher(schoolA1.id, `Trn Teacher A2 ${suffix}`);
    const teacherASec = await createTeacher(schoolA2.id, `Trn Teacher Sec ${suffix}`);
    const teacherB1 = await createTeacher(schoolB1.id, `Trn Teacher B1 ${suffix}`);

    // 1. Create a 3-day Initial Training Event (Primary category in County A)
    const createInitRes = await fetch(`${baseUrl}/api/v1/training-events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        event_type: 'initial',
        county_id: countyA.id,
        school_category_id: catPrimary.id,
        title: `Cohort Initial ${suffix}`,
        venue: 'Riara University Hall',
        start_date: '2026-07-01',
        end_date: '2026-07-03',
        qualifying_days_required: 2
      })
    });
    assert.equal(createInitRes.status, 201);
    const initialEvent = (await createInitRes.json()).data;
    createdEventIds.push(initialEvent.id);
    assert.equal(initialEvent.duration_days, 3);
    assert.equal(initialEvent.days.length, 3);

    // 2. Reschedule dates while planned -> training_days automatically synced to 2 days
    const rescheduleRes = await fetch(`${baseUrl}/api/v1/training-events/${initialEvent.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({ start_date: '2026-07-10', end_date: '2026-07-11', qualifying_days_required: 1 })
    });
    assert.equal(rescheduleRes.status, 200);
    const afterReschedule = (
      await (await fetch(`${baseUrl}/api/v1/training-events/${initialEvent.id}`, { headers: { Cookie: admin.cookie } })).json()
    ).data;
    assert.equal(afterReschedule.days.length, 2);
    assert.equal(afterReschedule.days[0].session_date, '2026-07-10');
    assert.equal(afterReschedule.days[1].session_date, '2026-07-11');

    // Transition to active -> date changes now locked (409 EVENT_DATES_LOCKED)
    const activateRes = await fetch(`${baseUrl}/api/v1/training-events/${initialEvent.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({ status: 'active' })
    });
    assert.equal(activateRes.status, 200);

    const lockedDatesRes = await fetch(`${baseUrl}/api/v1/training-events/${initialEvent.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({ start_date: '2026-07-12', end_date: '2026-07-13' })
    });
    assert.equal(lockedDatesRes.status, 409);
    assert.equal((await lockedDatesRes.json()).error.code, 'EVENT_DATES_LOCKED');

    // 3. Review event parent linkage validation
    const badReviewRes = await fetch(`${baseUrl}/api/v1/training-events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        event_type: 'review',
        parent_initial_event_id: initialEvent.id,
        county_id: countyB.id,
        title: `Cross County Review ${suffix}`,
        venue: 'Wrong County Hall',
        start_date: '2026-08-01',
        end_date: '2026-08-01'
      })
    });
    assert.equal(badReviewRes.status, 422);

    const goodReviewRes = await fetch(`${baseUrl}/api/v1/training-events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        event_type: 'review',
        parent_initial_event_id: initialEvent.id,
        county_id: countyA.id,
        title: `Cohort Review ${suffix}`,
        venue: 'Riara Review Center',
        start_date: '2026-08-10',
        end_date: '2026-08-10'
      })
    });
    assert.equal(goodReviewRes.status, 201);
    const reviewEvent = (await goodReviewRes.json()).data;
    createdEventIds.push(reviewEvent.id);

    // 4. Invitations validation (wrong county, wrong category, bulk + duplicate guard)
    const wrongCountyInv = await fetch(`${baseUrl}/api/v1/training-events/${initialEvent.id}/invitations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({ teacher_id: teacherB1.id })
    });
    assert.equal(wrongCountyInv.status, 422);
    assert.equal((await wrongCountyInv.json()).error.code, 'TEACHER_COUNTY_MISMATCH');

    const wrongCatInv = await fetch(`${baseUrl}/api/v1/training-events/${initialEvent.id}/invitations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({ teacher_id: teacherASec.id })
    });
    assert.equal(wrongCatInv.status, 422);
    assert.equal((await wrongCatInv.json()).error.code, 'TEACHER_CATEGORY_MISMATCH');

    const bulkInvRes = await fetch(`${baseUrl}/api/v1/training-events/${initialEvent.id}/invitations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({ teacher_ids: [teacherA1.id, teacherA2.id] })
    });
    assert.equal(bulkInvRes.status, 201);
    const bulkInv = (await bulkInvRes.json()).data;
    assert.equal(bulkInv.invited_count, 2);
    const invA1 = bulkInv.invitations.find((i) => i.teacher_id === teacherA1.id);

    // Duplicate single invite returns 409 ALREADY_INVITED
    const dupSingleInv = await fetch(`${baseUrl}/api/v1/training-events/${initialEvent.id}/invitations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({ teacher_id: teacherA1.id })
    });
    assert.equal(dupSingleInv.status, 409);
    assert.equal((await dupSingleInv.json()).error.code, 'ALREADY_INVITED');

    // 5. Historical Snapshot Integrity (Phase 0 Sec. 1 #15):
    // Transfer teacherA1 from Primary School A1 -> Secondary School A2; invitation snapshot MUST remain School A1 / Primary!
    const transferRes = await fetch(`${baseUrl}/api/v1/teachers/${teacherA1.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({ school_id: schoolA2.id })
    });
    assert.equal(transferRes.status, 200);

    const eventDetail = (
      await (await fetch(`${baseUrl}/api/v1/training-events/${initialEvent.id}`, { headers: { Cookie: admin.cookie } })).json()
    ).data;
    const snapRow = eventDetail.invitations.find((inv) => inv.teacher_id === teacherA1.id);
    assert.equal(snapRow.school_id_snapshot, schoolA1.id);
    assert.equal(snapRow.school_category_id_snapshot, catPrimary.id);
    assert.equal(snapRow.current_school_id, schoolA2.id);

    // Confirm invitation status
    const confirmInvRes = await fetch(
      `${baseUrl}/api/v1/training-events/${initialEvent.id}/invitations/${invA1.id}`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: admin.cookie,
          'x-csrf-token': admin.csrfToken
        },
        body: JSON.stringify({ invitation_status: 'confirmed' })
      }
    );
    assert.equal(confirmInvRes.status, 200);
    assert.equal((await confirmInvRes.json()).data.invitation_status, 'confirmed');

    // 6. County Scoping (AC-17) & RBAC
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

    const mtBEmail = `mt-trn-b-${suffix}@example.test`;
    const viewerAEmail = `viewer-trn-a-${suffix}@example.test`;
    await createUser('County B Trainer', mtBEmail, mtRole.id, countyB.id);
    await createUser('County A Viewer', viewerAEmail, viewerRole.id, countyA.id);

    const mtB = await loginAs(baseUrl, mtBEmail, 'Password123!');
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/training-events/${initialEvent.id}`, { headers: { Cookie: mtB.cookie } })).status,
      403
    );

    const viewerA = await loginAs(baseUrl, viewerAEmail, 'Password123!');
    assert.equal(
      (await fetch(`${baseUrl}/api/v1/training-events/${initialEvent.id}`, { headers: { Cookie: viewerA.cookie } })).status,
      200
    );
    const viewerCreateRes = await fetch(`${baseUrl}/api/v1/training-events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: viewerA.cookie,
        'x-csrf-token': viewerA.csrfToken
      },
      body: JSON.stringify({
        event_type: 'initial',
        county_id: countyA.id,
        title: `Denied Viewer Event ${suffix}`,
        venue: 'Denied',
        start_date: '2026-09-01'
      })
    });
    assert.equal(viewerCreateRes.status, 403);

    // 7. UI pages render cleanly with CSP compliance
    for (const p of ['/training-events', `/training-events/${initialEvent.id}`]) {
      const pageRes = await fetch(`${baseUrl}${p}`, { headers: { Cookie: admin.cookie } });
      assert.equal(pageRes.status, 200, `Expected 200 on ${p}`);
      const html = await pageRes.text();
      assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    // Delete review events before parent initial events (FK parent_initial_event_id RESTRICT)
    for (const evId of [...createdEventIds].reverse()) {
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
    await closePool();
  }
});
