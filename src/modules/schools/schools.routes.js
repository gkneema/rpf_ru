const express = require('express');
const {
  requireAuth,
  requirePermission,
  getAllowedCountyIds
} = require('../../middleware/auth');
const { requireFields, parsePositiveInt } = require('../../middleware/validate');
const { asyncHandler, sendSuccess, AppError } = require('../../utils/apiResponse');
const schoolsService = require('./schools.service');

const router = express.Router();

router.get(
  '/',
  requireAuth,
  requirePermission(['schools:view', 'schools:write']),
  asyncHandler(async (req, res) => {
    const result = await schoolsService.listSchools({
      queryParams: req.query,
      allowedCountyIds: getAllowedCountyIds(req.user)
    });
    return sendSuccess(res, result.items, result.meta);
  })
);

router.post(
  '/screen-duplicates',
  requireAuth,
  requirePermission(['schools:view', 'schools:write']),
  requireFields(['county_id', 'name']),
  asyncHandler(async (req, res) => {
    const countyId = parsePositiveInt(req.body.county_id, 'county_id');
    const allowedCountyIds = getAllowedCountyIds(req.user);
    if (Array.isArray(allowedCountyIds) && !allowedCountyIds.includes(countyId)) {
      throw new AppError(403, 'SCOPE_FORBIDDEN', 'Access denied for the requested county.');
    }
    const excludeSchoolId =
      req.body.exclude_school_id !== undefined && req.body.exclude_school_id !== ''
        ? parsePositiveInt(req.body.exclude_school_id, 'exclude_school_id')
        : null;

    const result = await schoolsService.screenPotentialDuplicates({
      countyId,
      name: req.body.name,
      institutionCode: req.body.institution_code || null,
      excludeSchoolId
    });
    return sendSuccess(res, result);
  })
);

router.get(
  '/:id',
  requireAuth,
  requirePermission(['schools:view', 'schools:write']),
  asyncHandler(async (req, res) => {
    const schoolId = parsePositiveInt(req.params.id, 'schoolId');
    const school = await schoolsService.getSchoolById(schoolId, {
      allowedCountyIds: getAllowedCountyIds(req.user)
    });
    return sendSuccess(res, school);
  })
);

router.post(
  '/',
  requireAuth,
  requirePermission('schools:write'),
  requireFields(['county_id', 'school_category_id', 'name']),
  asyncHandler(async (req, res) => {
    const created = await schoolsService.createSchool({
      data: req.body,
      actorUserId: req.user.id,
      allowedCountyIds: getAllowedCountyIds(req.user),
      ipAddress: req.ip
    });
    return sendSuccess(res, created, undefined, 201);
  })
);

router.patch(
  '/:id',
  requireAuth,
  requirePermission('schools:write'),
  asyncHandler(async (req, res) => {
    const schoolId = parsePositiveInt(req.params.id, 'schoolId');
    const updated = await schoolsService.updateSchool({
      schoolId,
      data: req.body,
      actorUserId: req.user.id,
      allowedCountyIds: getAllowedCountyIds(req.user),
      ipAddress: req.ip
    });
    return sendSuccess(res, updated);
  })
);

module.exports = router;
