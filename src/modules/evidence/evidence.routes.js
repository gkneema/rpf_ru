const express = require('express');
const config = require('../../config/env');
const { requireAuth, requirePermission } = require('../../middleware/auth');
const { parsePositiveInt } = require('../../middleware/validate');
const { createMultipartUpload } = require('../../middleware/upload');
const { asyncHandler, sendSuccess } = require('../../utils/apiResponse');
const evidenceService = require('./evidence.service');

const router = express.Router();

const uploadEvidenceMiddleware = createMultipartUpload({
  allowedExtensions: ['.pdf', '.jpg', '.jpeg', '.png', '.docx', '.xlsx'],
  maxBytes: config.uploads.maxBytes,
  maxFiles: config.uploads.maxFiles,
  required: true
});

router.get(
  '/:id/download',
  requireAuth,
  requirePermission('evidence:download'),
  asyncHandler(async (req, res) => {
    const documentId = parsePositiveInt(req.params.id, 'documentId');
    const file = await evidenceService.getEvidenceForDownload({
      documentId,
      user: req.user,
      ipAddress: req.ip
    });

    const safeDownloadName = file.original_name.replace(/["\\\r\n]/g, '_');
    res.setHeader('Content-Type', file.mime_type);
    res.setHeader('Content-Disposition', `attachment; filename="${safeDownloadName}"`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    return res.send(file.buffer);
  })
);

router.delete(
  '/:id',
  requireAuth,
  requirePermission('evidence:upload'),
  asyncHandler(async (req, res) => {
    const documentId = parsePositiveInt(req.params.id, 'documentId');
    const result = await evidenceService.removeEvidenceDocument({
      documentId,
      user: req.user,
      ipAddress: req.ip
    });
    return sendSuccess(res, result);
  })
);

router.get(
  '/:entityType/:entityId',
  requireAuth,
  requirePermission(['evidence:download', 'evidence:upload']),
  asyncHandler(async (req, res) => {
    const entityId = parsePositiveInt(req.params.entityId, 'entityId');
    const items = await evidenceService.listEvidenceForEntity({
      entityType: req.params.entityType,
      entityId,
      user: req.user
    });
    return sendSuccess(res, items);
  })
);

router.post(
  '/:entityType/:entityId',
  requireAuth,
  requirePermission('evidence:upload'),
  uploadEvidenceMiddleware,
  asyncHandler(async (req, res) => {
    const entityId = parsePositiveInt(req.params.entityId, 'entityId');
    const uploaded = await evidenceService.uploadEvidenceFiles({
      entityType: req.params.entityType,
      entityId,
      files: req.uploadedFiles,
      description: req.body?.description || '',
      user: req.user,
      ipAddress: req.ip
    });
    return sendSuccess(res, uploaded, undefined, 201);
  })
);

module.exports = router;
