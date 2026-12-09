const { query } = require('../../config/db');
const { toMysqlUtcDatetime, parsePagination } = require('../../utils/dates');

const SENSITIVE_KEYS = new Set([
  'password',
  'passwordHash',
  'password_hash',
  'token',
  'tokenHash',
  'token_hash',
  'sessionSecret',
  'csrfToken'
]);

/**
 * Recursively strips sensitive credentials before writing audit summaries.
 */
function sanitizeSummary(value) {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return value.map(sanitizeSummary);
  if (typeof value === 'object') {
    const cleaned = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEYS.has(k)) {
        cleaned[k] = '[REDACTED]';
      } else {
        cleaned[k] = sanitizeSummary(v);
      }
    }
    return cleaned;
  }
  return value;
}

/**
 * Records an immutable audit trail entry. Accepts optional transaction connection.
 */
async function recordAudit({
  actorUserId = null,
  action,
  entityType,
  entityId = null,
  summary = null,
  ipAddress = null,
  conn = null
}) {
  const sanitized = summary ? JSON.stringify(sanitizeSummary(summary)) : null;
  const nowUtc = toMysqlUtcDatetime();
  const sql = `
    INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, summary_json, ip_address, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `;
  const params = [
    actorUserId || null,
    action,
    entityType,
    entityId !== null && entityId !== undefined ? String(entityId) : null,
    sanitized,
    ipAddress || null,
    nowUtc
  ];

  if (conn) {
    await conn.execute(sql, params);
  } else {
    await query(sql, params);
  }
}

/**
 * Queries audit logs with filtering and pagination.
 */
async function listAuditLogs({ queryParams = {}, allowedCountyIds = null }) {
  const { page, limit, offset } = parsePagination(queryParams);
  const where = ['1=1'];
  const params = [];

  if (queryParams.entityType) {
    where.push('al.entity_type = ?');
    params.push(String(queryParams.entityType));
  }
  if (queryParams.action) {
    where.push('al.action LIKE ?');
    params.push(`%${String(queryParams.action)}%`);
  }
  if (queryParams.actorUserId !== undefined && queryParams.actorUserId !== '') {
    const actorId = Number(queryParams.actorUserId);
    if (!Number.isInteger(actorId) || actorId <= 0) {
      const { AppError } = require('../../utils/apiResponse');
      throw new AppError(422, 'INVALID_IDENTIFIER', 'actorUserId must be a positive integer.');
    }
    where.push('al.actor_user_id = ?');
    params.push(actorId);
  }

  // If caller is county-scoped, restrict to logs acted by users assigned to those counties
  if (Array.isArray(allowedCountyIds)) {
    if (allowedCountyIds.length === 0) {
      return { items: [], meta: { page, limit, total: 0 } };
    }
    const placeholders = allowedCountyIds.map(() => '?').join(',');
    where.push(
      `EXISTS (
        SELECT 1 FROM user_roles ur
        WHERE ur.user_id = al.actor_user_id AND ur.is_active = 1 AND ur.county_id IN (${placeholders})
      )`
    );
    params.push(...allowedCountyIds);
  }

  const whereSql = where.join(' AND ');
  const countRows = await query(
    `SELECT COUNT(*) AS total FROM audit_logs al WHERE ${whereSql}`,
    params
  );
  const total = Number(countRows[0]?.total || 0);

  const items = await query(
    `SELECT al.id, al.actor_user_id, u.full_name AS actor_name, u.email AS actor_email,
            al.action, al.entity_type, al.entity_id, al.summary_json, al.ip_address, al.created_at
     FROM audit_logs al
     LEFT JOIN users u ON u.id = al.actor_user_id
     WHERE ${whereSql}
     ORDER BY al.created_at DESC, al.id DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  return { items, meta: { page, limit, total } };
}

module.exports = {
  sanitizeSummary,
  recordAudit,
  listAuditLogs
};
