const express = require('express');
const {
  requireAuth,
  requirePermission,
  getAllowedCountyIds
} = require('../../middleware/auth');
const { requireFields, parsePositiveInt } = require('../../middleware/validate');
const { asyncHandler, sendSuccess, AppError } = require('../../utils/apiResponse');
const reportsService = require('./reports.service');

const router = express.Router();

router.get(
  '/',
  requireAuth,
  requirePermission(['reports:view', 'reports:submit', 'reports:approve']),
  asyncHandler(async (req, res) => {
    const result = await reportsService.listReports({
      queryParams: req.query,
      allowedCountyIds: getAllowedCountyIds(req.user)
    });
    return sendSuccess(res, { items: result.items, summary: result.summary }, result.meta);
  })
);

router.post(
  '/',
  requireAuth,
  requirePermission('reports:submit'),
  requireFields(['report_type', 'county_id', 'title']),
  asyncHandler(async (req, res) => {
    const created = await reportsService.createReportDraft({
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
  requirePermission(['reports:view', 'reports:submit', 'reports:approve']),
  asyncHandler(async (req, res) => {
    const reportId = parsePositiveInt(req.params.id, 'reportId');
    const detail = await reportsService.getReportById(reportId, {
      allowedCountyIds: getAllowedCountyIds(req.user)
    });
    return sendSuccess(res, detail);
  })
);

router.patch(
  '/:id',
  requireAuth,
  requirePermission('reports:submit'),
  asyncHandler(async (req, res) => {
    const reportId = parsePositiveInt(req.params.id, 'reportId');
    const updated = await reportsService.updateReportDraft({
      reportId,
      data: req.body,
      user: req.user,
      allowedCountyIds: getAllowedCountyIds(req.user),
      ipAddress: req.ip
    });
    return sendSuccess(res, updated);
  })
);

router.post(
  '/:id/submit',
  requireAuth,
  requirePermission('reports:submit'),
  asyncHandler(async (req, res) => {
    const reportId = parsePositiveInt(req.params.id, 'reportId');
    const submitted = await reportsService.submitReport({
      reportId,
      user: req.user,
      allowedCountyIds: getAllowedCountyIds(req.user),
      ipAddress: req.ip
    });
    return sendSuccess(res, submitted);
  })
);

router.post(
  '/:id/approve',
  requireAuth,
  requirePermission('reports:approve'),
  asyncHandler(async (req, res) => {
    const reportId = parsePositiveInt(req.params.id, 'reportId');
    const approved = await reportsService.approveReport({
      reportId,
      data: req.body || {},
      user: req.user,
      ipAddress: req.ip
    });
    return sendSuccess(res, approved);
  })
);

router.post(
  '/:id/return',
  requireAuth,
  requirePermission('reports:approve'),
  requireFields(['comments']),
  asyncHandler(async (req, res) => {
    const reportId = parsePositiveInt(req.params.id, 'reportId');
    const returned = await reportsService.returnReportForCorrection({
      reportId,
      data: req.body,
      user: req.user,
      ipAddress: req.ip
    });
    return sendSuccess(res, returned);
  })
);

router.post(
  '/:id/reopen',
  requireAuth,
  requirePermission('reports:reopen'),
  requireFields(['comments']),
  asyncHandler(async (req, res) => {
    const reportId = parsePositiveInt(req.params.id, 'reportId');
    const reopened = await reportsService.reopenApprovedReport({
      reportId,
      data: req.body,
      user: req.user,
      ipAddress: req.ip
    });
    return sendSuccess(res, reopened);
  })
);

router.post(
  '/:id/prereview-note',
  requireAuth,
  requirePermission('reports:view'),
  requireFields(['comments']),
  asyncHandler(async (req, res) => {
    const allowed =
      req.user.roles.includes('county_supervisor') ||
      req.user.permissions.has('reports:approve');
    if (!allowed) {
      throw new AppError(403, 'FORBIDDEN', 'Pre-review notes are restricted to County Supervisors and Approvers.');
    }
    const reportId = parsePositiveInt(req.params.id, 'reportId');
    const note = await reportsService.addPrereviewNote({
      reportId,
      data: req.body,
      user: req.user,
      allowedCountyIds: getAllowedCountyIds(req.user),
      ipAddress: req.ip
    });
    return sendSuccess(res, note, undefined, 201);
  })
);

module.exports = router;
