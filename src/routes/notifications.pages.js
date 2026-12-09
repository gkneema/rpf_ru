const express = require('express');
const { requireAuth } = require('../middleware/auth');
const { formatNairobi } = require('../utils/dates');
const { asyncHandler } = require('../utils/apiResponse');
const notificationsService = require('../modules/notifications/notifications.service');

const router = express.Router();

router.get(
  '/notifications',
  requireAuth,
  asyncHandler(async (req, res) => {
    const unreadOnly = req.query.unreadOnly === 'true' || req.query.unreadOnly === '1';
    const result = await notificationsService.listUserNotifications({
      userId: req.user.id,
      queryParams: req.query
    });

    return res.render('notifications', {
      title: 'Notifications & Alerts · RU RPF',
      notifications: result.items,
      unreadCount: result.unread_count,
      meta: result.meta,
      unreadOnly,
      canRunReminders: req.user.permissions.has('settings:manage'),
      formatNairobi
    });
  })
);

module.exports = router;
