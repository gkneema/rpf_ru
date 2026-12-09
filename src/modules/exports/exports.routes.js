const express = require('express');
const {
  requireAuth,
  requirePermission,
  getAllowedCountyIds
} = require('../../middleware/auth');
const { asyncHandler } = require('../../utils/apiResponse');
const exportsService = require('./exports.service');

const router = express.Router();

function sendExportFile(res, { buffer, mimeType, filename }) {
  res.setHeader('Content-Type', mimeType);
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).send(buffer);
}

router.get(
  '/dashboard',
  requireAuth,
  requirePermission('exports:run'),
  asyncHandler(async (req, res) => {
    const file = await exportsService.exportDashboard({
      queryParams: req.query,
      user: req.user,
      allowedCountyIds: getAllowedCountyIds(req.user),
      ipAddress: req.ip
    });
    return sendExportFile(res, file);
  })
);

router.get(
  '/registers/:dataset',
  requireAuth,
  requirePermission('exports:run'),
  asyncHandler(async (req, res) => {
    const file = await exportsService.exportRegister({
      dataset: req.params.dataset,
      queryParams: req.query,
      user: req.user,
      allowedCountyIds: getAllowedCountyIds(req.user),
      ipAddress: req.ip
    });
    return sendExportFile(res, file);
  })
);

module.exports = router;
