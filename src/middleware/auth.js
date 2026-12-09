const { query } = require('../config/db');
const { AppError } = require('../utils/apiResponse');

/**
 * Loads active user profile, role codes, permission codes, and county/event scope
 * from the database on each request so deactivations and role edits take effect immediately.
 */
async function attachAuthContext(req, res, next) {
  res.locals.currentUser = null;
  res.locals.userPermissions = new Set();
  res.locals.unreadNotifications = 0;

  const userId = req.session?.userId;
  if (!userId) return next();

  try {
    const userRows = await query(
      `SELECT id, full_name, email, phone, scope_type, is_active, session_version
       FROM users WHERE id = ? LIMIT 1`,
      [userId]
    );
    const user = userRows[0];

    const sessionVersionMatches =
      user &&
      Number(req.session.sessionVersion || 1) === Number(user.session_version || 1);

    if (!user || !user.is_active || !sessionVersionMatches) {
      req.session.destroy(() => {});
      return next();
    }

    const [roleRows, unreadRows] = await Promise.all([
      query(
        `SELECT ur.role_id, r.code AS role_code, r.name AS role_name, ur.county_id, ur.event_id
         FROM user_roles ur
         INNER JOIN roles r ON r.id = ur.role_id
         WHERE ur.user_id = ? AND ur.is_active = 1`,
        [user.id]
      ),
      query('SELECT COUNT(*) AS cnt FROM notifications WHERE user_id = ? AND is_read = 0', [user.id]).catch(
        () => [{ cnt: 0 }]
      )
    ]);

    const roleIds = [...new Set(roleRows.map((r) => r.role_id))];
    const permissions = new Set();
    if (roleIds.length > 0) {
      const placeholders = roleIds.map(() => '?').join(',');
      const permRows = await query(
        `SELECT DISTINCT p.code
         FROM role_permissions rp
         INNER JOIN permissions p ON p.id = rp.permission_id
         WHERE rp.role_id IN (${placeholders})`,
        roleIds
      );
      for (const row of permRows) {
        permissions.add(row.code);
      }
    }

    const countyIds = [...new Set(roleRows.map((r) => r.county_id).filter((id) => id !== null))];
    const eventIds = [...new Set(roleRows.map((r) => r.event_id).filter((id) => id !== null))];
    const roleCodes = [...new Set(roleRows.map((r) => r.role_code))];
    const isGlobalScope =
      user.scope_type === 'global' ||
      roleCodes.includes('super_admin') ||
      roleCodes.includes('overall_supervisor');

    req.user = {
      id: Number(user.id),
      fullName: user.full_name,
      email: user.email,
      scopeType: user.scope_type,
      isGlobalScope,
      roles: roleCodes,
      roleNames: [...new Set(roleRows.map((r) => r.role_name))],
      permissions,
      countyIds: countyIds.map(Number),
      eventIds: eventIds.map(Number)
    };

    res.locals.currentUser = req.user;
    res.locals.userPermissions = permissions;
    res.locals.unreadNotifications = Number(unreadRows[0]?.cnt || 0);
    return next();
  } catch (err) {
    return next(err);
  }
}

/**
 * Requires an authenticated session.
 */
function requireAuth(req, res, next) {
  if (req.user) return next();
  if (req.originalUrl.startsWith('/api/')) {
    return next(new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.'));
  }
  return res.redirect('/login');
}

/**
 * Requires at least one of the listed permission codes.
 * @param {string|string[]} required
 */
function requirePermission(required) {
  const list = Array.isArray(required) ? required : [required];
  return (req, _res, next) => {
    if (!req.user) {
      return next(new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.'));
    }
    const allowed = list.some((code) => req.user.permissions.has(code));
    if (!allowed) {
      return next(new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action.'));
    }
    return next();
  };
}

/**
 * Enforces county or event scoping on resource-specific requests.
 * Global-scope users (e.g., Super Admin, Overall Project Supervisor, global M&E) bypass county filtering.
 */
function requireScope({ getCountyId = null, getEventId = null } = {}) {
  return async (req, _res, next) => {
    if (!req.user) {
      return next(new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.'));
    }
    if (req.user.isGlobalScope) return next();

    try {
      if (typeof getCountyId === 'function') {
        const countyId = await getCountyId(req);
        if (countyId !== null && countyId !== undefined) {
          if (!req.user.countyIds.includes(Number(countyId))) {
            return next(new AppError(403, 'SCOPE_FORBIDDEN', 'Access denied for the requested county.'));
          }
        }
      }
      if (typeof getEventId === 'function') {
        const eventId = await getEventId(req);
        if (eventId !== null && eventId !== undefined) {
          const hasExplicitEvent = req.user.eventIds.includes(Number(eventId));
          const hasCountyAccess = typeof getCountyId === 'function' && req.user.scopeType === 'county';
          if (!hasExplicitEvent && !hasCountyAccess) {
            return next(new AppError(403, 'SCOPE_FORBIDDEN', 'Access denied for the requested event.'));
          }
        }
      }
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

/**
 * Helper returning allowed county IDs (null means global unrestricted access).
 */
function getAllowedCountyIds(user) {
  if (!user) return [];
  if (user.isGlobalScope) return null;
  return user.countyIds;
}

module.exports = {
  attachAuthContext,
  requireAuth,
  requirePermission,
  requireScope,
  getAllowedCountyIds
};
