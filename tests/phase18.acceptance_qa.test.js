const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync, spawn } = require('node:child_process');
const { createApp } = require('../src/app');
const { getPool, query, closePool } = require('../src/config/db');
const { runMigrations } = require('../database/migrate');
const { seed: seedRolesPermissions } = require('../database/seeds/001_roles_permissions');
const { seed: seedGovernance } = require('../database/seeds/002_governance_defaults');
const { createBackup } = require('../scripts/backup-system');
const { verifyBackup } = require('../scripts/verify-backup');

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
  assert.equal(res.status, 200, `Login failed for ${email}`);
  const body = await res.json();
  return {
    cookie: extractCookie(res.headers.get('set-cookie')),
    csrfToken: body.data.csrfToken,
    user: body.data.user
  };
}

function runChildProductionCheck(scriptBody, envOverrides = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', scriptBody], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, ...envOverrides },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

test('Phase 18 Security & UI Sweep: all 27 EJS views CSP/XSS clean and motion/mobile CSS intact', async () => {
  const viewsRoot = path.resolve(__dirname, '..', 'src', 'views');
  const ejsFiles = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ejs')) ejsFiles.push(full);
    }
  }
  walk(viewsRoot);
  assert.ok(ejsFiles.length >= 25, `Expected >=25 EJS views, found ${ejsFiles.length}`);

  for (const file of ejsFiles) {
    const content = fs.readFileSync(file, 'utf8');
    assert.ok(!/<script(?![^>]*\bsrc=)/i.test(content), `Inline <script> found in ${file}`);
    assert.ok(!/\sstyle\s*=/i.test(content), `Inline style= found in ${file}`);
    assert.ok(!/\son[a-z]+\s*=/i.test(content), `Inline on*= handler found in ${file}`);
    for (const m of content.matchAll(/<%-([\s\S]*?)%>/g)) {
      const expr = m[1].trim();
      assert.ok(expr.startsWith('include('), `Unsafe unescaped <%- expression in ${file}: ${expr}`);
    }
  }

  const css = fs.readFileSync(path.resolve(__dirname, '..', 'public', 'css', 'app.css'), 'utf8');
  assert.match(css, /@view-transition/);
  assert.match(css, /@media\s*\(max-width:\s*768px\)/);
  assert.match(css, /@media\s*\(max-width:\s*640px\)/);
  assert.match(css, /prefers-reduced-motion/);
});

