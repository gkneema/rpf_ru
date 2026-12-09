const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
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

test('Phase 16 Notifications: workflow triggers, strict owner-only isolation, overdue reminders, Cron CLI & UI', async () => {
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
  const createdVisitIds = [];
  const createdReportIds = [];

  try {
    const adminEmail = (process.env.SEED_ADMIN_EMAIL || 'admin@grantme.local').trim().toLowerCase();
    const adminPassword = process.env.SEED_ADMIN_PASSWORD || 'ChangeMe123!';
    const admin = await loginAs(baseUrl, adminEmail, adminPassword);

    const categories = (
      await (await fetch(`${baseUrl}/api/v1/settings/school-categories`, { headers: { Cookie: admin.cookie } })).json()
    ).data;
    const catPrimary = categories[0];

    // Isolated county for test data
    const countyRes = await fetch(`${baseUrl}/api/v1/counties`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
      body: JSON.stringify({ code: `NTF-${String(suffix).slice(-5)}`, name: `Notify County ${suffix}` })
    });
    assert.equal(countyRes.status, 201);
    testCountyId = (await countyRes.json()).data.id;

    // Create roles lookup
    const roles = (await (await fetch(`${baseUrl}/api/v1/users/roles`, { headers: { Cookie: admin.cookie } })).json()).data;
    const mtRole = roles.find((r) => r.code === 'master_trainer');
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

    const mtEmail = `ntf-mt-${suffix}@example.test`;
    const otherMtEmail = `ntf-mt2-${suffix}@example.test`;
    const supEmail = `ntf-sup-${suffix}@example.test`;

    await createUser('Notify Trainer', mtEmail, 'county', { role_id: mtRole.id, county_id: testCountyId });
    await createUser('Isolated Trainer', otherMtEmail, 'county', { role_id: mtRole.id, county_id: testCountyId });
    await createUser('Notify Supervisor', supEmail, 'global', { role_id: supRole.id });

    const mt = await loginAs(baseUrl, mtEmail, 'Password123!');
    const otherMt = await loginAs(baseUrl, otherMtEmail, 'Password123!');
    const sup = await loginAs(baseUrl, supEmail, 'Password123!');

    // Create school & visit (needed to link to a school_visit report + overdue follow-up)
    const schoolRes = await fetch(`${baseUrl}/api/v1/schools`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
      body: JSON.stringify({
        county_id: testCountyId,
        school_category_id: catPrimary.id,
        name: `Notify School ${suffix}`
      })
    });
    assert.equal(schoolRes.status, 201);
    const school = (await schoolRes.json()).data;
    createdSchoolIds.push(school.id);

    const visitRes = await fetch(`${baseUrl}/api/v1/visits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mt.cookie, 'x-csrf-token': mt.csrfToken },
      body: JSON.stringify({
        school_id: school.id,
        visit_date: '2026-10-01',
        purpose: 'Follow-up monitoring visit for notifications test',
        implementation_status: 'in_progress'
      })
    });
    assert.equal(visitRes.status, 201);
    const visit = (await visitRes.json()).data;
    createdVisitIds.push(visit.id);

    // 1. Report workflow triggers (FR-068 / FR-069)
    const draftRes = await fetch(`${baseUrl}/api/v1/reports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mt.cookie, 'x-csrf-token': mt.csrfToken },
      body: JSON.stringify({
        report_type: 'school_visit',
        county_id: testCountyId,
        title: `Notify Visit Report ${suffix}`,
        narrative_summary: 'Comprehensive narrative summary of county school support visit findings.',
        item_ids: [visit.id]
      })
    });
    assert.equal(draftRes.status, 201);
    const report = (await draftRes.json()).data;
    createdReportIds.push(report.id);

    // Submit -> Supervisor receives report.submitted
    const submitRes = await fetch(`${baseUrl}/api/v1/reports/${report.id}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mt.cookie, 'x-csrf-token': mt.csrfToken }
    });
    assert.equal(submitRes.status, 200);

    const supInbox1 = (await (await fetch(`${baseUrl}/api/v1/notifications`, { headers: { Cookie: sup.cookie } })).json()).data;
    assert.ok(supInbox1.unread_count >= 1);
    const subNotif = supInbox1.items.find((n) => n.notification_type === 'report.submitted' && n.link_url === `/reports/${report.id}`);
    assert.ok(subNotif, 'Supervisor should receive report.submitted notification');

    // Return for correction -> Master Trainer receives report.returned
    const returnRes = await fetch(`${baseUrl}/api/v1/reports/${report.id}/return`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sup.cookie, 'x-csrf-token': sup.csrfToken },
      body: JSON.stringify({ comments: 'Please add classroom observation breakdown.' })
    });
    assert.equal(returnRes.status, 200);

    const mtInbox1 = (await (await fetch(`${baseUrl}/api/v1/notifications`, { headers: { Cookie: mt.cookie } })).json()).data;
    const retNotif = mtInbox1.items.find((n) => n.notification_type === 'report.returned' && n.link_url === `/reports/${report.id}`);
    assert.ok(retNotif, 'Master Trainer should receive report.returned notification');

    // Resubmit -> Supervisor receives report.resubmitted
    const resubRes = await fetch(`${baseUrl}/api/v1/reports/${report.id}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mt.cookie, 'x-csrf-token': mt.csrfToken }
    });
    assert.equal(resubRes.status, 200);

    const supInbox2 = (await (await fetch(`${baseUrl}/api/v1/notifications`, { headers: { Cookie: sup.cookie } })).json()).data;
    assert.ok(
      supInbox2.items.some((n) => n.notification_type === 'report.resubmitted' && n.link_url === `/reports/${report.id}`),
      'Supervisor should receive report.resubmitted notification'
    );

    // Approve -> Master Trainer receives report.approved
    const approveRes = await fetch(`${baseUrl}/api/v1/reports/${report.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sup.cookie, 'x-csrf-token': sup.csrfToken },
      body: JSON.stringify({ comments: 'Approved with complete observations.' })
    });
    assert.equal(approveRes.status, 200);

    // Reopen -> Master Trainer receives report.reopened
    const reopenRes = await fetch(`${baseUrl}/api/v1/reports/${report.id}/reopen`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sup.cookie, 'x-csrf-token': sup.csrfToken },
      body: JSON.stringify({ comments: 'Reopening for late addendum verification.' })
    });
    assert.equal(reopenRes.status, 200);

    const mtInbox2 = (await (await fetch(`${baseUrl}/api/v1/notifications`, { headers: { Cookie: mt.cookie } })).json()).data;
    assert.ok(mtInbox2.items.some((n) => n.notification_type === 'report.approved' && n.link_url === `/reports/${report.id}`));
    assert.ok(mtInbox2.items.some((n) => n.notification_type === 'report.reopened' && n.link_url === `/reports/${report.id}`));
    assert.equal(mtInbox2.unread_count, 3);

    // 2. Strict Owner-Only Isolation (Phase 0 Audit Design Note #3 - Zero IDOR)
    const otherInbox = (await (await fetch(`${baseUrl}/api/v1/notifications`, { headers: { Cookie: otherMt.cookie } })).json()).data;
    assert.equal(otherInbox.items.length, 0, 'Unrelated user must not see another user notifications');

    const idorReadAttempt = await fetch(`${baseUrl}/api/v1/notifications/${retNotif.id}/read`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: otherMt.cookie, 'x-csrf-token': otherMt.csrfToken }
    });
    assert.equal(idorReadAttempt.status, 404);
    assert.equal((await idorReadAttempt.json()).error.code, 'NOTIFICATION_NOT_FOUND');

    // Verify Master Trainer's unread count is completely unaffected by IDOR attempt
    const mtStillUnread = (await (await fetch(`${baseUrl}/api/v1/notifications?unreadOnly=1`, { headers: { Cookie: mt.cookie } })).json()).data;
    assert.equal(mtStillUnread.unread_count, 3);

    // 3. Notifications UI Page & Header Unread Badge (Zero inline scripts)
    const uiRes = await fetch(`${baseUrl}/notifications`, { headers: { Cookie: mt.cookie } });
    assert.equal(uiRes.status, 200);
    const uiHtml = await uiRes.text();
    assert.match(uiHtml, /<h1>Notifications<\/h1>/);
    assert.match(uiHtml, /Alerts \(3\)/, 'Navbar should display live unread count badge');
    assert.ok(!/<script(?![^>]*\bsrc=)/i.test(uiHtml), 'Notifications page must have zero inline scripts (CSP)');

    // 4. Mark single read + Mark all read
    const markOneRes = await fetch(`${baseUrl}/api/v1/notifications/${retNotif.id}/read`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: mt.cookie, 'x-csrf-token': mt.csrfToken }
    });
    assert.equal(markOneRes.status, 200);

    const mtAfterOne = (await (await fetch(`${baseUrl}/api/v1/notifications`, { headers: { Cookie: mt.cookie } })).json()).data;
    assert.equal(mtAfterOne.unread_count, 2);

    const markAllRes = await fetch(`${baseUrl}/api/v1/notifications/read-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mt.cookie, 'x-csrf-token': mt.csrfToken }
    });
    assert.equal(markAllRes.status, 200);
    assert.equal((await markAllRes.json()).data.marked_count, 2);

    const mtAfterAll = (await (await fetch(`${baseUrl}/api/v1/notifications`, { headers: { Cookie: mt.cookie } })).json()).data;
    assert.equal(mtAfterAll.unread_count, 0);

    // 5. Overdue Reminders Engine & Idempotency (FR-070, FR-071)
    // Non-SA denied running reminders
    const mtReminderDenied = await fetch(`${baseUrl}/api/v1/notifications/run-reminders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mt.cookie, 'x-csrf-token': mt.csrfToken },
      body: JSON.stringify({ pending_report_days: 0 })
    });
    assert.equal(mtReminderDenied.status, 403);

    // Add a past-due follow-up action & resubmit report so both triggers fire
    const fuRes = await fetch(`${baseUrl}/api/v1/visits/${visit.id}/follow-ups`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mt.cookie, 'x-csrf-token': mt.csrfToken },
      body: JSON.stringify({
        action_description: 'Deliver supplementary teacher handbooks',
        owner_name: 'Head Teacher',
        due_date: '2020-01-01'
      })
    });
    assert.equal(fuRes.status, 201);
    const fu = (await fuRes.json()).data;

    const resub2Res = await fetch(`${baseUrl}/api/v1/reports/${report.id}/submit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mt.cookie, 'x-csrf-token': mt.csrfToken }
    });
    assert.equal(resub2Res.status, 200);

    // Run reminders first time via SA API
    const run1Res = await fetch(`${baseUrl}/api/v1/notifications/run-reminders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
      body: JSON.stringify({ pending_report_days: 0 })
    });
    assert.equal(run1Res.status, 200);
    const run1 = (await run1Res.json()).data;
    assert.ok(run1.overdue_followups_notified >= 1, 'Overdue follow-up reminder should be sent');
    assert.ok(run1.pending_reports_notified >= 1, 'Pending report reminder should be sent');

    // Verify follow-up status transitioned to 'overdue'
    const fuRows = await query('SELECT status FROM visit_follow_up_actions WHERE id = ?', [fu.id]);
    assert.equal(fuRows[0].status, 'overdue');

    // Verify MT received followup.overdue and Supervisor received report.pending_reminder
    const mtOverdueInbox = (await (await fetch(`${baseUrl}/api/v1/notifications`, { headers: { Cookie: mt.cookie } })).json()).data;
    assert.ok(
      mtOverdueInbox.items.some((n) => n.notification_type === 'followup.overdue' && n.link_url === `/visits/${visit.id}`),
      'Master Trainer should receive followup.overdue reminder'
    );

    const supPendingInbox = (await (await fetch(`${baseUrl}/api/v1/notifications`, { headers: { Cookie: sup.cookie } })).json()).data;
    assert.ok(
      supPendingInbox.items.some((n) => n.notification_type === 'report.pending_reminder' && n.link_url === `/reports/${report.id}`),
      'Supervisor should receive report.pending_reminder'
    );

    // Run reminders SECOND time on the same day -> strictly idempotent (0 duplicates)
    const run2Res = await fetch(`${baseUrl}/api/v1/notifications/run-reminders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
      body: JSON.stringify({ pending_report_days: 0 })
    });
    assert.equal(run2Res.status, 200);
    const run2 = (await run2Res.json()).data;
    assert.equal(run2.overdue_followups_notified, 0, 'Duplicate overdue follow-up reminder must be suppressed');
    assert.equal(run2.pending_reports_notified, 0, 'Duplicate pending report reminder must be suppressed');
    assert.equal(run2.total_sent, 0);

    // 6. Verify cPanel Cron CLI script executes cleanly and respects idempotency
    const cliOut = execFileSync(
      process.execPath,
      [path.join(__dirname, '..', 'scripts', 'send-reminders.js'), '--pending-days=0'],
      { encoding: 'utf8' }
    );
    assert.match(cliOut, /Reminders complete \(\d{4}-\d{2}-\d{2}\): follow-ups=0, pending_reports=0, total=0/);
  } finally {
    server.close();
    if (createdReportIds.length > 0) {
      const ph = createdReportIds.map(() => '?').join(',');
      await query(`DELETE FROM report_reviews WHERE report_id IN (${ph})`, createdReportIds);
      await query(`DELETE FROM report_versions WHERE report_id IN (${ph})`, createdReportIds);
      await query(`DELETE FROM report_items WHERE report_id IN (${ph})`, createdReportIds);
      await query(`DELETE FROM reports WHERE id IN (${ph})`, createdReportIds);
    }
    if (createdVisitIds.length > 0) {
      const ph = createdVisitIds.map(() => '?').join(',');
      await query(`DELETE FROM visit_follow_up_actions WHERE visit_id IN (${ph})`, createdVisitIds);
      await query(`DELETE FROM school_visits WHERE id IN (${ph})`, createdVisitIds);
    }
    if (createdSchoolIds.length > 0) {
      const ph = createdSchoolIds.map(() => '?').join(',');
      await query(`DELETE FROM schools WHERE id IN (${ph})`, createdSchoolIds);
    }
    if (createdUserIds.length > 0) {
      const ph = createdUserIds.map(() => '?').join(',');
      await query(`DELETE FROM notifications WHERE user_id IN (${ph})`, createdUserIds);
      await query(`DELETE FROM user_roles WHERE user_id IN (${ph})`, createdUserIds);
      await query(`DELETE FROM users WHERE id IN (${ph})`, createdUserIds);
    }
    if (testCountyId) {
      await query('DELETE FROM counties WHERE id = ?', [testCountyId]);
    }
    // Also remove any notifications emitted for the seeded admin account pointing to our cleaned-up test report
    for (const rid of createdReportIds) {
      await query('DELETE FROM notifications WHERE link_url = ?', [`/reports/${rid}`]);
    }
    await closePool();
  }
});
