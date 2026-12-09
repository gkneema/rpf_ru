const express = require('express');
const { requireAuth, requirePermission, getAllowedCountyIds } = require('../middleware/auth');
const { formatNairobi } = require('../utils/dates');
const { asyncHandler } = require('../utils/apiResponse');
const countiesService = require('../modules/counties/counties.service');
const targetsService = require('../modules/targets/targets.service');
const settingsService = require('../modules/settings/settings.service');

const router = express.Router();

router.get(
  '/admin/counties',
  requireAuth,
  requirePermission(['counties:view', 'counties:manage']),
  asyncHandler(async (req, res) => {
    const allowedCountyIds = getAllowedCountyIds(req.user);
    const canManage = req.user.permissions.has('counties:manage');
    const [counties, history, eligibleTrainers] = await Promise.all([
      countiesService.listCounties({
        allowedCountyIds,
        includeInactive: canManage,
        search: req.query.search || ''
      }),
      countiesService.listAllTrainerHistory({ allowedCountyIds, limit: 100 }),
      canManage ? countiesService.listEligibleTrainers() : Promise.resolve([])
    ]);

    return res.render('admin_counties', {
      title: 'Counties & Master Trainers · RU RPF',
      counties,
      history,
      eligibleTrainers,
      canManage,
      search: req.query.search || '',
      todayIso: new Date().toISOString().slice(0, 10),
      formatNairobi
    });
  })
);

router.get(
  '/admin/targets',
  requireAuth,
  requirePermission(['targets:view', 'targets:manage']),
  asyncHandler(async (req, res) => {
    const allowedCountyIds = getAllowedCountyIds(req.user);
    const canManage = req.user.permissions.has('targets:manage');
    const [targets, counties, categories] = await Promise.all([
      targetsService.listTargets({
        queryParams: { ...req.query, includeInactive: canManage ? '1' : '0' },
        allowedCountyIds
      }),
      countiesService.listCounties({ allowedCountyIds, includeInactive: false }),
      settingsService.listSchoolCategories({ includeInactive: false })
    ]);

    return res.render('admin_targets', {
      title: 'Project Targets · RU RPF',
      targets,
      counties,
      categories,
      indicatorLabels: targetsService.INDICATOR_LABELS,
      canManage,
      todayIso: new Date().toISOString().slice(0, 10),
      formatNairobi
    });
  })
);

router.get(
  '/admin/settings',
  requireAuth,
  requirePermission('settings:manage'),
  asyncHandler(async (_req, res) => {
    const [settings, categories] = await Promise.all([
      settingsService.listSettings(),
      settingsService.listSchoolCategories({ includeInactive: true })
    ]);

    return res.render('admin_settings', {
      title: 'Project Settings · RU RPF',
      settings,
      categories,
      formatNairobi
    });
  })
);

module.exports = router;
