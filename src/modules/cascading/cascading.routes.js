const express = require('express');
const {
  requireAuth,
  requirePermission,
  getAllowedCountyIds
} = require('../../middleware/auth');
const { requireFields, parsePositiveInt } = require('../../middleware/validate');
const { asyncHandler, sendSuccess } = require('../../utils/apiResponse');
const cascadingService = require('./cascading.service');

const router = express.Router();

router.get(
  '/',
  requireAuth,
  requirePermission(['cascading:view', 'cascading:write']),
  asyncHandler(async (req, res) => {
    const result = await cascadingService.listCascadingSessions({
      queryParams: req.query,
      allowedCountyIds: getAllowedCountyIds(req.user)
    });
    return sendSuccess(res, { items: result.items, summary: result.summary }, result.meta);
  })
);

router.post(
  '/',
  requireAuth,
  requirePermission('cascading:write'),
  requireFields(['conducting_teacher_id', 'topics_covered']),
  asyncHandler(async (req, res) => {
    const created = await cascadingService.createCascadingSession({
      data: req.body,
      user: req.user,
      allowedCountyIds: getAllowedCountyIds(req.user),
      ipAddress: req.ip
    });
    return sendSuccess(res, created, undefined, 201);
  })
);

router.get(
  '/:id',
  requireAuth,
  requirePermission(['cascading:view', 'cascading:write']),
  asyncHandler(async (req, res) => {
    const sessionId = parsePositiveInt(req.params.id, 'sessionId');
    const detail = await cascadingService.getCascadingSessionById(sessionId, {
      allowedCountyIds: getAllowedCountyIds(req.user)
    });
    return sendSuccess(res, detail);
  })
);

router.patch(
  '/:id',
  requireAuth,
  requirePermission('cascading:write'),
  asyncHandler(async (req, res) => {
    const sessionId = parsePositiveInt(req.params.id, 'sessionId');
    const updated = await cascadingService.updateCascadingSession({
      sessionId,
      data: req.body,
      user: req.user,
      allowedCountyIds: getAllowedCountyIds(req.user),
      ipAddress: req.ip
    });
    return sendSuccess(res, updated);
  })
);

router.post(
  '/:id/participants',
  requireAuth,
  requirePermission('cascading:write'),
  asyncHandler(async (req, res) => {
    const sessionId = parsePositiveInt(req.params.id, 'sessionId');
    const result = await cascadingService.addCascadingRecipients({
      sessionId,
      data: req.body,
      user: req.user,
      allowedCountyIds: getAllowedCountyIds(req.user),
      ipAddress: req.ip
    });
    return sendSuccess(res, result, undefined, 201);
  })
);

router.delete(
  '/:id/participants/:participantId',
  requireAuth,
  requirePermission('cascading:write'),
  asyncHandler(async (req, res) => {
    const sessionId = parsePositiveInt(req.params.id, 'sessionId');
    const participantId = parsePositiveInt(req.params.participantId, 'participantId');
    const result = await cascadingService.removeCascadingRecipient({
      sessionId,
      participantId,
      user: req.user,
      allowedCountyIds: getAllowedCountyIds(req.user),
      ipAddress: req.ip
    });
    return sendSuccess(res, result);
  })
);

module.exports = router;
