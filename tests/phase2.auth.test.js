const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { getPool, query, closePool } = require('../src/config/db');
const { runMigrations } = require('../database/migrate');
const { seed: seedRolesPermissions } = require('../database/seeds/001_roles_permissions');
const { sanitizeSummary } = require('../src/modules/audit/audit.service');
const authService = require('../src/modules/auth/auth.service');
const { requireScope } = require('../src/middleware/auth');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return setCookieHeader.split(';')[0];
}

test('sanitizeSummary redacts credentials and tokens recursively', () => {
  const cleaned = sanitizeSummary({
    email: 'a@b.com',
    password: 'secret',
    nested: { token_hash: 'abc', keep: 'ok' }
  });
  assert.equal(cleaned.email, 'a@b.com');
  assert.equal(cleaned.password, '[REDACTED]');
  assert.equal(cleaned.nested.token_hash, '[REDACTED]');
  assert.equal(cleaned.nested.keep, 'ok');
});

test('requireScope enforces county isolation on non-global users', async () => {
  const scopeMw = requireScope({ getCountyId: (req) => req.params.countyId });
  const countyUser = { id: 9, isGlobalScope: false, scopeType: 'county', countyIds: [1], eventIds: [] };

  let passErr = null;
  await scopeMw({ user: countyUser, params: { countyId: '1' } }, {}, (err) => {
    passErr = err || null;
  });
  assert.equal(passErr, null);

  let denyErr = null;
  await scopeMw({ user: countyUser, params: { countyId: '2' } }, {}, (err) => {
    denyErr = err || null;
  });
  assert.equal(denyErr.statusCode, 403);
  assert.equal(denyErr.code, 'SCOPE_FORBIDDEN');
});

