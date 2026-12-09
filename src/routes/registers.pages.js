const express = require('express');
const { requireAuth, requirePermission, getAllowedCountyIds } = require('../middleware/auth');
const { formatNairobi } = require('../utils/dates');
const { asyncHandler } = require('../utils/apiResponse');
const schoolsService = require('../modules/schools/schools.service');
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

module.exports = router;
