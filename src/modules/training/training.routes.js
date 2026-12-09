const express = require('express');
const { requireAuth, requirePermission } = require('../../middleware/auth');
const { requireFields, parsePositiveInt } = require('../../middleware/validate');
const { asyncHandler, sendSuccess } = require('../../utils/apiResponse');
const trainingService = require('./training.service');

const router = express.Router();

router.get(
  '/',
  requireAuth,
  requirePermission(['training:view', 'training:write']),
  asyncHandler(async (req, res) => {
    const result = await trainingService.listTrainingEvents({
      queryParams: req.query,
      user: req.user
    });
    return sendSuccess(res, result.items, result.meta);
  })
);

router.post(
  '/',
  requireAuth,
  requirePermission('training:write'),
  requireFields(['event_type', 'county_id', 'title', 'venue', 'start_date']),
  asyncHandler(async (req, res) => {
    const created = await trainingService.createTrainingEvent({
      data: req.body,
      user: req.user,
      ipAddress: req.ip
    });
    return sendSuccess(res, created, undefined, 201);
  })
);

router.get(
  '/:id',
  requireAuth,
  requirePermission(['training:view', 'training:write']),
  asyncHandler(async (req, res) => {
    const eventId = parsePositiveInt(req.params.id, 'eventId');
    const detail = await trainingService.getTrainingEventById(eventId, { user: req.user });
    return sendSuccess(res, detail);
  })
);

router.patch(
  '/:id',
  requireAuth,
  requirePermission('training:write'),
  asyncHandler(async (req, res) => {
    const eventId = parsePositiveInt(req.params.id, 'eventId');
    const updated = await trainingService.updateTrainingEvent({
      eventId,
      data: req.body,
      user: req.user,
      ipAddress: req.ip
    });
    return sendSuccess(res, updated);
  })
);

router.post(
  '/:id/invitations',
  requireAuth,
  requirePermission('training:write'),
  asyncHandler(async (req, res) => {
    const eventId = parsePositiveInt(req.params.id, 'eventId');
    const result = await trainingService.addInvitations({
      eventId,
      data: req.body,
      user: req.user,
      ipAddress: req.ip
    });
    return sendSuccess(res, result, undefined, 201);
  })
);

router.patch(
  '/:id/invitations/:invitationId',
  requireAuth,
  requirePermission('training:write'),
  asyncHandler(async (req, res) => {
    const eventId = parsePositiveInt(req.params.id, 'eventId');
    const invitationId = parsePositiveInt(req.params.invitationId, 'invitationId');
    const updated = await trainingService.updateInvitation({
      eventId,
      invitationId,
      data: req.body,
      user: req.user,
      ipAddress: req.ip
    });
    return sendSuccess(res, updated);
  })
);

module.exports = router;
