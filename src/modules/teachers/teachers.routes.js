const express = require('express');
const { query } = require('../../config/db');
const {
  requireAuth,
  requirePermission,
  getAllowedCountyIds
} = require('../../middleware/auth');
const { requireFields, parsePositiveInt } = require('../../middleware/validate');
const { asyncHandler, sendSuccess, AppError } = require('../../utils/apiResponse');
const teachersService = require('./teachers.service');

const router = express.Router();

router.get(
  '/',
  requireAuth,
  requirePermission(['teachers:view', 'teachers:write']),
  asyncHandler(async (req, res) => {
    const result = await teachersService.listTeachers({
      queryParams: req.query,
      allowedCountyIds: getAllowedCountyIds(req.user)
    });
    return sendSuccess(res, result.items, result.meta);
  })
);

router.post(
  '/screen-duplicates',
  requireAuth,
  requirePermission(['teachers:view', 'teachers:write']),
  requireFields(['full_name']),
  asyncHandler(async (req, res) => {
    const allowedCountyIds = getAllowedCountyIds(req.user);
    const schoolId =
      req.body.school_id !== undefined && req.body.school_id !== null && String(req.body.school_id).trim() !== ''
        ? parsePositiveInt(req.body.school_id, 'school_id')
        : null;

    if (schoolId && Array.isArray(allowedCountyIds)) {
      const schoolRows = await query('SELECT county_id FROM schools WHERE id = ? LIMIT 1', [schoolId]);
      if (schoolRows[0] && !allowedCountyIds.includes(Number(schoolRows[0].county_id))) {
        throw new AppError(403, 'SCOPE_FORBIDDEN', 'Access denied for the requested school county.');
      }
    }

    const excludeTeacherId =
      req.body.exclude_teacher_id !== undefined && req.body.exclude_teacher_id !== ''
        ? parsePositiveInt(req.body.exclude_teacher_id, 'exclude_teacher_id')
        : null;

    const result = await teachersService.screenPotentialDuplicates({
      tscNumber: req.body.tsc_number || null,
      fullName: req.body.full_name,
      phone: req.body.phone || null,
      email: req.body.email || null,
      schoolId,
      excludeTeacherId
    });
    return sendSuccess(res, result);
  })
);

router.get(
  '/:id',
  requireAuth,
  requirePermission(['teachers:view', 'teachers:write']),
  asyncHandler(async (req, res) => {
    const teacherId = parsePositiveInt(req.params.id, 'teacherId');
    const teacher = await teachersService.getTeacherById(teacherId, {
      allowedCountyIds: getAllowedCountyIds(req.user)
    });
    return sendSuccess(res, teacher);
  })
);

router.post(
  '/',
  requireAuth,
  requirePermission('teachers:write'),
  requireFields(['school_id', 'full_name']),
  asyncHandler(async (req, res) => {
    const created = await teachersService.createTeacher({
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
  requirePermission('teachers:write'),
  asyncHandler(async (req, res) => {
    const teacherId = parsePositiveInt(req.params.id, 'teacherId');
    const updated = await teachersService.updateTeacher({
      teacherId,
      data: req.body,
      actorUserId: req.user.id,
      allowedCountyIds: getAllowedCountyIds(req.user),
      ipAddress: req.ip
    });
    return sendSuccess(res, updated);
  })
);

module.exports = router;
