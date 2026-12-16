const express = require('express');
const { requireAuth, requirePermission } = require('../../middleware/auth');
const { requireFields, parsePositiveInt } = require('../../middleware/validate');
const { asyncHandler, sendSuccess } = require('../../utils/apiResponse');
const attendanceService = require('./attendance.service');

const router = express.Router();

router.get(
  '/events/:eventId',
  requireAuth,
  requirePermission(['attendance:write', 'attendance:correct', 'training:view', 'training:write']),
  asyncHandler(async (req, res) => {
    const eventId = parsePositiveInt(req.params.eventId, 'eventId');
    const register = await attendanceService.getEventAttendanceRegister(eventId, { user: req.user });
    return sendSuccess(res, register);
  })
);

router.post(
  '/events/:eventId/days/:dayId',
  requireAuth,
  requirePermission('attendance:write'),
  asyncHandler(async (req, res) => {
    const eventId = parsePositiveInt(req.params.eventId, 'eventId');
    const dayId = parsePositiveInt(req.params.dayId, 'dayId');
    const result = await attendanceService.recordDailyAttendance({
      eventId,
      dayId,
      data: req.body,
      user: req.user,
      ipAddress: req.ip
    });
    return sendSuccess(res, result, undefined, 201);
  })
);

router.post(
  '/events/:eventId/days/:dayId/mark-with-rooms',
  requireAuth,
  requirePermission(['attendance:write', 'logistics:manage']),
  asyncHandler(async (req, res) => {
    const eventId = parsePositiveInt(req.params.eventId, 'eventId');
    const dayId = parsePositiveInt(req.params.dayId, 'dayId');
    const result = await attendanceService.recordDayAttendanceAndRooms({
      eventId,
      dayId,
      data: req.body,
      user: req.user,
      ipAddress: req.ip
    });
    return sendSuccess(res, result, undefined, 201);
  })
);

router.patch(
  '/events/:eventId/records/:attendanceId/correct',
  requireAuth,
  requirePermission('attendance:correct'),
  requireFields(['status', 'correction_reason']),
  asyncHandler(async (req, res) => {
    const eventId = parsePositiveInt(req.params.eventId, 'eventId');
    const attendanceId = parsePositiveInt(req.params.attendanceId, 'attendanceId');
    const corrected = await attendanceService.correctAttendanceRecord({
      eventId,
      attendanceId,
      data: req.body,
      user: req.user,
      ipAddress: req.ip
    });
    return sendSuccess(res, corrected);
  })
);

module.exports = router;