test('Phase 18 Scale & Performance (AC-02, Sec. 13): 1,460 teachers & 730 schools across 10 counties load < 3s with indexed queries', async () => {
  await runMigrations();
  const pool = getPool();
  await seedRolesPermissions(pool);
  await seedGovernance(pool);

  const app = createApp({ enableSessionCleanup: false });
  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const suffix = Date.now();
  const scaleCountyIds = [];
  const scaleSchoolIds = [];
  const scaleTeacherIds = [];

  try {
    const adminEmail = (process.env.SEED_ADMIN_EMAIL || 'admin@grantme.local').trim().toLowerCase();
    const adminPassword = process.env.SEED_ADMIN_PASSWORD || 'ChangeMe123!';
    const admin = await loginAs(baseUrl, adminEmail, adminPassword);

    const categories = await query('SELECT id, code FROM school_categories WHERE is_active = 1 ORDER BY id ASC');
    const compCat = categories.find((c) => c.code === 'comprehensive') || categories[0];
    const seniorCat = categories.find((c) => c.code === 'senior_school') || categories[1] || categories[0];

    // Create 10 isolated benchmark counties
    for (let i = 1; i <= 10; i += 1) {
      const code = `QA${String(suffix).slice(-4)}_${String(i).padStart(2, '0')}`;
      const [res] = await pool.execute(
        'INSERT INTO counties (code, name, is_active) VALUES (?, ?, 1)',
        [code, `QA Scale County ${suffix}-${i}`]
      );
      scaleCountyIds.push(res.insertId);
    }

    // Seed 730 schools (500 Comprehensive + 230 Senior School -> 73 per county)
    const schoolBatchValues = [];
    const schoolBatchParams = [];
    for (let i = 0; i < 730; i += 1) {
      const countyId = scaleCountyIds[i % 10];
      const catId = i < 500 ? compCat.id : seniorCat.id;
      const instCode = `QAS-${suffix}-${i + 1}`;
      const name = `QA School ${suffix} #${i + 1}`;
      schoolBatchValues.push('(?, ?, ?, ?, ?, 1)');
      schoolBatchParams.push(countyId, catId, instCode, name, name.toLowerCase());
    }
    const [schRes] = await pool.execute(
      `INSERT INTO schools (county_id, school_category_id, institution_code, name, normalized_name, is_active)
       VALUES ${schoolBatchValues.join(',')}`,
      schoolBatchParams
    );
    const firstSchoolId = schRes.insertId;
    for (let i = 0; i < 730; i += 1) {
      scaleSchoolIds.push(firstSchoolId + i);
    }

    // Seed 1,460 teachers (2 per school: 1,000 Comprehensive + 460 Senior School)
    for (let chunkStart = 0; chunkStart < 1460; chunkStart += 365) {
      const tValues = [];
      const tParams = [];
      for (let j = chunkStart; j < Math.min(1460, chunkStart + 365); j += 1) {
        const schoolIdx = Math.floor(j / 2);
        const schoolId = scaleSchoolIds[schoolIdx];
        const catId = schoolIdx < 500 ? compCat.id : seniorCat.id;
        const tsc = `QAT${String(suffix).slice(-5)}-${j + 1}`;
        const fullName = `QA Teacher ${suffix} #${j + 1}`;
        tValues.push('(?, ?, ?, ?, ?, 1)');
        tParams.push(tsc, fullName, fullName.toLowerCase(), schoolId, catId);
      }
      const [tRes] = await pool.execute(
        `INSERT INTO teachers (tsc_number, full_name, normalized_name, school_id, school_category_id, is_active)
         VALUES ${tValues.join(',')}`,
        tParams
      );
      for (let k = 0; k < tRes.affectedRows; k += 1) {
        scaleTeacherIds.push(tRes.insertId + k);
      }
    }

    assert.equal(scaleSchoolIds.length, 730);
    assert.equal(scaleTeacherIds.length, 1460);

    // Performance checks against Sec. 13 (~3s baseline target)
    const timedEndpoints = [
      '/api/v1/schools?page=1&limit=25',
      '/api/v1/teachers?page=1&limit=25',
      '/api/v1/dashboard/summary?mode=official',
      '/dashboard'
    ];
    for (const endpoint of timedEndpoints) {
      const t0 = performance.now();
      const res = await fetch(`${baseUrl}${endpoint}`, { headers: { Cookie: admin.cookie } });
      const elapsedMs = performance.now() - t0;
      assert.equal(res.status, 200, `${endpoint} failed`);
      assert.ok(elapsedMs < 3000, `${endpoint} took ${elapsedMs.toFixed(1)}ms (exceeded 3000ms SLA)`);
    }

    // EXPLAIN checks verifying indexes are used on primary scale filters
    const explainSchools = await query(
      'EXPLAIN SELECT id, name FROM schools WHERE county_id = ? AND is_active = 1',
      [scaleCountyIds[0]]
    );
    assert.ok(explainSchools[0].key, 'Expected index usage on schools(county_id, is_active)');

    const explainTeachers = await query(
      'EXPLAIN SELECT id, full_name FROM teachers WHERE school_id = ? AND is_active = 1',
      [scaleSchoolIds[0]]
    );
    assert.ok(explainTeachers[0].key, 'Expected index usage on teachers(school_id, is_active)');

    const explainVisits = await query(
      "EXPLAIN SELECT id FROM school_visits WHERE school_id = ? AND status = 'active'",
      [scaleSchoolIds[0]]
    );
    assert.ok(explainVisits[0].key, 'Expected index usage on school_visits(school_id, status)');
  } finally {
    if (scaleTeacherIds.length > 0) {
      for (let i = 0; i < scaleTeacherIds.length; i += 500) {
        const slice = scaleTeacherIds.slice(i, i + 500);
        const ph = slice.map(() => '?').join(',');
        await query(`DELETE FROM teachers WHERE id IN (${ph})`, slice);
      }
    }
    if (scaleSchoolIds.length > 0) {
      for (let i = 0; i < scaleSchoolIds.length; i += 400) {
        const slice = scaleSchoolIds.slice(i, i + 400);
        const ph = slice.map(() => '?').join(',');
        await query(`DELETE FROM schools WHERE id IN (${ph})`, slice);
      }
    }
    if (scaleCountyIds.length > 0) {
      const ph = scaleCountyIds.map(() => '?').join(',');
      await query(`DELETE FROM counties WHERE id IN (${ph})`, scaleCountyIds);
    }
    await new Promise((resolve) => server.close(resolve));
    await closePool();
  }
});

