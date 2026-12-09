const express = require('express');
const {
  requireAuth,
  requirePermission,
  getAllowedCountyIds
} = require('../../middleware/auth');
const { requireFields, parsePositiveInt } = require('../../middleware/validate');
const { asyncHandler, sendSuccess } = require('../../utils/apiResponse');
const targetsService = require('./targets.service');

const router = express.Router();

router.get(
  '/',
  requireAuth,
  requirePermission(['targets:view', 'targets:manage']),
  asyncHandler(async (req, res) => {
    const items = await targetsService.listTargets({
      queryParams: req.query,
      allowedCountyIds: getAllowedCountyIds(req.user)
    });
    return sendSuccess(res, items);
  })
);

router.post(
  '/',
  requireAuth,
  requirePermission('targets:manage'),
  requireFields(['indicator_code']),
  asyncHandler(async (req, res) => {
    const created = await targetsService.createTarget({
      data: req.body,
      actorUserId: req.user.id,
      ipAddress: req.ip
    });
    return sendSuccess(res, created, undefined, 201);
  })
);

router.patch(
  '/:id',
  requireAuth,
  requirePermission('targets:manage'),
  asyncHandler(async (req, res) => {
    const targetId = parsePositiveInt(req.params.id, 'targetId');
    const updated = await targetsService.updateTarget({
      targetId,
      data: req.body,
      actorUserId: req.user.id,
      ipAddress: req.ip
    });
    return sendSuccess(res, updated);
  })
);

module.exports = router;
