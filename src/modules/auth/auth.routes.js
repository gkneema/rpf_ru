const express = require('express');
const rateLimit = require('express-rate-limit');
const config = require('../../config/env');
const { requireAuth } = require('../../middleware/auth');
const { establishAuthenticatedSession } = require('../../middleware/csrf');
const { requireFields } = require('../../middleware/validate');
const { asyncHandler, sendSuccess } = require('../../utils/apiResponse');
const { recordAudit } = require('../audit/audit.service');
const authService = require('./auth.service');

const router = express.Router();

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: config.nodeEnv === 'test' ? 100 : 20,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => {
    res.status(429).json({
      success: false,
      error: {
        code: 'RATE_LIMITED',
        message: 'Too many login attempts from this IP. Please try again later.',
        details: []
      }
    });
  }
});

router.get('/csrf', (req, res) => {
  return sendSuccess(res, { csrfToken: req.session?.csrfToken || null });
});

router.post(
  '/login',
  loginLimiter,
  requireFields(['email', 'password']),
  asyncHandler(async (req, res) => {
    const user = await authService.authenticateUser({
      email: req.body.email,
      password: req.body.password,
      ipAddress: req.ip
    });

    const csrfToken = await establishAuthenticatedSession(req, user.id, user.sessionVersion);

    return sendSuccess(res, {
      user,
      csrfToken
    });
  })
);

router.post(
  '/logout',
  requireAuth,
  asyncHandler(async (req, res) => {
    const actorUserId = req.user.id;
    await recordAudit({
      actorUserId,
      action: 'auth.logout',
      entityType: 'user',
      entityId: actorUserId,
      ipAddress: req.ip
    });

    await new Promise((resolve) => {
      req.session.destroy(() => resolve());
    });
    res.clearCookie(config.session.cookieName);
    return sendSuccess(res, { loggedOut: true });
  })
);

router.get('/me', requireAuth, (req, res) => {
  return sendSuccess(res, {
    id: req.user.id,
    fullName: req.user.fullName,
    email: req.user.email,
    scopeType: req.user.scopeType,
    isGlobalScope: req.user.isGlobalScope,
    roles: req.user.roles,
    roleNames: req.user.roleNames,
    permissions: Array.from(req.user.permissions),
    countyIds: req.user.countyIds,
    eventIds: req.user.eventIds
  });
});

router.post(
  '/change-password',
  requireAuth,
  requireFields(['currentPassword', 'newPassword']),
  asyncHandler(async (req, res) => {
    await authService.changeUserPassword({
      userId: req.user.id,
      currentPassword: req.body.currentPassword,
      newPassword: req.body.newPassword,
      ipAddress: req.ip
    });
    return sendSuccess(res, { updated: true });
  })
);

router.post(
  '/forgot-password',
  requireFields(['email']),
  asyncHandler(async (req, res) => {
    await authService.requestPasswordReset({
      email: req.body.email,
      ipAddress: req.ip
    });
    return sendSuccess(res, {
      message: 'If an active account exists for that email, reset instructions have been issued.'
    });
  })
);

router.post(
  '/reset-password',
  requireFields(['token', 'newPassword']),
  asyncHandler(async (req, res) => {
    await authService.resetPasswordWithToken({
      token: req.body.token,
      newPassword: req.body.newPassword,
      ipAddress: req.ip
    });
    return sendSuccess(res, { reset: true });
  })
);

module.exports = router;
