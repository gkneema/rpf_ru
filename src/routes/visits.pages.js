const express = require('express');
const { requireAuth, requirePermission, getAllowedCountyIds } = require('../middleware/auth');
const { parsePositiveInt } = require('../middleware/validate');
const { formatNairobi } = require('../utils/dates');
const { asyncHandler } = require('../utils/apiResponse');
const visitsService = require('../modules/visits/visits.service');
const evidenceService = require('../modules/evidence/evidence.service');
const countiesService = require('../modules/counties/counties.service');

const router = express.Router();

router.get(
  '/visits',
  requireAuth,
  requirePermission(['visits:view', 'visits:write', 'visits:exception']),
  asyncHandler(async (req, res) => {
    const allowedCountyIds = getAllowedCountyIds(req.user);
    const canWrite = req.user.permissions.has('visits:write');
    const canException = req.user.permissions.has('visits:exception');

    const [visitsRes, schools, counties, maxWithoutException] = await Promise.all([
      visitsService.listVisits({ queryParams: req.query, allowedCountyIds }),
      visitsService.listSchoolsWithVisitCounts({ allowedCountyIds }),
      countiesService.listCounties({ allowedCountyIds, includeInactive: false }),
      visitsService.getMaxVisitsWithoutException()
    ]);

    return res.render('visits', {
      title: 'School Visits · RU RPF',
      visits: visitsRes.items,
      meta: visitsRes.meta,
      schools,
      counties,
      maxWithoutException,
      canWrite,
      canException,
      filters: {
        search: req.query.search || '',
        county_id: req.query.county_id || '',
        implementation_status: req.query.implementation_status || ''
      },
      todayIso: new Date().toISOString().slice(0, 10),
      formatNairobi
    });
  })
);

router.get(
  '/visits/:id',
  requireAuth,
  requirePermission(['visits:view', 'visits:write', 'visits:exception']),
  asyncHandler(async (req, res) => {
    const visitId = parsePositiveInt(req.params.id, 'visitId');
    const canViewEvidence =
      req.user.permissions.has('evidence:download') || req.user.permissions.has('evidence:upload');
    const [visit, evidenceItems] = await Promise.all([
      visitsService.getVisitById(visitId, {
        allowedCountyIds: getAllowedCountyIds(req.user)
      }),
      canViewEvidence
        ? evidenceService.listEvidenceForEntity({ entityType: 'school_visit', entityId: visitId, user: req.user })
        : Promise.resolve([])
    ]);

    return res.render('visit_detail', {
      title: `Visit #${visit.visit_sequence} · ${visit.school_name} · RU RPF`,
      visit,
      evidenceItems,
      canWrite: req.user.permissions.has('visits:write'),
      canUploadEvidence: req.user.permissions.has('evidence:upload'),
      canDownloadEvidence: req.user.permissions.has('evidence:download'),
      todayIso: new Date().toISOString().slice(0, 10),
      formatNairobi
    });
  })
);

module.exports = router;
