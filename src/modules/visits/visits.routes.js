const express = require('express');
const {
  requireAuth,
  requirePermission,
  getAllowedCountyIds
} = require('../../middleware/auth');
const { requireFields, parsePositiveInt } = require('../../middleware/validate');
const { asyncHandler, sendSuccess } = require('../../utils/apiResponse');
const visitsService = require('./visits.service');

const router = express.Router();

router.get(
  '/',
  requireAuth,
  requirePermission(['visits:view', 'visits:write', 'visits:exception']),
  asyncHandler(async (req, res) => {
    const result = await visitsService.listVisits({
      queryParams: req.query,
      allowedCountyIds: getAllowedCountyIds(req.user)
    });
    return sendSuccess(res, result.items, result.meta);
  })
);

router.post(
  '/',
  requireAuth,
  requirePermission(['visits:write', 'visits:exception']),
  requireFields(['school_id', 'purpose']),
  asyncHandler(async (req, res) => {
    const created = await visitsService.createVisit({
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
  requirePermission(['visits:view', 'visits:write', 'visits:exception']),
  asyncHandler(async (req, res) => {
    const visitId = parsePositiveInt(req.params.id, 'visitId');
    const detail = await visitsService.getVisitById(visitId, {
      allowedCountyIds: getAllowedCountyIds(req.user)
    });
    return sendSuccess(res, detail);
  })
);

router.patch(
  '/:id',
  requireAuth,
  requirePermission(['visits:write', 'visits:exception']),
  asyncHandler(async (req, res) => {
    const visitId = parsePositiveInt(req.params.id, 'visitId');
    const updated = await visitsService.updateVisit({
      visitId,
      data: req.body,
      user: req.user,
      allowedCountyIds: getAllowedCountyIds(req.user),
      ipAddress: req.ip
    });
    return sendSuccess(res, updated);
  })
);

router.post(
  '/:id/follow-ups',
  requireAuth,
  requirePermission('visits:write'),
  requireFields(['action_description', 'owner_name', 'due_date']),
  asyncHandler(async (req, res) => {
    const visitId = parsePositiveInt(req.params.id, 'visitId');
    const created = await visitsService.addFollowUpAction({
      visitId,
      data: req.body,
      user: req.user,
      allowedCountyIds: getAllowedCountyIds(req.user),
      ipAddress: req.ip
    });
    return sendSuccess(res, created, undefined, 201);
  })
);

router.patch(
  '/:id/follow-ups/:actionId',
  requireAuth,
  requirePermission('visits:write'),
  asyncHandler(async (req, res) => {
    const visitId = parsePositiveInt(req.params.id, 'visitId');
    const actionId = parsePositiveInt(req.params.actionId, 'actionId');
    const updated = await visitsService.updateFollowUpAction({
      visitId,
      actionId,
      data: req.body,
      user: req.user,
      allowedCountyIds: getAllowedCountyIds(req.user),
      ipAddress: req.ip
    });
    return sendSuccess(res, updated);
  })
);

module.exports = router;
