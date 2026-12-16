const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { getPool, query, closePool } = require('../src/config/db');
const { runMigrations } = require('../database/migrate');
const { seed: seedRolesPermissions } = require('../database/seeds/001_roles_permissions');

function extractCookie(setCookieHeader) {
  if (!setCookieHeader) return '';
  return setCookieHeader.split(';')[0];
}

test('Security hardening, compression, session_version invalidation, and UI motion/mobile checks', async () => {
  await runMigrations();
  await seedRolesPermissions(getPool());

  const app = createApp({ enableSessionCleanup: false });
  const server = app.listen(0);
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const createdEmails = [];

  try {
    // 1. Security headers, strict CSP, no x-powered-by, and no-store on API
    const healthRes = await fetch(`${baseUrl}/api/v1/health`, {
      headers: { 'Accept-Encoding': 'gzip' }
    });
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('x-powered-by'), null);
    assert.match(healthRes.headers.get('cache-control') || '', /no-store/);
    assert.match(healthRes.headers.get('permissions-policy') || '', /camera=\(\)/);
    const csp = healthRes.headers.get('content-security-policy') || '';
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /style-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);

    // 2. HTTP Parameter Pollution rejected cleanly
    const hppRes = await fetch(`${baseUrl}/api/v1/health?foo=1&foo=2`);
    assert.equal(hppRes.status, 400);
    const hppBody = await hppRes.json();
    assert.equal(hppBody.error.code, 'INVALID_QUERY_PARAM');

    // 3. Static asset serving & ETag cache header
    const motionRes = await fetch(`${baseUrl}/public/js/app-motion.js`);
    assert.equal(motionRes.status, 200);
    assert.ok(motionRes.headers.get('etag'));

    // 4. Sign in as SA
    const adminEmail = (process.env.SEED_ADMIN_EMAIL || 'admin@grantme.local').trim().toLowerCase();
    const adminPassword = process.env.SEED_ADMIN_PASSWORD || 'ChangeMe123!';

    const adminLogin = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: adminEmail, password: adminPassword })
    });
    assert.equal(adminLogin.status, 200);
    const adminCookie = extractCookie(adminLogin.headers.get('set-cookie'));
    const adminCsrf = (await adminLogin.json()).data.csrfToken;

    const meRes = await fetch(`${baseUrl}/api/v1/auth/me`, { headers: { Cookie: adminCookie } });
    const adminId = (await meRes.json()).data.id;

    // 5. Reject weak passwords, nonexistent role_id, and invalid actorUserId
    const weakUserRes = await fetch(`${baseUrl}/api/v1/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'x-csrf-token': adminCsrf },
      body: JSON.stringify({
        full_name: 'Weak Pass User',
        email: `weak-${Date.now()}@example.test`,
        password: 'short',
        scope_type: 'county',
        roles: []
      })
    });
    assert.equal(weakUserRes.status, 422);
    assert.equal((await weakUserRes.json()).error.code, 'WEAK_PASSWORD');

    const badRoleRes = await fetch(`${baseUrl}/api/v1/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'x-csrf-token': adminCsrf },
      body: JSON.stringify({
        full_name: 'Bad Role User',
        email: `badrole-${Date.now()}@example.test`,
        password: 'ValidPassword123',
        scope_type: 'county',
        roles: [{ role_id: 999999 }]
      })
    });
    assert.equal(badRoleRes.status, 422);
    assert.equal((await badRoleRes.json()).error.code, 'INVALID_ROLE');

    const badAuditRes = await fetch(`${baseUrl}/api/v1/audit-logs?actorUserId=notanumber`, {
      headers: { Cookie: adminCookie }
    });
    assert.equal(badAuditRes.status, 422);

    // 6. Self-deactivation blocked
    const selfDeactivateRes = await fetch(`${baseUrl}/api/v1/users/${adminId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'x-csrf-token': adminCsrf },
      body: JSON.stringify({ is_active: false })
    });
    assert.equal(selfDeactivateRes.status, 409);
    assert.equal((await selfDeactivateRes.json()).error.code, 'SELF_DEACTIVATION_BLOCKED');

    // 7. Changing password bumps session_version and immediately invalidates other device sessions
    const rolesRes = await fetch(`${baseUrl}/api/v1/users/roles`, { headers: { Cookie: adminCookie } });
    const viewerRole = (await rolesRes.json()).data.find((r) => r.code === 'read_only_viewer');
    const secEmail = `sec-${Date.now()}@example.test`;
    createdEmails.push(secEmail);

    const createSec = await fetch(`${baseUrl}/api/v1/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie, 'x-csrf-token': adminCsrf },
      body: JSON.stringify({
        full_name: 'Session Test User',
        email: secEmail,
        password: 'InitialPass123!',
        scope_type: 'county',
        roles: [{ role_id: viewerRole.id, county_id: 1 }]
      })
    });
    assert.equal(createSec.status, 201);

    // Log in twice (simulating 2 devices)
    const dev1 = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: secEmail, password: 'InitialPass123!' })
    });
    const dev1Cookie = extractCookie(dev1.headers.get('set-cookie'));

    const dev2 = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: secEmail, password: 'InitialPass123!' })
    });
    const dev2Cookie = extractCookie(dev2.headers.get('set-cookie'));
    const dev2Csrf = (await dev2.json()).data.csrfToken;

    // Device 2 changes password
    const chgRes = await fetch(`${baseUrl}/api/v1/auth/change-password`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: dev2Cookie, 'x-csrf-token': dev2Csrf },
      body: JSON.stringify({ currentPassword: 'InitialPass123!', newPassword: 'RotatedPass456!' })
    });
    assert.equal(chgRes.status, 200);

    // Device 1 session is immediately invalidated via session_version mismatch
    const dev1Check = await fetch(`${baseUrl}/api/v1/auth/me`, { headers: { Cookie: dev1Cookie } });
    assert.equal(dev1Check.status, 401);

    // 8. Dashboard HTML includes mobile drawer, animations, counters, charts, and no-store
    const dashRes = await fetch(`${baseUrl}/dashboard`, { headers: { Cookie: adminCookie } });
    assert.equal(dashRes.status, 200);
    assert.match(dashRes.headers.get('cache-control') || '', /no-store/);
    const dashHtml = await dashRes.text();
    assert.match(dashHtml, /id="nav-toggle"/);
    assert.match(dashHtml, /class="nav-group-trigger"/);
    assert.match(dashHtml, /class="user-avatar"/);
    assert.match(dashHtml, /data-count-to="/);
    assert.match(dashHtml, /data-progress-pct="/);
    assert.match(dashHtml, /data-ring-pct="/);
    assert.match(dashHtml, /class="kpi-card reveal"/);
    assert.match(dashHtml, /\/public\/js\/app-motion\.js/);
  } finally {
    for (const email of createdEmails) {
      await query('DELETE FROM audit_logs WHERE actor_user_id IN (SELECT id FROM users WHERE email = ?)', [email]);
      await query('DELETE FROM users WHERE email = ?', [email]);
    }
    await new Promise((resolve) => server.close(resolve));
    await closePool();
  }
});
