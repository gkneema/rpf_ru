const express = require('express');
const rateLimit = require('express-rate-limit');
const config = require('../../config/env');
const { query } = require('../../config/db');
const { requireAuth, requirePermission, getAllowedCountyIds } = require('../../middleware/auth');
const { establishAuthenticatedSession } = require('../../middleware/csrf');
const { formatNairobi } = require('../../utils/dates');
const { asyncHandler } = require('../../utils/apiResponse');
const authService = require('./auth.service');
const usersService = require('../users/users.service');
const countiesService = require('../counties/counties.service');
const schoolsService = require('../schools/schools.service');
const teachersService = require('../teachers/teachers.service');
const settingsService = require('../settings/settings.service');
const dashboardService = require('../dashboard/dashboard.service');
const { listAuditLogs, recordAudit } = require('../audit/audit.service');

const router = express.Router();

const pageLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: config.nodeEnv === 'test' ? 100 : 20,
  standardHeaders: true,
  legacyHeaders: false
});

router.get('/login', (req, res) => {
  if (req.user) {
    return res.redirect('/dashboard');
  }
  return res.render('login', {
    title: 'Sign In · RU RPF',
    errorMessage: null,
    email: ''
  });
});

router.post(
  '/login',
  pageLoginLimiter,
  asyncHandler(async (req, res) => {
    const email = String(req.body.email || '').trim();
    const password = String(req.body.password || '');
    try {
      const user = await authService.authenticateUser({
        email,
        password,
        ipAddress: req.ip
      });
      await establishAuthenticatedSession(req, user.id, user.sessionVersion);
      return res.redirect('/dashboard');
    } catch (err) {
      return res.status(err.statusCode || 401).render('login', {
        title: 'Sign In · RU RPF',
        errorMessage: err.message,
        email
      });
    }
  })
);

router.post(
  '/logout',
  requireAuth,
  asyncHandler(async (req, res) => {
    await recordAudit({
      actorUserId: req.user.id,
      action: 'auth.logout',
      entityType: 'user',
      entityId: req.user.id,
      ipAddress: req.ip
    });
    await new Promise((resolve) => {
      req.session.destroy(() => resolve());
    });
    res.clearCookie(config.session.cookieName);
    return res.redirect('/login');
  })
);

router.get(
  '/dashboard',
  requireAuth,
  asyncHandler(async (req, res) => {
    const allowedCountyIds = getAllowedCountyIds(req.user);
    const canOfficial = req.user.permissions.has('dashboard:view');
    const canProvisional = req.user.permissions.has('dashboard:view_provisional');
    const defaultMode = canOfficial ? 'official' : 'provisional';

    const [userStats, auditStats, counties, categories, targetStats] = await Promise.all([
      query('SELECT COUNT(*) AS total_users, SUM(is_active = 1) AS active_users FROM users'),
      query('SELECT COUNT(*) AS total_events FROM audit_logs'),
      countiesService.listCounties({ allowedCountyIds, includeInactive: false }),
      settingsService.listSchoolCategories({ includeInactive: false }),
      query('SELECT COUNT(*) AS active_targets FROM project_targets WHERE is_active = 1')
    ]);

    const [schoolsRes, teachersRes] = await Promise.all([
      schoolsService.listSchools({ queryParams: { limit: 1 }, allowedCountyIds }),
      teachersService.listTeachers({ queryParams: { limit: 1 }, allowedCountyIds })
    ]);

    const analytics =
      canOfficial || canProvisional
        ? await dashboardService.getDashboardSummary({
            queryParams: { mode: defaultMode },
            user: req.user,
            allowedCountyIds
          })
        : null;

    return res.render('dashboard', {
      title: 'Dashboard · RU RPF',
      timezone: config.timezone,
      nowNairobi: formatNairobi(new Date()),
      counties,
      categories,
      analytics,
      canOfficial,
      canProvisional,
      defaultMode,
      stats: {
        activeUsers: Number(userStats[0]?.active_users || 0),
        totalUsers: Number(userStats[0]?.total_users || 0),
        auditEvents: Number(auditStats[0]?.total_events || 0),
        activeCounties: counties.length,
        assignedCounties: counties.filter((c) => c.active_trainer_id).length,
        activeSchools: Number(schoolsRes.meta?.total || 0),
        activeTeachers: Number(teachersRes.meta?.total || 0),
        activeTargets: Number(targetStats[0]?.active_targets || 0),
        permissionsCount: req.user.permissions.size
      }
    });
  })
);

router.get(
  '/admin/users',
  requireAuth,
  requirePermission('users:manage'),
  asyncHandler(async (req, res) => {
    const [usersResult, roles, counties] = await Promise.all([
      usersService.listUsers({ queryParams: req.query }),
      usersService.listRoles(),
      countiesService.listCounties({ allowedCountyIds: null, includeInactive: false })
    ]);
    return res.render('admin_users', {
      title: 'Users & Roles · RU RPF',
      users: usersResult.items,
      meta: usersResult.meta,
      roles,
      counties,
      formatNairobi
    });
  })
);

router.get(
  '/admin/audit-logs',
  requireAuth,
  requirePermission('audit:view'),
  asyncHandler(async (req, res) => {
    const result = await listAuditLogs({
      queryParams: req.query,
      allowedCountyIds: getAllowedCountyIds(req.user)
    });
    return res.render('audit_logs', {
      title: 'Audit Logs · RU RPF',
      logs: result.items,
      meta: result.meta,
      filters: req.query,
      formatNairobi
    });
  })
);

module.exports = router;
