const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { getPool, query, closePool } = require('../src/config/db');
const { runMigrations } = require('../database/migrate');
const { seed: seedRolesPermissions } = require('../database/seeds/001_roles_permissions');
const { seed: seedGovernance } = require('../database/seeds/002_governance_defaults');
const { computeDateRangeDays } = require('../src/modules/training/training.service');
const { buildXlsxBuffer, parseXlsxBuffer } = require('../src/utils/spreadsheet');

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
    assert.equal(initialEvent.rooms.length, 3);
    assert.deepEqual(
      initialEvent.rooms.map((r) => ({ name: r.room_name, cap: r.capacity })),
      [
        { name: 'Room 1', cap: 50 },
        { name: 'Room 2', cap: 50 },
        { name: 'Room 3', cap: 46 }
      ]
    );

    // 1b. Past vs Future timeframe filtering & custom rooms validation
    const pastEvRes = await fetch(`${baseUrl}/api/v1/training-events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        event_type: 'initial',
        county_id: countyA.id,
        title: `Past Cohort ${suffix}`,
        venue: 'Legacy Center',
        start_date: '2020-01-10',
        end_date: '2020-01-11'
      })
    });
    assert.equal(pastEvRes.status, 201);
    const pastEv = (await pastEvRes.json()).data;
    createdEventIds.push(pastEv.id);

    const futureEvRes = await fetch(`${baseUrl}/api/v1/training-events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        event_type: 'initial',
        county_id: countyA.id,
        title: `Future Cohort ${suffix}`,
        venue: 'Future Hall',
        start_date: '2099-05-01',
        end_date: '2099-05-02',
        rooms: [
          { room_name: 'Hall A', capacity: 60 },
          { room_name: 'Hall B', capacity: 40 }
        ]
      })
    });
    assert.equal(futureEvRes.status, 201);
    const futureEv = (await futureEvRes.json()).data;
    createdEventIds.push(futureEv.id);
    assert.equal(futureEv.rooms.length, 2);

    const dupCustomRoomRes = await fetch(`${baseUrl}/api/v1/training-events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        event_type: 'initial',
        county_id: countyA.id,
        title: `Dup Room Event ${suffix}`,
        venue: 'Dup Venue',
        start_date: '2099-06-01',
        end_date: '2099-06-01',
        rooms: [
          { room_name: 'Room A', capacity: 30 },
          { room_name: 'room a', capacity: 20 }
        ]
      })
    });
    assert.equal(dupCustomRoomRes.status, 409);

    const futureList = (
      await (await fetch(`${baseUrl}/api/v1/training-events?timeframe=future&search=${suffix}`, { headers: { Cookie: admin.cookie } })).json()
    ).data;
    assert.ok(futureList.some((e) => e.id === futureEv.id));
    assert.ok(!futureList.some((e) => e.id === pastEv.id));

    const pastList = (
      await (await fetch(`${baseUrl}/api/v1/training-events?timeframe=past&search=${suffix}`, { headers: { Cookie: admin.cookie } })).json()
    ).data;
    assert.ok(pastList.some((e) => e.id === pastEv.id));
    assert.ok(!pastList.some((e) => e.id === futureEv.id));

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
    const logRole = roles.find((r) => r.code === 'logistics_admin');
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
    const logAEmail = `log-trn-a-${suffix}@example.test`;
    const viewerAEmail = `viewer-trn-a-${suffix}@example.test`;
    await createUser('County B Trainer', mtBEmail, mtRole.id, countyB.id);
    await createUser('County A Logistics', logAEmail, logRole.id, countyA.id);
    await createUser('County A Viewer', viewerAEmail, viewerRole.id, countyA.id);

    const logA = await loginAs(baseUrl, logAEmail, 'Password123!');

    // 6b. Full Event Editing & Excel/CSV Invited Teacher Import by Admin/Logistics
    const editableRes = await fetch(`${baseUrl}/api/v1/training-events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        event_type: 'initial',
        county_id: countyB.id,
        school_category_id: catPrimary.id,
        title: `Draft Event ${suffix}`,
        venue: 'Old Hall',
        start_date: '2026-10-05',
        end_date: '2026-10-06',
        qualifying_days_required: 1
      })
    });
    assert.equal(editableRes.status, 201);
    const editableEvent = (await editableRes.json()).data;
    createdEventIds.push(editableEvent.id);

    // Edit county, category, venue, dates, qualifying days, and notes while planned
    const fullEditRes = await fetch(`${baseUrl}/api/v1/training-events/${editableEvent.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({
        county_id: countyA.id,
        school_category_id: null,
        title: `Edited County Event ${suffix}`,
        venue: 'Updated Conference Hall',
        start_date: '2026-10-10',
        end_date: '2026-10-12',
        qualifying_days_required: 2,
        notes: 'Updated venue logistics'
      })
    });
    assert.equal(fullEditRes.status, 200);
    const editedEvent = (await fullEditRes.json()).data;
    assert.equal(editedEvent.county_id, countyA.id);
    assert.equal(editedEvent.school_category_id, null);
    assert.equal(editedEvent.duration_days, 3);
    assert.equal(editedEvent.qualifying_days_required, 2);
    assert.equal(editedEvent.venue, 'Updated Conference Hall');

    // Download invitation Excel template as Logistics Admin and verify exact header order (County before School Sub County)
    const tplRes = await fetch(
      `${baseUrl}/api/v1/training-events/${editableEvent.id}/invitations/import-template?format=xlsx`,
      { headers: { Cookie: logA.cookie } }
    );
    assert.equal(tplRes.status, 200);
    const tplBuf = Buffer.from(await tplRes.arrayBuffer());
    assert.equal(tplBuf[0], 0x50);
    assert.equal(tplBuf[1], 0x4b);
    const parsedTpl = parseXlsxBuffer(tplBuf);
    assert.deepEqual(parsedTpl.headers, [
      's_no',
      'name',
      'tsc_no',
      'telephone_no',
      'email_address',
      'school_name',
      'county',
      'school_sub_county',
      'school_code',
      'school_phase_primary_junior',
      'special_school_yes_no',
      'subjects_subjects_taught_by_the_teacher',
      'type_of_special_school_e_g_visually_impaired'
    ]);
    assert.equal(parsedTpl.headers.indexOf('county') + 1, parsedTpl.headers.indexOf('school_sub_county'));

    // Import invited teachers (.xlsx) using the exact 13-column layout as Logistics Admin:
    // - Row 1: existing teacher (teacherA2)
    // - Row 2: brand-new teacher + brand-new regular school in event county (like screenshot row)
    // - Row 3: brand-new teacher + brand-new special school in event county
    // - Row 4: wrong county -> captured as row error without rolling back valid rows
    const excelTsc1 = `342${suffix}`.slice(0, 12);
    const excelTsc2 = `646${suffix}`.slice(0, 12);
    const newSchoolCode1 = `14701${suffix}`.slice(0, 16);
    const newSchoolCode2 = `14702${suffix}`.slice(0, 16);
    const xlsxHeaders = [
      'S/No',
      'Name',
      'Tsc No',
      'Telephone No.',
      'Email Address',
      'School Name',
      'County',
      'School Sub County',
      'School Code',
      'School Phase (Primary/Junior)',
      'Special School (Yes/No)',
      'Subjects (Subjects taught by the teacher)',
      'Type of special School (e.g. Visually Impaired)'
    ];
    const xlsxImportBuf = buildXlsxBuffer(
      xlsxHeaders,
      [
        {
          'S/No': '1',
          Name: teacherA2.full_name,
          'Tsc No': teacherA2.tsc_number || '',
          'Telephone No.': '',
          'Email Address': '',
          'School Name': schoolA1.name,
          County: countyA.name,
          'School Sub County': 'Central',
          'School Code': schoolA1.institution_code || '',
          'School Phase (Primary/Junior)': 'Primary',
          'Special School (Yes/No)': 'NO',
          'Subjects (Subjects taught by the teacher)': 'Computer Studies',
          'Type of special School (e.g. Visually Impaired)': 'N/A'
        },
        {
          'S/No': '2',
          Name: `Bernard Mwangangi ${suffix}`,
          'Tsc No': excelTsc1,
          'Telephone No.': '726757449',
          'Email Address': `bmwangangi-${suffix}@example.org`,
          'School Name': `Ivumbuni Primary ${suffix}`,
          County: countyA.name,
          'School Sub County': 'Machakos',
          'School Code': newSchoolCode1,
          'School Phase (Primary/Junior)': 'Primary',
          'Special School (Yes/No)': 'NO',
          'Subjects (Subjects taught by the teacher)': 'Integrated Science',
          'Type of special School (e.g. Visually Impaired)': 'N/A'
        },
        {
          'S/No': '3',
          Name: `Kezia Mwende ${suffix}`,
          'Tsc No': excelTsc2,
          'Telephone No.': '721523558',
          'Email Address': `keziakyule-${suffix}@example.org`,
          'School Name': `Special Inclusive JSS ${suffix}`,
          County: countyA.name,
          'School Sub County': 'Kathiani',
          'School Code': newSchoolCode2,
          'School Phase (Primary/Junior)': 'Junior',
          'Special School (Yes/No)': 'Yes',
          'Subjects (Subjects taught by the teacher)': 'Mathematics',
          'Type of special School (e.g. Visually Impaired)': 'Visually Impaired'
        },
        {
          'S/No': '4',
          Name: `Wrong County Teacher ${suffix}`,
          'Tsc No': '',
          'Telephone No.': '700111222',
          'Email Address': '',
          'School Name': `County B School ${suffix}`,
          County: countyB.name,
          'School Sub County': 'Other',
          'School Code': '',
          'School Phase (Primary/Junior)': 'Primary',
          'Special School (Yes/No)': 'NO',
          'Subjects (Subjects taught by the teacher)': 'Science',
          'Type of special School (e.g. Visually Impaired)': 'N/A'
        }
      ],
      'InvitedTeachers'
    );

    const importForm = new FormData();
    importForm.append(
      'file',
      new Blob([xlsxImportBuf], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      }),
      'invited_teachers.xlsx'
    );
    importForm.append('mode', 'commit');

    const importRes = await fetch(`${baseUrl}/api/v1/training-events/${editableEvent.id}/invitations/import`, {
      method: 'POST',
      headers: {
        Cookie: logA.cookie,
        'x-csrf-token': logA.csrfToken
      },
      body: importForm
    });
    assert.equal(importRes.status, 201);
    const importSummary = (await importRes.json()).data;
    assert.equal(importSummary.invited, 3);
    assert.equal(importSummary.created_teachers, 2);
    assert.equal(importSummary.created_schools, 2);
    assert.equal(importSummary.error_count, 1);

    const createdTeachersRows = await query(
      'SELECT id, subject_area, school_id FROM teachers WHERE tsc_number IN (?, ?)',
      [excelTsc1, excelTsc2]
    );
    assert.equal(createdTeachersRows.length, 2);
    for (const r of createdTeachersRows) {
      createdTeacherIds.push(r.id);
    }

    const createdSchoolsRows = await query(
      'SELECT id, institution_code, sub_county, school_phase, is_special_school, special_school_type FROM schools WHERE institution_code IN (?, ?)',
      [newSchoolCode1, newSchoolCode2]
    );
    assert.equal(createdSchoolsRows.length, 2);
    for (const s of createdSchoolsRows) {
      createdSchoolIds.push(s.id);
    }
    const regularSchool = createdSchoolsRows.find((s) => s.institution_code === newSchoolCode1);
    const specialSchool = createdSchoolsRows.find((s) => s.institution_code === newSchoolCode2);
    assert.equal(regularSchool.school_phase, 'Primary');
    assert.equal(regularSchool.is_special_school, 0);
    assert.equal(regularSchool.special_school_type, null);
    assert.equal(specialSchool.school_phase, 'Junior');
    assert.equal(specialSchool.is_special_school, 1);
    assert.equal(specialSchool.special_school_type, 'Visually Impaired');

    // Changing county after roster invitations exist returns 409 EVENT_HAS_ROSTER
    const blockedCountyChange = await fetch(`${baseUrl}/api/v1/training-events/${editableEvent.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: admin.cookie,
        'x-csrf-token': admin.csrfToken
      },
      body: JSON.stringify({ county_id: countyB.id })
    });
    assert.equal(blockedCountyChange.status, 409);
    assert.equal((await blockedCountyChange.json()).error.code, 'EVENT_HAS_ROSTER');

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

    const viewerImportForm = new FormData();
    viewerImportForm.append('file', new Blob([xlsxImportBuf], { type: 'text/csv' }), 'denied.xlsx');
    const viewerImportRes = await fetch(`${baseUrl}/api/v1/training-events/${editableEvent.id}/invitations/import`, {
      method: 'POST',
      headers: {
        Cookie: viewerA.cookie,
        'x-csrf-token': viewerA.csrfToken
      },
      body: viewerImportForm
    });
    assert.equal(viewerImportRes.status, 403);

    // 7. UI pages render cleanly with CSP compliance + Past/Future sections, full edit form, & Excel import
    for (const p of ['/training-events', `/training-events/${initialEvent.id}`, `/training-events/${editableEvent.id}`]) {
      const pageRes = await fetch(`${baseUrl}${p}`, { headers: { Cookie: admin.cookie } });
      assert.equal(pageRes.status, 200, `Expected 200 on ${p}`);
      const html = await pageRes.text();
      assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i);
      if (p === '/training-events') {
        assert.match(html, /Future &amp; Active Training Events/);
        assert.match(html, /Past Training Events/);
        assert.match(html, /Room 1/);
        assert.match(html, /value="46"/);
      } else {
        assert.match(html, /id="update-event-form"/);
        assert.match(html, /id="import-invitations-form"/);
        assert.match(html, /id="import-invitations-feedback"/);
      }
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
