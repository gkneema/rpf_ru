const express = require('express');
const { requireAuth, requirePermission } = require('../../middleware/auth');
const { requireFields, parsePositiveInt } = require('../../middleware/validate');
const { createMultipartUpload } = require('../../middleware/upload');
const { asyncHandler, sendSuccess } = require('../../utils/apiResponse');
const trainingService = require('./training.service');

const router = express.Router();

const uploadSpreadsheet = createMultipartUpload({
  allowedExtensions: ['.csv', '.xlsx'],
  maxFiles: 1,
  required: true
});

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

router.get(
  '/:id/invitations/import-template',
  requireAuth,
  requirePermission(['training:write', 'logistics:manage']),
  asyncHandler(async (req, res) => {
    const eventId = parsePositiveInt(req.params.id, 'eventId');
    const event = await trainingService.getTrainingEventById(eventId, { user: req.user });
    const tpl = trainingService.getInvitationImportTemplate(req.query.format || 'xlsx', event);
    res.setHeader('Content-Type', tpl.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${tpl.filename}"`);
    return res.send(tpl.buffer);
  })
);

router.post(
  '/:id/invitations/import',
  requireAuth,
  requirePermission(['training:write', 'logistics:manage']),
  uploadSpreadsheet,
  asyncHandler(async (req, res) => {
    const eventId = parsePositiveInt(req.params.id, 'eventId');
    const result = await trainingService.importEventInvitations({
      eventId,
      file: req.uploadedFile,
      mode: req.body?.mode || 'commit',
      user: req.user,
      ipAddress: req.ip
    });
    return sendSuccess(res, result, undefined, result.mode === 'commit' ? 201 : 200);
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
