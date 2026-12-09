const express = require('express');
const { requireAuth, requirePermission, getAllowedCountyIds } = require('../middleware/auth');
const { parsePositiveInt } = require('../middleware/validate');
const { formatNairobi } = require('../utils/dates');
const { asyncHandler } = require('../utils/apiResponse');
const trainingService = require('../modules/training/training.service');
const logisticsService = require('../modules/logistics/logistics.service');
const attendanceService = require('../modules/attendance/attendance.service');
const eligibilityService = require('../modules/eligibility/eligibility.service');
const evidenceService = require('../modules/evidence/evidence.service');
const countiesService = require('../modules/counties/counties.service');
const settingsService = require('../modules/settings/settings.service');

const router = express.Router();

router.get(
  '/training-events',
  requireAuth,
  requirePermission(['training:view', 'training:write']),
  asyncHandler(async (req, res) => {
    const allowedCountyIds = getAllowedCountyIds(req.user);
    const canWrite = req.user.permissions.has('training:write');

    const [eventsRes, initialEventsRes, counties, categories] = await Promise.all([
      trainingService.listTrainingEvents({ queryParams: req.query, user: req.user }),
      canWrite
        ? trainingService.listTrainingEvents({ queryParams: { event_type: 'initial', limit: 100 }, user: req.user })
        : Promise.resolve({ items: [] }),
      countiesService.listCounties({ allowedCountyIds, includeInactive: false }),
      settingsService.listSchoolCategories({ includeInactive: false })
    ]);

    return res.render('training_events', {
      title: 'Training Events · RU RPF',
      events: eventsRes.items,
      meta: eventsRes.meta,
      initialEvents: initialEventsRes.items,
      counties,
      categories,
      canWrite,
      filters: {
        search: req.query.search || '',
        event_type: req.query.event_type || '',
        county_id: req.query.county_id || '',
        status: req.query.status || ''
      },
      todayIso: new Date().toISOString().slice(0, 10),
      formatNairobi
    });
  })
);

router.get(
  '/training-events/:id',
  requireAuth,
  requirePermission(['training:view', 'training:write']),
  asyncHandler(async (req, res) => {
    const eventId = parsePositiveInt(req.params.id, 'eventId');
    const canWrite = req.user.permissions.has('training:write');
    const canViewEvidence =
      req.user.permissions.has('evidence:download') || req.user.permissions.has('evidence:upload');

    const [event, eligibleTeachers, evidenceItems] = await Promise.all([
      trainingService.getTrainingEventById(eventId, { user: req.user }),
      canWrite ? trainingService.listEligibleTeachersForInvitation(eventId, { user: req.user }) : Promise.resolve([]),
      canViewEvidence
        ? evidenceService.listEvidenceForEntity({ entityType: 'training_event', entityId: eventId, user: req.user })
        : Promise.resolve([])
    ]);

    return res.render('training_event_detail', {
      title: `${event.title} · RU RPF`,
      event,
      eligibleTeachers,
      evidenceItems,
      canWrite,
      canManageLogistics: req.user.permissions.has('logistics:manage'),
      canUploadEvidence: req.user.permissions.has('evidence:upload'),
      canDownloadEvidence: req.user.permissions.has('evidence:download'),
      formatNairobi
    });
  })
);

router.get(
  '/training-events/:id/logistics',
  requireAuth,
  requirePermission(['logistics:manage', 'training:view', 'training:write']),
  asyncHandler(async (req, res) => {
    const eventId = parsePositiveInt(req.params.id, 'eventId');
    const canManageLogistics = req.user.permissions.has('logistics:manage');

    const [summary, categories] = await Promise.all([
      logisticsService.getEventLogisticsSummary(eventId, { user: req.user }),
      settingsService.listSchoolCategories({ includeInactive: false })
    ]);

    return res.render('training_logistics', {
      title: `Logistics · ${summary.event.title} · RU RPF`,
      summary,
      categories,
      canManageLogistics,
      formatNairobi
    });
  })
);

router.get(
  '/training-events/:id/attendance',
  requireAuth,
  requirePermission(['attendance:write', 'attendance:correct', 'training:view', 'training:write']),
  asyncHandler(async (req, res) => {
    const eventId = parsePositiveInt(req.params.id, 'eventId');
    const register = await attendanceService.getEventAttendanceRegister(eventId, { user: req.user });

    const requestedDayId = req.query.day_id ? Number(req.query.day_id) : null;
    const selectedDay =
      register.days.find((d) => Number(d.id) === requestedDayId) || register.days[0] || null;

    return res.render('training_attendance', {
      title: `Attendance · ${register.event.title} · RU RPF`,
      register,
      selectedDay,
      canWriteAttendance: req.user.permissions.has('attendance:write'),
      canCorrectAttendance: req.user.permissions.has('attendance:correct'),
      formatNairobi
    });
  })
);

router.get(
  '/training-events/:id/eligibility',
  requireAuth,
  requirePermission(['eligibility:view', 'eligibility:override']),
  asyncHandler(async (req, res) => {
    const eventId = parsePositiveInt(req.params.id, 'eventId');
    const data = await eligibilityService.getEventEligibilityList(eventId, {
      user: req.user,
      refresh: true
    });

    return res.render('training_eligibility', {
      title: `Review Eligibility · ${(data.review_event || data.initial_event).title} · RU RPF`,
      data,
      canOverride: req.user.permissions.has('eligibility:override'),
      canWriteTraining: req.user.permissions.has('training:write'),
      formatNairobi
    });
  })
);

module.exports = router;
