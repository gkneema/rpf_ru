const express = require('express');
const {
  requireAuth,
  requirePermission,
  requireScope,
  getAllowedCountyIds
} = require('../../middleware/auth');
const { requireFields, parsePositiveInt } = require('../../middleware/validate');
const { asyncHandler, sendSuccess } = require('../../utils/apiResponse');
const countiesService = require('./counties.service');

const router = express.Router();

router.get(
  '/',
  requireAuth,
  requirePermission(['counties:view', 'counties:manage']),
  asyncHandler(async (req, res) => {
    const includeInactive = req.query.includeInactive === 'true' || req.query.includeInactive === '1';
    const items = await countiesService.listCounties({
      allowedCountyIds: getAllowedCountyIds(req.user),
      includeInactive,
      search: req.query.search || ''
    });
    return sendSuccess(res, items);
  })
);

router.post(
  '/',
  requireAuth,
  requirePermission('counties:manage'),
  requireFields(['code', 'name']),
  asyncHandler(async (req, res) => {
    const created = await countiesService.createCounty({
      data: req.body,
      actorUserId: req.user.id,
      ipAddress: req.ip
    });
    return sendSuccess(res, created, undefined, 201);
  })
);

router.get(
  '/:id',
  requireAuth,
  requirePermission(['counties:view', 'counties:manage']),
  requireScope({ getCountyId: (req) => parsePositiveInt(req.params.id, 'countyId') }),
  asyncHandler(async (req, res) => {
    const countyId = parsePositiveInt(req.params.id, 'countyId');
    const county = await countiesService.getCountyById(countyId);
    return sendSuccess(res, county);
  })
);

router.patch(
  '/:id',
  requireAuth,
  requirePermission('counties:manage'),
  asyncHandler(async (req, res) => {
    const countyId = parsePositiveInt(req.params.id, 'countyId');
    const updated = await countiesService.updateCounty({
      countyId,
      data: req.body,
      actorUserId: req.user.id,
      ipAddress: req.ip
    });
    return sendSuccess(res, updated);
  })
);

router.get(
  '/:id/trainers',
  requireAuth,
  requirePermission(['counties:view', 'counties:manage']),
  requireScope({ getCountyId: (req) => parsePositiveInt(req.params.id, 'countyId') }),
  asyncHandler(async (req, res) => {
    const countyId = parsePositiveInt(req.params.id, 'countyId');
    const history = await countiesService.listCountyTrainerHistory(countyId);
    return sendSuccess(res, history);
  })
);

router.post(
  '/:id/trainers',
  requireAuth,
  requirePermission('counties:manage'),
  requireFields(['user_id']),
  asyncHandler(async (req, res) => {
    const countyId = parsePositiveInt(req.params.id, 'countyId');
    const assignment = await countiesService.assignMasterTrainer({
      countyId,
      data: req.body,
      actorUserId: req.user.id,
      ipAddress: req.ip
    });
    return sendSuccess(res, assignment, undefined, 201);
  })
);

router.post(
  '/:id/trainers/end',
  requireAuth,
  requirePermission('counties:manage'),
  asyncHandler(async (req, res) => {
    const countyId = parsePositiveInt(req.params.id, 'countyId');
    const ended = await countiesService.endActiveMasterTrainer({
      countyId,
      data: req.body || {},
      actorUserId: req.user.id,
      ipAddress: req.ip
    });
    return sendSuccess(res, ended);
  })
);

module.exports = router;
