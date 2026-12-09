const express = require('express');
const rateLimit = require('express-rate-limit');
const config = require('../../config/env');
const { requireAuth, requirePermission, getAllowedCountyIds } = require('../../middleware/auth');
const { establishAuthenticatedSession } = require('../../middleware/csrf');
const { formatNairobi } = require('../../utils/dates');
const { asyncHandler } = require('../../utils/apiResponse');
const authService = require('./auth.service');
const usersService = require('../users/users.service');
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
    title: 'Sign In · Grant M&E System',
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
      await establishAuthenticatedSession(req, user.id);
      return res.redirect('/dashboard');
    } catch (err) {
      return res.status(err.statusCode || 401).render('login', {
        title: 'Sign In · Grant M&E System',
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

router.get('/dashboard', requireAuth, (req, res) => {
  return res.render('dashboard', {
    title: 'Dashboard · Grant M&E System',
    timezone: config.timezone,
    nowNairobi: formatNairobi(new Date())
  });
});

router.get(
  '/admin/users',
  requireAuth,
  requirePermission('users:manage'),
  asyncHandler(async (req, res) => {
    const [usersResult, roles] = await Promise.all([
      usersService.listUsers({ queryParams: req.query }),
      usersService.listRoles()
    ]);
    return res.render('admin_users', {
      title: 'Users & Roles · Grant M&E System',
      users: usersResult.items,
      meta: usersResult.meta,
      roles,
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
      title: 'Audit Logs · Grant M&E System',
      logs: result.items,
      meta: result.meta,
      filters: req.query,
      formatNairobi
    });
  })
);

module.exports = router;
