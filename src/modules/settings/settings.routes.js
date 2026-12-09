const express = require('express');
const { requireAuth, requirePermission } = require('../../middleware/auth');
const { requireFields, parsePositiveInt } = require('../../middleware/validate');
const { asyncHandler, sendSuccess } = require('../../utils/apiResponse');
const settingsService = require('./settings.service');

const router = express.Router();

router.get(
  '/',
  requireAuth,
  requirePermission('settings:manage'),
  asyncHandler(async (_req, res) => {
    const items = await settingsService.listSettings();
    return sendSuccess(res, items);
  })
);

router.get(
  '/school-categories',
  requireAuth,
  requirePermission(['settings:manage', 'counties:view', 'targets:view', 'schools:view']),
  asyncHandler(async (req, res) => {
    const includeInactive = req.query.includeInactive === 'true' || req.query.includeInactive === '1';
    const items = await settingsService.listSchoolCategories({ includeInactive });
    return sendSuccess(res, items);
  })
);

router.post(
  '/school-categories',
  requireAuth,
  requirePermission('settings:manage'),
  requireFields(['code', 'name']),
  asyncHandler(async (req, res) => {
    const created = await settingsService.createSchoolCategory({
      data: req.body,
      actorUserId: req.user.id,
      ipAddress: req.ip
    });
    return sendSuccess(res, created, undefined, 201);
  })
);

router.patch(
  '/school-categories/:id',
  requireAuth,
  requirePermission('settings:manage'),
  asyncHandler(async (req, res) => {
    const categoryId = parsePositiveInt(req.params.id, 'categoryId');
    const updated = await settingsService.updateSchoolCategory({
      categoryId,
      data: req.body,
      actorUserId: req.user.id,
      ipAddress: req.ip
    });
    return sendSuccess(res, updated);
  })
);

router.patch(
  '/:key',
  requireAuth,
  requirePermission('settings:manage'),
  requireFields(['setting_value']),
  asyncHandler(async (req, res) => {
    const updated = await settingsService.updateSetting({
      settingKey: req.params.key,
      data: req.body,
      actorUserId: req.user.id,
      ipAddress: req.ip
    });
    return sendSuccess(res, updated);
  })
);

module.exports = router;
