const express = require('express');
const { requireAuth, requirePermission, getAllowedCountyIds } = require('../middleware/auth');
const { parsePositiveInt } = require('../middleware/validate');
const { formatNairobi } = require('../utils/dates');
const { asyncHandler } = require('../utils/apiResponse');
const cascadingService = require('../modules/cascading/cascading.service');
const evidenceService = require('../modules/evidence/evidence.service');
const countiesService = require('../modules/counties/counties.service');

const router = express.Router();

router.get(
  '/cascading',
  requireAuth,
  requirePermission(['cascading:view', 'cascading:write']),
  asyncHandler(async (req, res) => {
    const allowedCountyIds = getAllowedCountyIds(req.user);
    const canWrite = req.user.permissions.has('cascading:write');

    const [sessionsRes, conductingTeachers, counties] = await Promise.all([
      cascadingService.listCascadingSessions({ queryParams: req.query, allowedCountyIds }),
      canWrite ? cascadingService.listEligibleConductingTeachers({ allowedCountyIds }) : Promise.resolve([]),
      countiesService.listCounties({ allowedCountyIds, includeInactive: false })
    ]);

    return res.render('cascading', {
      title: 'Curriculum Cascading · RU RPF',
      sessions: sessionsRes.items,
      summary: sessionsRes.summary,
      meta: sessionsRes.meta,
      conductingTeachers,
      counties,
      canWrite,
      filters: {
        search: req.query.search || '',
        county_id: req.query.county_id || '',
        flaggedOnly: req.query.flaggedOnly || ''
      },
      todayIso: new Date().toISOString().slice(0, 10),
      formatNairobi
    });
  })
);

router.get(
  '/cascading/:id',
  requireAuth,
  requirePermission(['cascading:view', 'cascading:write']),
  asyncHandler(async (req, res) => {
    const sessionId = parsePositiveInt(req.params.id, 'sessionId');
    const canViewEvidence =
      req.user.permissions.has('evidence:download') || req.user.permissions.has('evidence:upload');
    const [session, evidenceItems] = await Promise.all([
      cascadingService.getCascadingSessionById(sessionId, {
        allowedCountyIds: getAllowedCountyIds(req.user)
      }),
      canViewEvidence
        ? evidenceService.listEvidenceForEntity({ entityType: 'cascading_session', entityId: sessionId, user: req.user })
        : Promise.resolve([])
    ]);

    return res.render('cascading_detail', {
      title: `Cascading Session #${session.id} · RU RPF`,
      session,
      evidenceItems,
      canWrite: req.user.permissions.has('cascading:write'),
      canUploadEvidence: req.user.permissions.has('evidence:upload'),
      canDownloadEvidence: req.user.permissions.has('evidence:download'),
      formatNairobi
    });
  })
);

module.exports = router;
