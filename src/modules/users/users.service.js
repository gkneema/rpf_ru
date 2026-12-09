const { query, withTransaction } = require('../../config/db');
const { AppError } = require('../../utils/apiResponse');
const { parsePagination } = require('../../utils/dates');
const { hashPassword } = require('../auth/auth.service');
const { recordAudit } = require('../audit/audit.service');

const VALID_SCOPE_TYPES = new Set(['global', 'county', 'event']);

async function validateRoleAssignments(conn, roleAssignments) {
  if (!Array.isArray(roleAssignments)) return [];
  const normalized = [];
  const roleIds = [];

  for (const assignment of roleAssignments) {
    const roleId = Number(assignment?.role_id);
    if (!Number.isInteger(roleId) || roleId <= 0) {
      throw new AppError(422, 'INVALID_ROLE', 'Each role assignment must include a valid positive role_id.');
    }
    const countyId =
      assignment.county_id !== undefined && assignment.county_id !== null && assignment.county_id !== ''
        ? Number(assignment.county_id)
        : null;
    const eventId =
      assignment.event_id !== undefined && assignment.event_id !== null && assignment.event_id !== ''
        ? Number(assignment.event_id)
        : null;

    if (countyId !== null && (!Number.isInteger(countyId) || countyId <= 0)) {
      throw new AppError(422, 'INVALID_COUNTY', 'county_id must be a positive integer.');
    }
    if (eventId !== null && (!Number.isInteger(eventId) || eventId <= 0)) {
      throw new AppError(422, 'INVALID_EVENT', 'event_id must be a positive integer.');
    }

    roleIds.push(roleId);
    normalized.push({ roleId, countyId, eventId });
  }

  if (roleIds.length > 0) {
    const uniqueRoleIds = [...new Set(roleIds)];
    const placeholders = uniqueRoleIds.map(() => '?').join(',');
    const [validRows] = await conn.execute(
      `SELECT id, code FROM roles WHERE id IN (${placeholders})`,
      uniqueRoleIds
    );
    if (validRows.length !== uniqueRoleIds.length) {
      throw new AppError(422, 'INVALID_ROLE', 'One or more specified role_id values do not exist.');
    }
  }

  return normalized;
}

async function ensureAnotherActiveSaExists(conn, excludedUserId) {
  const [rows] = await conn.execute(
    `SELECT COUNT(DISTINCT u.id) AS cnt
     FROM users u
     INNER JOIN user_roles ur ON ur.user_id = u.id AND ur.is_active = 1
     INNER JOIN roles r ON r.id = ur.role_id
     WHERE u.is_active = 1 AND r.code = 'super_admin' AND u.id <> ?`,
    [excludedUserId]
  );
  if (Number(rows[0]?.cnt || 0) === 0) {
    throw new AppError(409, 'LAST_ADMIN_PROTECTED', 'Cannot deactivate or demote the last active SA account.');
  }
}

async function listRoles() {
  return query('SELECT id, code, name, description FROM roles ORDER BY id ASC');
}

