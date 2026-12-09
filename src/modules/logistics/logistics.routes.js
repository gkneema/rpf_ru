const express = require('express');
const { requireAuth, requirePermission } = require('../../middleware/auth');
const { requireFields, parsePositiveInt } = require('../../middleware/validate');
const { asyncHandler, sendSuccess } = require('../../utils/apiResponse');
const logisticsService = require('./logistics.service');

const router = express.Router();

router.get(
  '/events/:eventId',
  requireAuth,
  requirePermission(['logistics:manage', 'training:view', 'training:write']),
  asyncHandler(async (req, res) => {
    const eventId = parsePositiveInt(req.params.eventId, 'eventId');
    const summary = await logisticsService.getEventLogisticsSummary(eventId, { user: req.user });
    return sendSuccess(res, summary);
  })
);

router.post(
  '/events/:eventId/rooms',
  requireAuth,
  requirePermission('logistics:manage'),
  requireFields(['room_name', 'capacity']),
  asyncHandler(async (req, res) => {
    const eventId = parsePositiveInt(req.params.eventId, 'eventId');
    const room = await logisticsService.createRoom({
      eventId,
      data: req.body,
      user: req.user,
      ipAddress: req.ip
    });
    return sendSuccess(res, room, undefined, 201);
  })
);

router.patch(
  '/events/:eventId/rooms/:roomId',
  requireAuth,
  requirePermission('logistics:manage'),
  asyncHandler(async (req, res) => {
    const eventId = parsePositiveInt(req.params.eventId, 'eventId');
    const roomId = parsePositiveInt(req.params.roomId, 'roomId');
    const updated = await logisticsService.updateRoom({
      eventId,
      roomId,
      data: req.body,
      user: req.user,
      ipAddress: req.ip
    });
    return sendSuccess(res, updated);
  })
);

router.post(
  '/events/:eventId/check-in',
  requireAuth,
  requirePermission('logistics:manage'),
  asyncHandler(async (req, res) => {
    const eventId = parsePositiveInt(req.params.eventId, 'eventId');
    const participant = await logisticsService.checkInParticipant({
      eventId,
      data: req.body,
      user: req.user,
      ipAddress: req.ip
    });
    return sendSuccess(res, participant, undefined, 201);
  })
);

router.post(
  '/events/:eventId/substitutions',
  requireAuth,
  requirePermission('logistics:manage'),
  requireFields(['invitation_id', 'substitute_teacher_id', 'reason']),
  asyncHandler(async (req, res) => {
    const eventId = parsePositiveInt(req.params.eventId, 'eventId');
    const sub = await logisticsService.recordSubstitution({
      eventId,
      data: req.body,
      user: req.user,
      ipAddress: req.ip
    });
    return sendSuccess(res, sub, undefined, 201);
  })
);

router.post(
  '/events/:eventId/participants/:participantId/transfer',
  requireAuth,
  requirePermission('logistics:manage'),
  requireFields(['target_room_id']),
  asyncHandler(async (req, res) => {
    const eventId = parsePositiveInt(req.params.eventId, 'eventId');
    const participantId = parsePositiveInt(req.params.participantId, 'participantId');
    const result = await logisticsService.transferParticipantRoom({
      eventId,
      participantId,
      data: req.body,
      user: req.user,
      ipAddress: req.ip
    });
    return sendSuccess(res, result);
  })
);

module.exports = router;
