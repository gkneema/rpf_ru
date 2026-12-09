const express = require('express');
const { requireAuth, requirePermission, getAllowedCountyIds } = require('../middleware/auth');
const { formatNairobi } = require('../utils/dates');
const { asyncHandler } = require('../utils/apiResponse');
const schoolsService = require('../modules/schools/schools.service');
const teachersService = require('../modules/teachers/teachers.service');
const importsService = require('../modules/imports/imports.service');
const countiesService = require('../modules/counties/counties.service');
const settingsService = require('../modules/settings/settings.service');

const router = express.Router();

router.get(
  '/schools',
  requireAuth,
  requirePermission(['schools:view', 'schools:write']),
  asyncHandler(async (req, res) => {
    const allowedCountyIds = getAllowedCountyIds(req.user);
    const canWrite = req.user.permissions.has('schools:write');

    const queryParams = {
      ...req.query,
      includeInactive:
        req.query.includeInactive !== undefined ? req.query.includeInactive : canWrite ? '1' : '0'
    };

    const [schoolsResult, counties, categories] = await Promise.all([
      schoolsService.listSchools({ queryParams, allowedCountyIds }),
      countiesService.listCounties({ allowedCountyIds, includeInactive: false }),
      settingsService.listSchoolCategories({ includeInactive: false })
    ]);

    return res.render('schools', {
      title: 'Central School Register · RU RPF',
      schools: schoolsResult.items,
      meta: schoolsResult.meta,
      counties,
      categories,
      canWrite,
      filters: {
        search: req.query.search || '',
        county_id: req.query.county_id || '',
        school_category_id: req.query.school_category_id || ''
      },
      formatNairobi
    });
  })
);

router.get(
  '/teachers',
  requireAuth,
  requirePermission(['teachers:view', 'teachers:write']),
  asyncHandler(async (req, res) => {
    const allowedCountyIds = getAllowedCountyIds(req.user);
    const canWrite = req.user.permissions.has('teachers:write');

    const queryParams = {
      ...req.query,
      includeInactive:
        req.query.includeInactive !== undefined ? req.query.includeInactive : canWrite ? '1' : '0'
    };

    const [teachersResult, schoolsResult, counties, categories] = await Promise.all([
      teachersService.listTeachers({ queryParams, allowedCountyIds }),
      schoolsService.listSchools({ queryParams: { limit: 100 }, allowedCountyIds }),
      countiesService.listCounties({ allowedCountyIds, includeInactive: false }),
      settingsService.listSchoolCategories({ includeInactive: false })
    ]);

    return res.render('teachers', {
      title: 'Central Teacher Register · RU RPF',
      teachers: teachersResult.items,
      meta: teachersResult.meta,
      schools: schoolsResult.items,
      counties,
      categories,
      canWrite,
      filters: {
        search: req.query.search || '',
        county_id: req.query.county_id || '',
        school_id: req.query.school_id || '',
        school_category_id: req.query.school_category_id || ''
      },
      formatNairobi
    });
  })
);

router.get(
  '/imports',
  requireAuth,
  requirePermission('imports:run'),
  asyncHandler(async (req, res) => {
    const history = await importsService.listImports({
      queryParams: req.query,
      actorUserId: req.user.id,
      isGlobalScope: req.user.isGlobalScope
    });
    return res.render('imports', {
      title: 'Bulk Imports · RU RPF',
      imports: history.items,
      meta: history.meta,
      formatNairobi
    });
  })
);

module.exports = router;
