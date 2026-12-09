const express = require('express');
const {
  requireAuth,
  requirePermission,
  getAllowedCountyIds
} = require('../../middleware/auth');
const { parsePositiveInt } = require('../../middleware/validate');
const { createMultipartUpload } = require('../../middleware/upload');
const { asyncHandler, sendSuccess } = require('../../utils/apiResponse');
const importsService = require('./imports.service');

const router = express.Router();

const uploadSpreadsheet = createMultipartUpload({
  allowedExtensions: ['.csv', '.xlsx'],
  maxFiles: 1,
  required: true
});

router.get(
  '/templates/:type',
  requireAuth,
  requirePermission('imports:run'),
  asyncHandler(async (req, res) => {
    const format = req.query.format || 'csv';
    const tpl = importsService.getTemplate(req.params.type, format);
    res.setHeader('Content-Type', tpl.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${tpl.filename}"`);
    return res.send(tpl.buffer);
  })
);

router.get(
  '/',
  requireAuth,
  requirePermission('imports:run'),
  asyncHandler(async (req, res) => {
    const result = await importsService.listImports({
      queryParams: req.query,
      actorUserId: req.user.id,
      isGlobalScope: req.user.isGlobalScope
    });
    return sendSuccess(res, result.items, result.meta);
  })
);

router.get(
  '/:id',
  requireAuth,
  requirePermission('imports:run'),
  asyncHandler(async (req, res) => {
    const importId = parsePositiveInt(req.params.id, 'importId');
    const detail = await importsService.getImportById(importId, {
      actorUserId: req.user.id,
      isGlobalScope: req.user.isGlobalScope,
      actionFilter: req.query.action || ''
    });
    return sendSuccess(res, detail);
  })
);

router.post(
  '/:type',
  requireAuth,
  requirePermission('imports:run'),
  uploadSpreadsheet,
  asyncHandler(async (req, res) => {
    const result = await importsService.runImport({
      importType: req.params.type,
      file: req.uploadedFile,
      mode: req.body?.mode || 'dry_run',
      updateExisting: req.body?.update_existing || false,
      actorUserId: req.user.id,
      allowedCountyIds: getAllowedCountyIds(req.user),
      ipAddress: req.ip
    });
    return sendSuccess(res, result, undefined, 201);
  })
);

module.exports = router;
