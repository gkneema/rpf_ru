const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { getPool, query, closePool } = require('../src/config/db');
const { runMigrations } = require('../database/migrate');
const { seed: seedRolesPermissions } = require('../database/seeds/001_roles_permissions');
const { seed: seedGovernance } = require('../database/seeds/002_governance_defaults');
const { evaluateTeacherEligibility } = require('../src/modules/eligibility/eligibility.service');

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

test('evaluateTeacherEligibility enforces substitute policy, absent invitee rule & override preservation', () => {
  const baseArgs = {
    invitations: [
      { teacher_id: 1, invitation_status: 'confirmed' },
      { teacher_id: 2, invitation_status: 'replaced' }
    ],
    participants: [
      { id: 101, teacher_id: 1, participation_type: 'invitee' },
      { id: 102, teacher_id: 3, participation_type: 'substitute' }
    ],
    attendanceRows: [
      { participant_id: 101, status: 'Present', day_number: 1, session_date: '2026-08-01' },
      { participant_id: 102, status: 'Present', day_number: 1, session_date: '2026-08-01' }
    ],
    existingOverrides: [{ teacher_id: 99 }],
    qualifyingDaysRequired: 1,
    latePartialQualifies: false
  };

  const withSubsAllowed = evaluateTeacherEligibility({ ...baseArgs, substituteEligibleForReview: true });
  const byId = new Map(withSubsAllowed.map((r) => [r.teacher_id, r]));
  assert.equal(byId.get(1).is_eligible, 1);
  assert.equal(byId.get(1).basis_type, 'attended_initial');
  assert.equal(byId.get(2).is_eligible, 0);
  assert.equal(byId.get(2).basis_type, 'ineligible');
  assert.equal(byId.get(3).is_eligible, 1);
  assert.equal(byId.get(3).basis_type, 'substitute_attended');
  assert.equal(byId.has(99), false, 'Existing override should not be overwritten');

  const withSubsDisallowed = evaluateTeacherEligibility({ ...baseArgs, substituteEligibleForReview: false });
  const byIdNoSub = new Map(withSubsDisallowed.map((r) => [r.teacher_id, r]));
  assert.equal(byIdNoSub.get(3).is_eligible, 0);
  assert.equal(byIdNoSub.get(3).basis_type, 'ineligible');
});

