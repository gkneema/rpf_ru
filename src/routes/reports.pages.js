const express = require('express');
const { requireAuth, requirePermission, getAllowedCountyIds } = require('../middleware/auth');
const { parsePositiveInt } = require('../middleware/validate');
const { formatNairobi } = require('../utils/dates');
const { asyncHandler } = require('../utils/apiResponse');
const reportsService = require('../modules/reports/reports.service');
const evidenceService = require('../modules/evidence/evidence.service');
const countiesService = require('../modules/counties/counties.service');

const router = express.Router();

router.get(
  '/reports',
  requireAuth,
  requirePermission(['reports:view', 'reports:submit', 'reports:approve']),
  asyncHandler(async (req, res) => {
    const allowedCountyIds = getAllowedCountyIds(req.user);
    const canSubmit = req.user.permissions.has('reports:submit');

    const [reportsRes, counties] = await Promise.all([
      reportsService.listReports({ queryParams: req.query, allowedCountyIds }),
      countiesService.listCounties({ allowedCountyIds, includeInactive: false })
    ]);

    return res.render('reports', {
      title: 'Reports & Approvals · RU RPF',
      reports: reportsRes.items,
      summary: reportsRes.summary,
      meta: reportsRes.meta,
      counties,
      typeLabels: reportsService.REPORT_TYPE_LABELS,
      canSubmit,
      filters: {
        search: req.query.search || '',
        report_type: req.query.report_type || '',
        county_id: req.query.county_id || '',
        status: req.query.status || ''
      },
      formatNairobi
    });
  })
);

router.get(
  '/reports/:id',
  requireAuth,
  requirePermission(['reports:view', 'reports:submit', 'reports:approve']),
  asyncHandler(async (req, res) => {
    const reportId = parsePositiveInt(req.params.id, 'reportId');
    const canViewEvidence =
      req.user.permissions.has('evidence:download') || req.user.permissions.has('evidence:upload');
    const [report, evidenceItems] = await Promise.all([
      reportsService.getReportById(reportId, {
        allowedCountyIds: getAllowedCountyIds(req.user)
      }),
      canViewEvidence
        ? evidenceService.listEvidenceForEntity({ entityType: 'report', entityId: reportId, user: req.user })
        : Promise.resolve([])
    ]);

    return res.render('report_detail', {
      title: `Report #${report.id} · ${report.title} · RU RPF`,
      report,
      evidenceItems,
      typeLabels: reportsService.REPORT_TYPE_LABELS,
      canSubmit: req.user.permissions.has('reports:submit'),
      canApprove: req.user.permissions.has('reports:approve'),
      canReopen: req.user.permissions.has('reports:reopen'),
      canPrereview: req.user.roles.includes('county_supervisor') || req.user.permissions.has('reports:approve'),
      canUploadEvidence: req.user.permissions.has('evidence:upload'),
      canDownloadEvidence: req.user.permissions.has('evidence:download'),
      formatNairobi
    });
  })
);

module.exports = router;