async function listUsers({ queryParams = {} } = {}) {
  const { page, limit, offset } = parsePagination(queryParams);
  const where = ['1=1'];
  const params = [];

  if (queryParams.search) {
    where.push('(u.full_name LIKE ? OR u.email LIKE ?)');
    const term = `%${String(queryParams.search).trim()}%`;
    params.push(term, term);
  }
  if (queryParams.isActive !== undefined && queryParams.isActive !== '') {
    where.push('u.is_active = ?');
    params.push(queryParams.isActive === 'true' || queryParams.isActive === '1' ? 1 : 0);
  }

  const whereSql = where.join(' AND ');
  const countRows = await query(`SELECT COUNT(*) AS total FROM users u WHERE ${whereSql}`, params);
  const total = Number(countRows[0]?.total || 0);

  const users = await query(
    `SELECT u.id, u.full_name, u.email, u.phone, u.scope_type, u.is_active, u.last_login_at, u.created_at
     FROM users u
     WHERE ${whereSql}
     ORDER BY u.id DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  if (users.length > 0) {
    const ids = users.map((u) => u.id);
    const placeholders = ids.map(() => '?').join(',');
    const assignments = await query(
      `SELECT ur.id, ur.user_id, ur.role_id, r.code AS role_code, r.name AS role_name,
              ur.county_id, ur.event_id, ur.is_active
       FROM user_roles ur
       INNER JOIN roles r ON r.id = ur.role_id
       WHERE ur.user_id IN (${placeholders}) AND ur.is_active = 1`,
      ids
    );
    const byUser = new Map();
    for (const a of assignments) {
      if (!byUser.has(a.user_id)) byUser.set(a.user_id, []);
      byUser.get(a.user_id).push(a);
    }
    for (const u of users) {
      u.roles = byUser.get(u.id) || [];
    }
  }

  return { items: users, meta: { page, limit, total } };
}

async function createUser({ data, actorUserId, ipAddress }) {
  const email = String(data.email || '').trim().toLowerCase();
  const fullName = String(data.full_name || '').trim();
  const scopeType = data.scope_type || 'county';

  if (!VALID_SCOPE_TYPES.has(scopeType)) {
    throw new AppError(422, 'INVALID_SCOPE_TYPE', 'scope_type must be global, county, or event.');
  }

  const passwordHash = await hashPassword(data.password);

  return withTransaction(async (conn) => {
    const roleAssignments = await validateRoleAssignments(conn, data.roles || []);

    const [existing] = await conn.execute('SELECT id FROM users WHERE email = ? LIMIT 1', [email]);
    if (existing.length > 0) {
      throw new AppError(409, 'DUPLICATE_EMAIL', 'A user with that email already exists.');
    }

    const [insertRes] = await conn.execute(
      `INSERT INTO users (full_name, email, password_hash, phone, scope_type, is_active, session_version)
       VALUES (?, ?, ?, ?, ?, 1, 1)`,
      [fullName, email, passwordHash, data.phone || null, scopeType]
    );
    const newUserId = insertRes.insertId;

    for (const assignment of roleAssignments) {
      await conn.execute(
        `INSERT INTO user_roles (user_id, role_id, county_id, event_id, is_active)
         VALUES (?, ?, ?, ?, 1)`,
        [newUserId, assignment.roleId, assignment.countyId, assignment.eventId]
      );
    }

    await recordAudit({
      actorUserId,
      action: 'user.created',
      entityType: 'user',
      entityId: newUserId,
      summary: { email, scopeType, roleCount: roleAssignments.length },
      ipAddress,
      conn
    });

    return { id: newUserId, full_name: fullName, email, scope_type: scopeType, is_active: 1 };
  });
}

async function updateUser({ userId, data, actorUserId, ipAddress }) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      'SELECT id, full_name, email, phone, scope_type, is_active FROM users WHERE id = ? LIMIT 1 FOR UPDATE',
      [userId]
    );
    const current = rows[0];
    if (!current) {
      throw new AppError(404, 'USER_NOT_FOUND', 'User not found.');
    }

    const nextFullName = data.full_name !== undefined ? String(data.full_name).trim() : current.full_name;
    const nextPhone = data.phone !== undefined ? (data.phone || null) : current.phone;
    const nextScope = data.scope_type !== undefined ? data.scope_type : current.scope_type;
    const nextActive = data.is_active !== undefined ? (data.is_active ? 1 : 0) : current.is_active;

    if (!VALID_SCOPE_TYPES.has(nextScope)) {
      throw new AppError(422, 'INVALID_SCOPE_TYPE', 'scope_type must be global, county, or event.');
    }
    if (Number(userId) === Number(actorUserId) && nextActive === 0) {
      throw new AppError(409, 'SELF_DEACTIVATION_BLOCKED', 'You cannot deactivate your own active account.');
    }

    const [currentSaRows] = await conn.execute(
      `SELECT 1 FROM user_roles ur
       INNER JOIN roles r ON r.id = ur.role_id
       WHERE ur.user_id = ? AND ur.is_active = 1 AND r.code = 'super_admin' LIMIT 1`,
      [userId]
    );
    const wasSa = currentSaRows.length > 0;

    let validatedRoles = null;
    if (Array.isArray(data.roles)) {
      validatedRoles = await validateRoleAssignments(conn, data.roles);
      if (wasSa) {
        const [saRoleRows] = await conn.execute("SELECT id FROM roles WHERE code = 'super_admin' LIMIT 1");
        const saRoleId = saRoleRows[0]?.id;
        const stillHasSa = validatedRoles.some((r) => r.roleId === Number(saRoleId));
        if (!stillHasSa) {
          await ensureAnotherActiveSaExists(conn, userId);
        }
      }
    }

    if (wasSa && nextActive === 0) {
      await ensureAnotherActiveSaExists(conn, userId);
    }

    const shouldInvalidateSessions = nextActive !== current.is_active || validatedRoles !== null || nextScope !== current.scope_type;
    await conn.execute(
      `UPDATE users
       SET full_name = ?, phone = ?, scope_type = ?, is_active = ?,
           session_version = session_version + ?
       WHERE id = ?`,
      [nextFullName, nextPhone, nextScope, nextActive, shouldInvalidateSessions ? 1 : 0, userId]
    );

    if (validatedRoles !== null) {
      await conn.execute('UPDATE user_roles SET is_active = 0 WHERE user_id = ?', [userId]);
      for (const assignment of validatedRoles) {
        await conn.execute(
          `INSERT INTO user_roles (user_id, role_id, county_id, event_id, is_active)
           VALUES (?, ?, ?, ?, 1)`,
          [userId, assignment.roleId, assignment.countyId, assignment.eventId]
        );
      }
    }

    await recordAudit({
      actorUserId,
      action: nextActive === 0 && current.is_active === 1 ? 'user.deactivated' : 'user.updated',
      entityType: 'user',
      entityId: userId,
      summary: {
        before: { scope_type: current.scope_type, is_active: current.is_active },
        after: { scope_type: nextScope, is_active: nextActive }
      },
      ipAddress,
      conn
    });

    return {
      id: Number(userId),
      full_name: nextFullName,
      email: current.email,
      phone: nextPhone,
      scope_type: nextScope,
      is_active: nextActive
    };
  });
}

module.exports = {
  listRoles,
  listUsers,
  createUser,
  updateUser
};
