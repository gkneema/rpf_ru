const express = require('express');
const { requireAuth, requirePermission, getAllowedCountyIds } = require('../../middleware/auth');
const { asyncHandler, sendSuccess } = require('../../utils/apiResponse');
const { listAuditLogs } = require('./audit.service');

const router = express.Router();

router.get(
  '/',
  requireAuth,
  requirePermission('audit:view'),
  asyncHandler(async (req, res) => {
    const allowedCountyIds = getAllowedCountyIds(req.user);
    const result = await listAuditLogs({
      queryParams: req.query,
      allowedCountyIds
    });
    return sendSuccess(res, result.items, result.meta);
  })
);

module.exports = router;