test('Phase 10 Review Eligibility: computation, substitute eligibility, overrides, review invite guard & RBAC', async () => {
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
    const catPrimary = categories[0];

    // Setup school + 4 teachers
    const school = (
      await (
        await fetch(`${baseUrl}/api/v1/schools`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
          body: JSON.stringify({
            county_id: countyA.id,
            school_category_id: catPrimary.id,
            name: `Eligibility School ${suffix}`
          })
        })
      ).json()
    ).data;
    createdSchoolIds.push(school.id);

    const teachers = [];
    for (const label of ['Attended', 'AbsentReplaced', 'Substitute', 'OverrideTarget']) {
      const t = (
        await (
          await fetch(`${baseUrl}/api/v1/teachers`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
            body: JSON.stringify({ school_id: school.id, full_name: `Elig ${label} ${suffix}` })
          })
        ).json()
      ).data;
      createdTeacherIds.push(t.id);
      teachers.push(t);
    }
    const [t1Attended, t2Absent, t3Sub, t4Override] = teachers;

    // Create Initial Event & Linked Review Event
    const initialEvent = (
      await (
        await fetch(`${baseUrl}/api/v1/training-events`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
          body: JSON.stringify({
            event_type: 'initial',
            county_id: countyA.id,
            title: `Elig Initial ${suffix}`,
            venue: 'Main Hall',
            start_date: '2026-09-01',
            end_date: '2026-09-02',
            qualifying_days_required: 1
          })
        })
      ).json()
    ).data;
    createdEventIds.push(initialEvent.id);

    const reviewEvent = (
      await (
        await fetch(`${baseUrl}/api/v1/training-events`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
          body: JSON.stringify({
            event_type: 'review',
            parent_initial_event_id: initialEvent.id,
            county_id: countyA.id,
            title: `Elig Review ${suffix}`,
            venue: 'Review Hall',
            start_date: '2026-10-01',
            end_date: '2026-10-01'
          })
        })
      ).json()
    ).data;
    createdEventIds.push(reviewEvent.id);

    // Invite t1 & t2 to Initial Event; check in t1; substitute t2 -> t3
    const invs = (
      await (
        await fetch(`${baseUrl}/api/v1/training-events/${initialEvent.id}/invitations`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
          body: JSON.stringify({ teacher_ids: [t1Attended.id, t2Absent.id] })
        })
      ).json()
    ).data.invitations;
    const inv1 = invs.find((i) => i.teacher_id === t1Attended.id);
    const inv2 = invs.find((i) => i.teacher_id === t2Absent.id);

    const p1 = (
      await (
        await fetch(`${baseUrl}/api/v1/logistics/events/${initialEvent.id}/check-in`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
          body: JSON.stringify({ invitation_id: inv1.id })
        })
      ).json()
    ).data;

    const sub3 = (
      await (
        await fetch(`${baseUrl}/api/v1/logistics/events/${initialEvent.id}/substitutions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
          body: JSON.stringify({
            invitation_id: inv2.id,
            substitute_teacher_id: t3Sub.id,
            reason: 'Official school delegation'
          })
        })
      ).json()
    ).data;

    // Mark Day 1 Present for both p1 and substitute p3
    const attRes = await fetch(
      `${baseUrl}/api/v1/attendance/events/${initialEvent.id}/days/${initialEvent.days[0].id}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
        body: JSON.stringify({
          records: [
            { participant_id: p1.id, status: 'Present' },
            { participant_id: sub3.participant_id, status: 'Present' }
          ]
        })
      }
    );
    assert.equal(attRes.status, 201);

    // 1. Verify computed eligibility list
    const eligRes = await fetch(`${baseUrl}/api/v1/eligibility/events/${initialEvent.id}`, {
      headers: { Cookie: admin.cookie }
    });
    assert.equal(eligRes.status, 200);
    const eligData = (await eligRes.json()).data;
    const byTeacher = new Map(eligData.items.map((i) => [i.teacher_id, i]));
    assert.equal(byTeacher.get(t1Attended.id).is_eligible, true);
    assert.equal(byTeacher.get(t1Attended.id).basis_type, 'attended_initial');
    assert.equal(byTeacher.get(t3Sub.id).is_eligible, true);
    assert.equal(byTeacher.get(t3Sub.id).basis_type, 'substitute_attended');
    assert.equal(byTeacher.get(t2Absent.id).is_eligible, false);
    assert.equal(byTeacher.get(t2Absent.id).basis_type, 'ineligible');

    // 2. Attempting to invite ineligible absent original invitee (t2) or non-attendee (t4) to Review Event fails (409)
    const blockAbsentInv = await fetch(`${baseUrl}/api/v1/training-events/${reviewEvent.id}/invitations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
      body: JSON.stringify({ teacher_id: t2Absent.id })
    });
    assert.equal(blockAbsentInv.status, 409);
    assert.equal((await blockAbsentInv.json()).error.code, 'TEACHER_NOT_ELIGIBLE_FOR_REVIEW');

    const blockUnattendedInv = await fetch(`${baseUrl}/api/v1/training-events/${reviewEvent.id}/invitations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
      body: JSON.stringify({ teacher_id: t4Override.id })
    });
    assert.equal(blockUnattendedInv.status, 409);

    // 3. RBAC for Overrides: Master Trainer denied (403), Overall Project Supervisor allowed (201)
    const roles = (await (await fetch(`${baseUrl}/api/v1/users/roles`, { headers: { Cookie: admin.cookie } })).json()).data;
    const supRole = roles.find((r) => r.code === 'overall_supervisor');
    const mtRole = roles.find((r) => r.code === 'master_trainer');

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

    const supEmail = `elig-sup-${suffix}@example.test`;
    const mtEmail = `elig-mt-${suffix}@example.test`;
    await createUser('Elig Supervisor', supEmail, 'global', { role_id: supRole.id });
    await createUser('Elig Master Trainer', mtEmail, 'county', { role_id: mtRole.id, county_id: countyA.id });

    const sup = await loginAs(baseUrl, supEmail, 'Password123!');
    const mt = await loginAs(baseUrl, mtEmail, 'Password123!');

    const mtOverrideDenied = await fetch(`${baseUrl}/api/v1/eligibility/events/${initialEvent.id}/overrides`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mt.cookie, 'x-csrf-token': mt.csrfToken },
      body: JSON.stringify({ teacher_id: t4Override.id, exception_reason: 'Should be forbidden' })
    });
    assert.equal(mtOverrideDenied.status, 403);

    const supOverrideRes = await fetch(`${baseUrl}/api/v1/eligibility/events/${reviewEvent.id}/overrides`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sup.cookie, 'x-csrf-token': sup.csrfToken },
      body: JSON.stringify({
        teacher_id: t4Override.id,
        exception_reason: 'Completed equivalent prior computing curriculum training'
      })
    });
    assert.equal(supOverrideRes.status, 201);

    // 4. One-click Invite All Eligible to Review Event invites t1, t3, and overridden t4 (3 total; excludes absent t2)
    const inviteAllRes = await fetch(
      `${baseUrl}/api/v1/eligibility/review-events/${reviewEvent.id}/invite-eligible`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: mt.cookie, 'x-csrf-token': mt.csrfToken },
        body: JSON.stringify({})
      }
    );
    assert.equal(inviteAllRes.status, 201);
    const invitedData = (await inviteAllRes.json()).data;
    assert.equal(invitedData.invited_count, 3);
    assert.ok(invitedData.teacher_ids.includes(t1Attended.id));
    assert.ok(invitedData.teacher_ids.includes(t3Sub.id));
    assert.ok(invitedData.teacher_ids.includes(t4Override.id));
    assert.ok(!invitedData.teacher_ids.includes(t2Absent.id));

    // 5. Revoking override removes authorized_exception cleanly
    const revokeRes = await fetch(`${baseUrl}/api/v1/eligibility/events/${initialEvent.id}/overrides`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sup.cookie, 'x-csrf-token': sup.csrfToken },
      body: JSON.stringify({ teacher_id: t4Override.id, revoke: true })
    });
    assert.equal(revokeRes.status, 201);
    assert.equal((await revokeRes.json()).data.revoked, true);

    // 6. Audit logs record override_granted and override_revoked
    const auditLogs = (
      await (
        await fetch(`${baseUrl}/api/v1/audit-logs?action=review_eligibility.override_granted`, {
          headers: { Cookie: admin.cookie }
        })
      ).json()
    ).data;
    assert.ok(auditLogs.some((log) => String(log.entity_id) === `${initialEvent.id}:${t4Override.id}`));

    // 7. Eligibility UI pages render cleanly with zero inline scripts
    for (const p of [`/training-events/${initialEvent.id}/eligibility`, `/training-events/${reviewEvent.id}/eligibility`]) {
      const pageRes = await fetch(`${baseUrl}${p}`, { headers: { Cookie: sup.cookie } });
      assert.equal(pageRes.status, 200, `Expected 200 on ${p}`);
      const html = await pageRes.text();
      assert.match(html, /Review Eligibility/);
      assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    for (const evId of [...createdEventIds].reverse()) {
      await query('DELETE FROM review_eligibility WHERE initial_event_id = ?', [evId]);
      await query('DELETE FROM training_attendance WHERE event_id = ?', [evId]);
      await query('DELETE FROM teacher_substitutions WHERE event_id = ?', [evId]);
      await query('DELETE FROM room_allocations WHERE event_id = ?', [evId]);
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
    await closePool();
  }
});
