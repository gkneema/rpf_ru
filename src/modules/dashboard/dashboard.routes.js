const express = require('express');
const {
  requireAuth,
  requirePermission,
  getAllowedCountyIds
} = require('../../middleware/auth');
const { asyncHandler, sendSuccess } = require('../../utils/apiResponse');
const dashboardService = require('./dashboard.service');

const router = express.Router();

router.get(
  '/summary',
  requireAuth,
  requirePermission(['dashboard:view', 'dashboard:view_provisional']),
  asyncHandler(async (req, res) => {
    const data = await dashboardService.getDashboardSummary({
      queryParams: req.query,
      user: req.user,
      allowedCountyIds: getAllowedCountyIds(req.user)
    });
    return sendSuccess(res, data);
  })
);

module.exports = router;
