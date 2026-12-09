const express = require('express');
const { requireAuth, requirePermission } = require('../../middleware/auth');
const { parsePositiveInt } = require('../../middleware/validate');
const { asyncHandler, sendSuccess } = require('../../utils/apiResponse');
const notificationsService = require('./notifications.service');

const router = express.Router();

router.get(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    const result = await notificationsService.listUserNotifications({
      userId: req.user.id,
      queryParams: req.query
    });
    return sendSuccess(
      res,
      { items: result.items, unread_count: result.unread_count },
      result.meta
    );
  })
);

router.patch(
  '/:id/read',
  requireAuth,
  asyncHandler(async (req, res) => {
    const notificationId = parsePositiveInt(req.params.id, 'notificationId');
    const updated = await notificationsService.markNotificationRead({
      notificationId,
      userId: req.user.id
    });
    return sendSuccess(res, updated);
  })
);

router.post(
  '/read-all',
  requireAuth,
  asyncHandler(async (req, res) => {
    const result = await notificationsService.markAllNotificationsRead({
      userId: req.user.id
    });
    return sendSuccess(res, result);
  })
);

router.post(
  '/run-reminders',
  requireAuth,
  requirePermission('settings:manage'),
  asyncHandler(async (req, res) => {
    const pendingDays =
      req.body?.pending_report_days !== undefined ? Number(req.body.pending_report_days) : 3;
    const summary = await notificationsService.runOverdueReminders({
      pendingReportDays: pendingDays,
      actorUserId: req.user.id,
      ipAddress: req.ip
    });
    return sendSuccess(res, summary);
  })
);

module.exports = router;