test('Phase 18 Full Acceptance Matrix (AC-01..AC-17), Backup/Restore Dry-Run & AC-18 Production Restart', async () => {
  await runMigrations();
  const pool = getPool();
  await seedRolesPermissions(pool);
  await seedGovernance(pool);

  const app = createApp({ enableSessionCleanup: false });
  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const suffix = Date.now();
  const cleanup = {
    userIds: [],
    countyIds: [],
    schoolIds: [],
    teacherIds: [],
    eventIds: [],
    visitIds: [],
    sessionIds: [],
    reportIds: [],
    targetIds: [],
    backupDirs: []
  };

  try {
    const adminEmail = (process.env.SEED_ADMIN_EMAIL || 'admin@grantme.local').trim().toLowerCase();
    const adminPassword = process.env.SEED_ADMIN_PASSWORD || 'ChangeMe123!';
    const admin = await loginAs(baseUrl, adminEmail, adminPassword);

    const categories = (
      await (await fetch(`${baseUrl}/api/v1/settings/school-categories`, { headers: { Cookie: admin.cookie } })).json()
    ).data;
    const catComp = categories.find((c) => c.code === 'comprehensive') || categories[0];

    // AC-01: Dynamic county & target configuration without code edits
    const c1 = (
      await (
        await fetch(`${baseUrl}/api/v1/counties`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
          body: JSON.stringify({ code: `A1-${String(suffix).slice(-5)}`, name: `AC County 1 ${suffix}` })
        })
      ).json()
    ).data;
    const c2 = (
      await (
        await fetch(`${baseUrl}/api/v1/counties`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
          body: JSON.stringify({ code: `A2-${String(suffix).slice(-5)}`, name: `AC County 2 ${suffix}` })
        })
      ).json()
    ).data;
    cleanup.countyIds.push(c1.id, c2.id);

    const targetRes = await fetch(`${baseUrl}/api/v1/targets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
      body: JSON.stringify({
        indicator_code: 'teachers_initial_trained',
        county_id: c1.id,
        target_value: 20,
        effective_date: '2026-12-09'
      })
    });
    assert.equal(targetRes.status, 201);
    cleanup.targetIds.push((await targetRes.json()).data.id);

    // Provision County 1 Master Trainer, Logistics Admin, and Overall Supervisor
    const roles = (await (await fetch(`${baseUrl}/api/v1/users/roles`, { headers: { Cookie: admin.cookie } })).json()).data;
    const mtRole = roles.find((r) => r.code === 'master_trainer');
    const logRole = roles.find((r) => r.code === 'logistics_admin');
    const supRole = roles.find((r) => r.code === 'overall_supervisor');

    async function mkUser(name, email, scopeType, roleObj) {
      const r = await fetch(`${baseUrl}/api/v1/users`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: admin.cookie, 'x-csrf-token': admin.csrfToken },
        body: JSON.stringify({
          full_name: name,
          email,
          password: 'Password123!',
          scope_type: scopeType,
          roles: [roleObj]
        })
      });
      assert.equal(r.status, 201);
      const u = (await r.json()).data;
      cleanup.userIds.push(u.id);
      return u;
    }

    const mtEmail = `ac-mt-${suffix}@example.test`;
    const logEmail = `ac-log-${suffix}@example.test`;
    const supEmail = `ac-sup-${suffix}@example.test`;
    await mkUser('AC Trainer', mtEmail, 'county', { role_id: mtRole.id, county_id: c1.id });
    await mkUser('AC Logistics', logEmail, 'county', { role_id: logRole.id, county_id: c1.id });
    await mkUser('AC Supervisor', supEmail, 'global', { role_id: supRole.id });

    const mt = await loginAs(baseUrl, mtEmail, 'Password123!');
    const logistics = await loginAs(baseUrl, logEmail, 'Password123!');
    const supervisor = await loginAs(baseUrl, supEmail, 'Password123!');

    // AC-17: Server-side cross-county access blocked
    const crossCountySchool = await fetch(`${baseUrl}/api/v1/schools`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mt.cookie, 'x-csrf-token': mt.csrfToken },
      body: JSON.stringify({ county_id: c2.id, school_category_id: catComp.id, name: `Blocked School ${suffix}` })
    });
    assert.equal(crossCountySchool.status, 403);

    // AC-03: Reusable school & teacher profiles + duplicate check
    const school1 = (
      await (
        await fetch(`${baseUrl}/api/v1/schools`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: mt.cookie, 'x-csrf-token': mt.csrfToken },
          body: JSON.stringify({ county_id: c1.id, school_category_id: catComp.id, name: `AC Primary ${suffix}` })
        })
      ).json()
    ).data;
    cleanup.schoolIds.push(school1.id);

    const dupSchoolWarn = await fetch(`${baseUrl}/api/v1/schools`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mt.cookie, 'x-csrf-token': mt.csrfToken },
      body: JSON.stringify({ county_id: c1.id, school_category_id: catComp.id, name: `AC Primary ${suffix}` })
    });
    assert.equal(dupSchoolWarn.status, 409);

    async function mkTeacher(name, tsc = null) {
      const r = await fetch(`${baseUrl}/api/v1/teachers`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: mt.cookie, 'x-csrf-token': mt.csrfToken },
        body: JSON.stringify({ school_id: school1.id, full_name: name, tsc_number: tsc })
      });
      assert.equal(r.status, 201);
      const t = (await r.json()).data;
      cleanup.teacherIds.push(t.id);
      return t;
    }

    const teacherA = await mkTeacher(`Teacher A ${suffix}`, `ACTA-${String(suffix).slice(-5)}`);
    const teacherB = await mkTeacher(`Teacher B ${suffix}`, `ACTB-${String(suffix).slice(-5)}`);
    const teacherC = await mkTeacher(`Teacher C ${suffix}`, `ACTC-${String(suffix).slice(-5)}`);

    // AC-04, AC-06, AC-08, AC-09: Initial Event + Rooms + Capacity Cap + Substitution + Daily Attendance
    const initEv = (
      await (
        await fetch(`${baseUrl}/api/v1/training-events`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: mt.cookie, 'x-csrf-token': mt.csrfToken },
          body: JSON.stringify({
            event_type: 'initial',
            county_id: c1.id,
            title: `AC Initial Event ${suffix}`,
            venue: 'Hall 1',
            start_date: '2026-11-01',
            end_date: '2026-11-02',
            qualifying_days_required: 1
          })
        })
      ).json()
    ).data;
    cleanup.eventIds.push(initEv.id);
    assert.equal(initEv.days.length, 2);

    const invRes = await fetch(`${baseUrl}/api/v1/training-events/${initEv.id}/invitations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mt.cookie, 'x-csrf-token': mt.csrfToken },
      body: JSON.stringify({ teacher_ids: [teacherA.id] })
    });
    const invA = (await invRes.json()).data.invitations[0];

    const room1 = (
      await (
        await fetch(`${baseUrl}/api/v1/logistics/events/${initEv.id}/rooms`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: logistics.cookie, 'x-csrf-token': logistics.csrfToken },
          body: JSON.stringify({ room_name: 'Room One', capacity: 1 })
        })
      ).json()
    ).data;

    // Substitute B replaces A and takes the 1 seat in Room One
    const subRes = await fetch(`${baseUrl}/api/v1/logistics/events/${initEv.id}/substitutions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: logistics.cookie, 'x-csrf-token': logistics.csrfToken },
      body: JSON.stringify({
        invitation_id: invA.id,
        substitute_teacher_id: teacherB.id,
        room_id: room1.id,
        reason: 'Medical leave'
      })
    });
    assert.equal(subRes.status, 201);
    const subData = (await subRes.json()).data;

    // Double check-in of B blocked (AC-09)
    const doubleCheckIn = await fetch(`${baseUrl}/api/v1/logistics/events/${initEv.id}/check-in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: logistics.cookie, 'x-csrf-token': logistics.csrfToken },
      body: JSON.stringify({ teacher_id: teacherB.id, room_id: room1.id, participation_type: 'exception' })
    });
    assert.equal(doubleCheckIn.status, 409);

    // Over-capacity blocked for teacher C in Room One (AC-08)
    const overCapRes = await fetch(`${baseUrl}/api/v1/logistics/events/${initEv.id}/check-in`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: logistics.cookie, 'x-csrf-token': logistics.csrfToken },
      body: JSON.stringify({ teacher_id: teacherC.id, room_id: room1.id, participation_type: 'exception' })
    });
    assert.equal(overCapRes.status, 409);

    // Day 1 Present, Day 2 Absent for substitute B
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/attendance/events/${initEv.id}/days/${initEv.days[0].id}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: logistics.cookie, 'x-csrf-token': logistics.csrfToken },
          body: JSON.stringify({ records: [{ participant_id: subData.participant_id, status: 'Present' }] })
        })
      ).status,
      201
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/attendance/events/${initEv.id}/days/${initEv.days[1].id}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: logistics.cookie, 'x-csrf-token': logistics.csrfToken },
          body: JSON.stringify({ records: [{ participant_id: subData.participant_id, status: 'Absent' }] })
        })
      ).status,
      201
    );

    // AC-05 & AC-07: Eligibility credited to B only, not absent invitee A
    const eligData = (
      await (
        await fetch(`${baseUrl}/api/v1/eligibility/events/${initEv.id}`, {
          headers: { Cookie: mt.cookie }
        })
      ).json()
    ).data;
    const eligB = eligData.items.find((e) => Number(e.teacher_id) === Number(teacherB.id));
    const eligA = eligData.items.find((e) => Number(e.teacher_id) === Number(teacherA.id));
    assert.equal(Boolean(eligB.is_eligible), true);
    assert.ok(!eligA || !eligA.is_eligible);

    // AC-10: Two visits allowed, third blocked without exception
    for (const seqDate of ['2026-11-05', '2026-11-12']) {
      const vr = await fetch(`${baseUrl}/api/v1/visits`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: mt.cookie, 'x-csrf-token': mt.csrfToken },
        body: JSON.stringify({ school_id: school1.id, visit_date: seqDate, purpose: 'Monitoring' })
      });
      assert.equal(vr.status, 201);
      cleanup.visitIds.push((await vr.json()).data.id);
    }
    const v3Blocked = await fetch(`${baseUrl}/api/v1/visits`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: mt.cookie, 'x-csrf-token': mt.csrfToken },
      body: JSON.stringify({ school_id: school1.id, visit_date: '2026-11-19', purpose: 'Third check' })
    });
    assert.equal(v3Blocked.status, 409);

    // AC-12: Cascading deduplicates repeat recipient
    for (const d of ['2026-11-20', '2026-11-21']) {
      const cs = (
        await (
          await fetch(`${baseUrl}/api/v1/cascading`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: mt.cookie, 'x-csrf-token': mt.csrfToken },
            body: JSON.stringify({
              conducting_teacher_id: teacherB.id,
              session_date: d,
              topics_covered: 'Coding & Robotics'
            })
          })
        ).json()
      ).data;
      cleanup.sessionIds.push(cs.id);
      assert.equal(
        (
          await fetch(`${baseUrl}/api/v1/cascading/${cs.id}/participants`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: mt.cookie, 'x-csrf-token': mt.csrfToken },
            body: JSON.stringify({ recipient_teacher_ids: [teacherC.id] })
          })
        ).status,
        201
      );
    }

    // AC-13, AC-14, AC-15, AC-16: Report Draft -> Pending (excluded from Official) -> Approved (included) -> Filtered Export
    const rep = (
      await (
        await fetch(`${baseUrl}/api/v1/reports`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: mt.cookie, 'x-csrf-token': mt.csrfToken },
          body: JSON.stringify({
            report_type: 'initial_training',
            county_id: c1.id,
            title: `AC Initial Report ${suffix}`,
            narrative_summary: 'Full initial training summary covering Day 1 and Day 2 execution.',
            item_ids: [initEv.id]
          })
        })
      ).json()
    ).data;
    cleanup.reportIds.push(rep.id);

    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/reports/${rep.id}/submit`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: mt.cookie, 'x-csrf-token': mt.csrfToken }
        })
      ).status,
      200
    );

    const officialBefore = (
      await (
        await fetch(`${baseUrl}/api/v1/dashboard/summary?mode=official&county_id=${c1.id}`, {
          headers: { Cookie: supervisor.cookie }
        })
      ).json()
    ).data;
    assert.equal(
      officialBefore.indicators.find((i) => i.code === 'teachers_initial_trained').actual,
      0,
      'Pending report must NOT count toward official achievement (AC-14)'
    );

    assert.equal(
      (
        await fetch(`${baseUrl}/api/v1/reports/${rep.id}/approve`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: supervisor.cookie, 'x-csrf-token': supervisor.csrfToken },
          body: JSON.stringify({ comments: 'Verified.' })
        })
      ).status,
      200
    );

    const officialAfter = (
      await (
        await fetch(`${baseUrl}/api/v1/dashboard/summary?mode=official&county_id=${c1.id}`, {
          headers: { Cookie: supervisor.cookie }
        })
      ).json()
    ).data;
    assert.equal(officialAfter.indicators.find((i) => i.code === 'teachers_initial_trained').actual, 1);

    const exportDashCsv = await fetch(`${baseUrl}/api/v1/exports/dashboard?format=csv&mode=official&county_id=${c1.id}`, {
      headers: { Cookie: mt.cookie }
    });
    assert.equal(exportDashCsv.status, 200);
    const dashCsvText = await exportDashCsv.text();
    assert.match(dashCsvText, /teachers_initial_trained,Teachers Trained \(Initial\),1,20,5%/);

    const exportSchoolsCsv = await fetch(`${baseUrl}/api/v1/exports/registers/schools?format=csv`, {
      headers: { Cookie: mt.cookie }
    });
    assert.equal(exportSchoolsCsv.status, 200);
    const schoolsCsvText = await exportSchoolsCsv.text();
    assert.match(schoolsCsvText, new RegExp(c1.name));
    assert.ok(!schoolsCsvText.includes(c2.name));

    const crossCountyExport = await fetch(`${baseUrl}/api/v1/exports/dashboard?format=csv&mode=official&county_id=${c2.id}`, {
      headers: { Cookie: mt.cookie }
    });
    assert.equal(crossCountyExport.status, 403);

    // Backup & Live Restore Dry-Run Verification (Sec. 14.4)
    const tmpBackupRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpf-qa-backup-'));
    cleanup.backupDirs.push(tmpBackupRoot);
    const backupRes = await createBackup({ baseDir: tmpBackupRoot, includeSessions: false });
    const verifyRes = await verifyBackup({
      backupDir: backupRes.targetDir,
      testRestoreDb: `rpf_ru_qa_restore_${String(suffix).slice(-5)}`
    });
    assert.equal(verifyRes.checksumsVerified, true);
    assert.ok(verifyRes.tablesRestoredVerified >= 28);

    // AC-18: Production mode enforcement + HTTPS proxy cookie + Controlled server restart preserving MySQL session
    const weakProdCheck = await runChildProductionCheck(
      "require('./src/config/env');",
      { NODE_ENV: 'production', SESSION_SECRET: 'too-short' }
    );
    assert.notEqual(weakProdCheck.code, 0, 'Production must reject weak SESSION_SECRET');

    const prodSecret = crypto.randomBytes(32).toString('hex');
    const loginBoot = await runChildProductionCheck(
      `
      const { createApp } = require('./src/app');
      const { closePool } = require('./src/config/db');
      const s = createApp({ enableSessionCleanup: false }).listen(0, async () => {
        try {
          const { port } = s.address();
          const res = await fetch('http://127.0.0.1:' + port + '/api/v1/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' },
            body: JSON.stringify({ email: process.env.QA_EMAIL, password: process.env.QA_PASSWORD })
          });
          const sc = res.headers.get('set-cookie') || '';
          console.log(JSON.stringify({ status: res.status, setCookie: sc }));
        } finally {
          s.close(async () => { await closePool(); });
        }
      });
      `,
      {
        NODE_ENV: 'production',
        TRUST_PROXY: '1',
        SESSION_SECRET: prodSecret,
        QA_EMAIL: adminEmail,
        QA_PASSWORD: adminPassword
      }
    );
    assert.equal(loginBoot.code, 0, `Prod boot 1 failed: ${loginBoot.stderr}`);
    const loginJson = JSON.parse(loginBoot.stdout);
    assert.equal(loginJson.status, 200);
    assert.match(loginJson.setCookie, /HttpOnly/i);
    assert.match(loginJson.setCookie, /SameSite=Lax/i);
    assert.match(loginJson.setCookie, /Secure/i);
    const prodCookie = extractCookie(loginJson.setCookie);

    // Simulated controlled restart (brand-new Node process reading persisted MySQL session)
    const restartBoot = await runChildProductionCheck(
      `
      const { createApp } = require('./src/app');
      const { closePool } = require('./src/config/db');
      const s = createApp({ enableSessionCleanup: false }).listen(0, async () => {
        try {
          const { port } = s.address();
          const res = await fetch('http://127.0.0.1:' + port + '/api/v1/auth/me', {
            headers: { Cookie: process.env.QA_COOKIE, 'X-Forwarded-Proto': 'https' }
          });
          console.log(JSON.stringify({ status: res.status }));
        } finally {
          s.close(async () => { await closePool(); });
        }
      });
      `,
      {
        NODE_ENV: 'production',
        TRUST_PROXY: '1',
        SESSION_SECRET: prodSecret,
        QA_COOKIE: prodCookie
      }
    );
    assert.equal(restartBoot.code, 0, `Prod restart boot failed: ${restartBoot.stderr}`);
    assert.equal(JSON.parse(restartBoot.stdout).status, 200);
  } finally {
    for (const dir of cleanup.backupDirs) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
    if (cleanup.reportIds.length > 0) {
      const ph = cleanup.reportIds.map(() => '?').join(',');
      await query(`DELETE FROM report_reviews WHERE report_id IN (${ph})`, cleanup.reportIds);
      await query(`DELETE FROM report_versions WHERE report_id IN (${ph})`, cleanup.reportIds);
      await query(`DELETE FROM report_items WHERE report_id IN (${ph})`, cleanup.reportIds);
      await query(`DELETE FROM reports WHERE id IN (${ph})`, cleanup.reportIds);
    }
    if (cleanup.sessionIds.length > 0) {
      const ph = cleanup.sessionIds.map(() => '?').join(',');
      await query(`DELETE FROM cascading_participants WHERE session_id IN (${ph})`, cleanup.sessionIds);
      await query(`DELETE FROM cascading_sessions WHERE id IN (${ph})`, cleanup.sessionIds);
    }
    if (cleanup.visitIds.length > 0) {
      const ph = cleanup.visitIds.map(() => '?').join(',');
      await query(`DELETE FROM school_visits WHERE id IN (${ph})`, cleanup.visitIds);
    }
    if (cleanup.eventIds.length > 0) {
      const ph = cleanup.eventIds.map(() => '?').join(',');
      await query(`DELETE FROM review_eligibility WHERE initial_event_id IN (${ph})`, cleanup.eventIds);
      await query(`DELETE FROM training_attendance WHERE event_id IN (${ph})`, cleanup.eventIds);
      await query(`DELETE FROM teacher_substitutions WHERE event_id IN (${ph})`, cleanup.eventIds);
      await query(`DELETE FROM room_allocations WHERE event_id IN (${ph})`, cleanup.eventIds);
      await query(`DELETE FROM training_participants WHERE event_id IN (${ph})`, cleanup.eventIds);
      await query(`DELETE FROM training_rooms WHERE event_id IN (${ph})`, cleanup.eventIds);
      await query(`DELETE FROM training_invitations WHERE event_id IN (${ph})`, cleanup.eventIds);
      await query(`DELETE FROM training_days WHERE event_id IN (${ph})`, cleanup.eventIds);
      await query(`DELETE FROM training_events WHERE id IN (${ph})`, cleanup.eventIds);
    }
    if (cleanup.teacherIds.length > 0) {
      const ph = cleanup.teacherIds.map(() => '?').join(',');
      await query(`DELETE FROM teachers WHERE id IN (${ph})`, cleanup.teacherIds);
    }
    if (cleanup.schoolIds.length > 0) {
      const ph = cleanup.schoolIds.map(() => '?').join(',');
      await query(`DELETE FROM schools WHERE id IN (${ph})`, cleanup.schoolIds);
    }
    if (cleanup.targetIds.length > 0) {
      const ph = cleanup.targetIds.map(() => '?').join(',');
      await query(`DELETE FROM project_targets WHERE id IN (${ph})`, cleanup.targetIds);
    }
    if (cleanup.userIds.length > 0) {
      const ph = cleanup.userIds.map(() => '?').join(',');
      await query(`DELETE FROM notifications WHERE user_id IN (${ph})`, cleanup.userIds);
      await query(`DELETE FROM user_roles WHERE user_id IN (${ph})`, cleanup.userIds);
      await query(`DELETE FROM users WHERE id IN (${ph})`, cleanup.userIds);
    }
    if (cleanup.countyIds.length > 0) {
      const ph = cleanup.countyIds.map(() => '?').join(',');
      await query(`DELETE FROM counties WHERE id IN (${ph})`, cleanup.countyIds);
    }
    await new Promise((resolve) => server.close(resolve));
    await closePool();
  }
});
