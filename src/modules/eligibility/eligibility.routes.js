const express = require('express');
const { requireAuth, requirePermission } = require('../../middleware/auth');
const { requireFields, parsePositiveInt } = require('../../middleware/validate');
const { asyncHandler, sendSuccess } = require('../../utils/apiResponse');
const eligibilityService = require('./eligibility.service');

const router = express.Router();

router.get(
  '/events/:eventId',
  requireAuth,
  requirePermission(['eligibility:view', 'eligibility:override']),
  asyncHandler(async (req, res) => {
    const eventId = parsePositiveInt(req.params.eventId, 'eventId');
    const refresh = req.query.refresh !== 'false' && req.query.refresh !== '0';
    const data = await eligibilityService.getEventEligibilityList(eventId, {
      user: req.user,
      refresh
    });
    return sendSuccess(res, data);
  })
);

router.post(
  '/events/:eventId/overrides',
  requireAuth,
  requirePermission('eligibility:override'),
  requireFields(['teacher_id']),
  asyncHandler(async (req, res) => {
    const eventId = parsePositiveInt(req.params.eventId, 'eventId');
    const result = await eligibilityService.setEligibilityOverride({
      eventId,
      data: req.body,
      user: req.user,
      ipAddress: req.ip
    });
    return sendSuccess(res, result, undefined, 201);
  })
);

router.post(
  '/review-events/:reviewEventId/invite-eligible',
  requireAuth,
  requirePermission('training:write'),
  asyncHandler(async (req, res) => {
    const reviewEventId = parsePositiveInt(req.params.reviewEventId, 'reviewEventId');
    const result = await eligibilityService.inviteAllEligibleToReviewEvent({
      reviewEventId,
      user: req.user,
      ipAddress: req.ip
    });
    return sendSuccess(res, result, undefined, 201);
  })
);

module.exports = router;
