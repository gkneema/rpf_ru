const crypto = require('node:crypto');
const bcrypt = require('bcryptjs');
const config = require('../../config/env');
const { query, withTransaction } = require('../../config/db');
const { AppError } = require('../../utils/apiResponse');
const { toMysqlUtcDatetime } = require('../../utils/dates');
const { recordAudit } = require('../audit/audit.service');

const BCRYPT_ROUNDS = 12;
const DUMMY_BCRYPT_HASH = '$2a$12$R9h/cIPz0gi.URNNX3kh2OPST9/PgBkqquzi.Ss7KIUgO2t0jWMUW';

function hashPassword(password) {
  if (
    typeof password !== 'string' ||
    password.length < 10 ||
    !/[a-z]/.test(password) ||
    !/[A-Z]/.test(password) ||
    !/\d/.test(password)
  ) {
    throw new AppError(
      422,
      'WEAK_PASSWORD',
      'Password must be at least 10 characters and include uppercase, lowercase, and a number.'
    );
  }
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}

function hashResetToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

async function authenticateUser({ email, password, ipAddress }) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const rows = await query(
    `SELECT id, full_name, email, password_hash, scope_type, is_active, session_version,
            failed_login_attempts, locked_until
     FROM users
     WHERE email = ?
     LIMIT 1`,
    [normalizedEmail]
  );

  const user = rows[0];
  if (!user) {
    // Perform dummy bcrypt work to mitigate user-enumeration timing side channels
    await bcrypt.compare(String(password || ''), DUMMY_BCRYPT_HASH);
    await recordAudit({
      actorUserId: null,
      action: 'auth.login_failed',
      entityType: 'user',
      summary: { email: normalizedEmail, reason: 'unknown_user' },
      ipAddress
    });
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
  }

  if (!user.is_active) {
    await recordAudit({
      actorUserId: user.id,
      action: 'auth.login_failed',
      entityType: 'user',
      entityId: user.id,
      summary: { reason: 'inactive_account' },
      ipAddress
    });
    throw new AppError(403, 'ACCOUNT_INACTIVE', 'Your user account is inactive.');
  }

  if (user.locked_until) {
    const lockedUntil = new Date(`${toMysqlUtcDatetime(user.locked_until).replace(' ', 'T')}Z`);
    if (lockedUntil.getTime() > Date.now()) {
      throw new AppError(429, 'ACCOUNT_LOCKED', 'Account temporarily locked due to repeated failed login attempts.');
    }
  }

  const passwordMatches = await bcrypt.compare(String(password || ''), user.password_hash);
  if (!passwordMatches) {
    const nextAttempts = Number(user.failed_login_attempts || 0) + 1;
    const shouldLock = nextAttempts >= config.session.maxLoginAttempts;
    const lockedUntil = shouldLock
      ? toMysqlUtcDatetime(new Date(Date.now() + config.session.lockMinutes * 60 * 1000))
      : null;

    await query(
      `UPDATE users SET failed_login_attempts = ?, locked_until = ? WHERE id = ?`,
      [nextAttempts, lockedUntil, user.id]
    );
    await recordAudit({
      actorUserId: user.id,
      action: 'auth.login_failed',
      entityType: 'user',
      entityId: user.id,
      summary: { attempts: nextAttempts, locked: shouldLock },
      ipAddress
    });

    if (shouldLock) {
      throw new AppError(429, 'ACCOUNT_LOCKED', 'Account temporarily locked due to repeated failed login attempts.');
    }
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password.');
  }

  const nowUtc = toMysqlUtcDatetime();
  await query(
    `UPDATE users
     SET failed_login_attempts = 0, locked_until = NULL, last_login_at = ?
     WHERE id = ?`,
    [nowUtc, user.id]
  );

  await recordAudit({
    actorUserId: user.id,
    action: 'auth.login_success',
    entityType: 'user',
    entityId: user.id,
    ipAddress
  });

  return {
    id: Number(user.id),
    fullName: user.full_name,
    email: user.email,
    scopeType: user.scope_type,
    sessionVersion: Number(user.session_version || 1)
  };
}