test('Phase 2 Auth, MySQL Session, CSRF, RBAC, Lockout, Reset, and Audit integration', async () => {
  await runMigrations();
  await seedRolesPermissions(getPool());

  const app = createApp({ enableSessionCleanup: false });
  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const suffix = Date.now();
  const createdEmails = [];

  try {
    // 1. Unauthenticated access rejected
    const unauthApi = await fetch(`${baseUrl}/api/v1/auth/me`);
    assert.equal(unauthApi.status, 401);

    const unauthPage = await fetch(`${baseUrl}/dashboard`, { redirect: 'manual' });
    assert.equal(unauthPage.status, 302);
    assert.equal(unauthPage.headers.get('location'), '/login');

    // 2. Super Admin login persists MySQL session & bcrypt hash
    const adminEmail = (process.env.SEED_ADMIN_EMAIL || 'admin@grantme.local').trim().toLowerCase();
    const adminPassword = process.env.SEED_ADMIN_PASSWORD || 'ChangeMe123!';
    const adminLoginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: adminEmail, password: adminPassword })
    });
    assert.equal(adminLoginRes.status, 200);
    const adminCookie = extractCookie(adminLoginRes.headers.get('set-cookie'));
    assert.ok(adminCookie.includes('grant_me.sid='));
    const loginBody = await adminLoginRes.json();
    const csrfToken = loginBody.data.csrfToken;
    assert.ok(csrfToken && csrfToken.length >= 32);

    const sessionRows = await query('SELECT COUNT(*) AS cnt FROM sessions');
    assert.ok(Number(sessionRows[0].cnt) >= 1);

    const adminDbRows = await query('SELECT password_hash FROM users WHERE email = ?', [adminEmail]);
    assert.match(adminDbRows[0].password_hash, /^\$2[aby]\$/);

    // 3. CSRF enforcement on authenticated state changes
    const rolesRes = await fetch(`${baseUrl}/api/v1/users/roles`, {
      headers: { Cookie: adminCookie }
    });
    assert.equal(rolesRes.status, 200);
    const rolesBody = await rolesRes.json();
    const masterTrainerRole = rolesBody.data.find((r) => r.code === 'master_trainer');
    assert.ok(masterTrainerRole);

    const mtEmail = `mt-${suffix}@example.test`;
    createdEmails.push(mtEmail);

    const noCsrfRes = await fetch(`${baseUrl}/api/v1/users`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie
      },
      body: JSON.stringify({
        full_name: 'County One Trainer',
        email: mtEmail,
        password: 'Password123!',
        scope_type: 'county',
        roles: [{ role_id: masterTrainerRole.id, county_id: 1 }]
      })
    });
    assert.equal(noCsrfRes.status, 403);
    const noCsrfBody = await noCsrfRes.json();
    assert.equal(noCsrfBody.error.code, 'CSRF_INVALID');

    const createMtRes = await fetch(`${baseUrl}/api/v1/users`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'x-csrf-token': csrfToken
      },
      body: JSON.stringify({
        full_name: 'County One Trainer',
        email: mtEmail,
        password: 'Password123!',
        scope_type: 'county',
        roles: [{ role_id: masterTrainerRole.id, county_id: 1 }]
      })
    });
    assert.equal(createMtRes.status, 201);
    const createdMt = (await createMtRes.json()).data;

    // 4. Master Trainer login & RBAC denial on admin/audit endpoints
    const mtLoginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: mtEmail, password: 'Password123!' })
    });
    assert.equal(mtLoginRes.status, 200);
    const mtCookie = extractCookie(mtLoginRes.headers.get('set-cookie'));

    const mtMeRes = await fetch(`${baseUrl}/api/v1/auth/me`, { headers: { Cookie: mtCookie } });
    assert.equal(mtMeRes.status, 200);
    const mtMeBody = await mtMeRes.json();
    assert.deepEqual(mtMeBody.data.countyIds, [1]);
    assert.equal(mtMeBody.data.isGlobalScope, false);

    const mtForbiddenUsers = await fetch(`${baseUrl}/api/v1/users`, { headers: { Cookie: mtCookie } });
    assert.equal(mtForbiddenUsers.status, 403);

    const mtForbiddenAudit = await fetch(`${baseUrl}/api/v1/audit-logs`, { headers: { Cookie: mtCookie } });
    assert.equal(mtForbiddenAudit.status, 403);

    // 5. Account lockout after repeated failed logins + token reset flow
    for (let i = 0; i < 4; i += 1) {
      const badRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: mtEmail, password: 'WrongPassword!' })
      });
      assert.equal(badRes.status, 401);
    }
    const lockedRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: mtEmail, password: 'WrongPassword!' })
    });
    assert.equal(lockedRes.status, 429);

    let capturedToken = null;
    await authService.requestPasswordReset({
      email: mtEmail,
      ipAddress: '127.0.0.1',
      onTokenGenerated: ({ token }) => {
        capturedToken = token;
      }
    });
    assert.ok(capturedToken);

    const resetRes = await fetch(`${baseUrl}/api/v1/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: capturedToken, newPassword: 'NewPassword456!' })
    });
    assert.equal(resetRes.status, 200);

    // Token cannot be reused
    const reuseRes = await fetch(`${baseUrl}/api/v1/auth/reset-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: capturedToken, newPassword: 'AnotherPassword789!' })
    });
    assert.equal(reuseRes.status, 400);

    // 6. Soft deactivation invalidates existing sessions & blocks new login
    const deactivateRes = await fetch(`${baseUrl}/api/v1/users/${createdMt.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Cookie: adminCookie,
        'x-csrf-token': csrfToken
      },
      body: JSON.stringify({ is_active: false })
    });
    assert.equal(deactivateRes.status, 200);

    const staleMtRes = await fetch(`${baseUrl}/api/v1/auth/me`, { headers: { Cookie: mtCookie } });
    assert.equal(staleMtRes.status, 401);

    const inactiveLoginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: mtEmail, password: 'NewPassword456!' })
    });
    assert.equal(inactiveLoginRes.status, 403);

    // 7. Audit logs contain lifecycle events
    const auditRes = await fetch(`${baseUrl}/api/v1/audit-logs?action=user.deactivated`, {
      headers: { Cookie: adminCookie }
    });
    assert.equal(auditRes.status, 200);
    const auditBody = await auditRes.json();
    assert.ok(auditBody.data.some((row) => String(row.entity_id) === String(createdMt.id)));

    // 8. Browser SSR HTML routes (/login, /dashboard, /admin/users, /admin/audit-logs) + form CSRF
    const loginPageRes = await fetch(`${baseUrl}/login`);
    assert.equal(loginPageRes.status, 200);
    const loginHtml = await loginPageRes.text();
    const csrfMatch = loginHtml.match(/name="_csrf" value="([a-f0-9]+)"/);
    assert.ok(csrfMatch && csrfMatch[1]);
    const anonCookie = extractCookie(loginPageRes.headers.get('set-cookie'));

    const badFormLogin = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: anonCookie },
      body: `email=${encodeURIComponent(adminEmail)}&password=${encodeURIComponent(adminPassword)}`
    });
    assert.equal(badFormLogin.status, 403);

    const goodFormLogin = await fetch(`${baseUrl}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: anonCookie },
      body: `_csrf=${csrfMatch[1]}&email=${encodeURIComponent(adminEmail)}&password=${encodeURIComponent(adminPassword)}`
    });
    assert.equal(goodFormLogin.status, 302);
    assert.equal(goodFormLogin.headers.get('location'), '/dashboard');
    const browserCookie = extractCookie(goodFormLogin.headers.get('set-cookie'));

    const dashRes = await fetch(`${baseUrl}/dashboard`, { headers: { Cookie: browserCookie } });
    assert.equal(dashRes.status, 200);
    const dashHtml = await dashRes.text();
    assert.match(dashHtml, /RU RPF/);
    assert.match(dashHtml, /Welcome, SA/);
    assert.match(dashHtml, /Authenticated Workspace/);

    const usersPageRes = await fetch(`${baseUrl}/admin/users`, { headers: { Cookie: browserCookie } });
    assert.equal(usersPageRes.status, 200);
    assert.match(await usersPageRes.text(), /Users &amp; Role Assignments/);

    const auditPageRes = await fetch(`${baseUrl}/admin/audit-logs`, { headers: { Cookie: browserCookie } });
    assert.equal(auditPageRes.status, 200);
    assert.match(await auditPageRes.text(), /Audit Trail Logs/);
  } finally {
    for (const email of createdEmails) {
      await query('DELETE FROM audit_logs WHERE actor_user_id IN (SELECT id FROM users WHERE email = ?)', [email]);
      await query('DELETE FROM users WHERE email = ?', [email]);
    }
    await new Promise((resolve) => server.close(resolve));
    await closePool();
  }
});