async function changeUserPassword({ userId, currentPassword, newPassword, ipAddress }) {
  const rows = await query('SELECT id, password_hash FROM users WHERE id = ? LIMIT 1', [userId]);
  const user = rows[0];
  if (!user) {
    throw new AppError(404, 'USER_NOT_FOUND', 'User account not found.');
  }

  const ok = await bcrypt.compare(String(currentPassword || ''), user.password_hash);
  if (!ok) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Current password is incorrect.');
  }

  const nextHash = await hashPassword(newPassword);
  await query(
    'UPDATE users SET password_hash = ?, session_version = session_version + 1, updated_at = ? WHERE id = ?',
    [nextHash, toMysqlUtcDatetime(), userId]
  );

  await recordAudit({
    actorUserId: userId,
    action: 'auth.password_changed',
    entityType: 'user',
    entityId: userId,
    ipAddress
  });
}

async function requestPasswordReset({ email, ipAddress, onTokenGenerated = null }) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const rows = await query('SELECT id, email, is_active FROM users WHERE email = ? LIMIT 1', [normalizedEmail]);
  const user = rows[0];

  if (!user || !user.is_active) {
    return { dispatched: true };
  }

  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashResetToken(rawToken);
  const nowUtc = toMysqlUtcDatetime();
  const expiresAt = toMysqlUtcDatetime(new Date(Date.now() + 60 * 60 * 1000));

  await query(
    'UPDATE user_password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL',
    [nowUtc, user.id]
  );

  await query(
    `INSERT INTO user_password_resets (user_id, token_hash, expires_at, created_at)
     VALUES (?, ?, ?, ?)`,
    [user.id, tokenHash, expiresAt, nowUtc]
  );

  await recordAudit({
    actorUserId: user.id,
    action: 'auth.password_reset_requested',
    entityType: 'user',
    entityId: user.id,
    ipAddress
  });

  if (typeof onTokenGenerated === 'function') {
    await onTokenGenerated({ email: user.email, token: rawToken, expiresAt });
  }

  return { dispatched: true };
}

async function resetPasswordWithToken({ token, newPassword, ipAddress }) {
  const tokenHash = hashResetToken(token);
  const nextHash = await hashPassword(newPassword);
  const nowUtc = toMysqlUtcDatetime();

  const userId = await withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      `SELECT id, user_id, expires_at, used_at
       FROM user_password_resets
       WHERE token_hash = ?
       LIMIT 1
       FOR UPDATE`,
      [tokenHash]
    );
    const resetRow = rows[0];
    if (!resetRow || resetRow.used_at !== null) {
      throw new AppError(400, 'INVALID_RESET_TOKEN', 'Password reset token is invalid or already used.');
    }

    const expiresAt = new Date(`${toMysqlUtcDatetime(resetRow.expires_at).replace(' ', 'T')}Z`);
    if (expiresAt.getTime() <= Date.now()) {
      throw new AppError(400, 'EXPIRED_RESET_TOKEN', 'Password reset token has expired.');
    }

    await conn.execute(
      `UPDATE users
       SET password_hash = ?, session_version = session_version + 1, failed_login_attempts = 0, locked_until = NULL, updated_at = ?
       WHERE id = ?`,
      [nextHash, nowUtc, resetRow.user_id]
    );

    await conn.execute('UPDATE user_password_resets SET used_at = ? WHERE id = ?', [nowUtc, resetRow.id]);

    await recordAudit({
      actorUserId: resetRow.user_id,
      action: 'auth.password_reset_completed',
      entityType: 'user',
      entityId: resetRow.user_id,
      ipAddress,
      conn
    });

    return Number(resetRow.user_id);
  });

  return { userId };
}

module.exports = {
  hashPassword,
  authenticateUser,
  changeUserPassword,
  requestPasswordReset,
  resetPasswordWithToken
};
