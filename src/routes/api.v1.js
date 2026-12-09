const express = require('express');
const { checkDbConnection } = require('../config/db');
const { sendSuccess, sendError } = require('../utils/apiResponse');
const config = require('../config/env');
const authRoutes = require('../modules/auth/auth.routes');
const usersRoutes = require('../modules/users/users.routes');
const auditRoutes = require('../modules/audit/audit.routes');
const settingsRoutes = require('../modules/settings/settings.routes');
const countiesRoutes = require('../modules/counties/counties.routes');
const targetsRoutes = require('../modules/targets/targets.routes');
const schoolsRoutes = require('../modules/schools/schools.routes');
const teachersRoutes = require('../modules/teachers/teachers.routes');
const importsRoutes = require('../modules/imports/imports.routes');
const trainingRoutes = require('../modules/training/training.routes');
const logisticsRoutes = require('../modules/logistics/logistics.routes');
const attendanceRoutes = require('../modules/attendance/attendance.routes');
const eligibilityRoutes = require('../modules/eligibility/eligibility.routes');
const visitsRoutes = require('../modules/visits/visits.routes');
const cascadingRoutes = require('../modules/cascading/cascading.routes');
const reportsRoutes = require('../modules/reports/reports.routes');
const evidenceRoutes = require('../modules/evidence/evidence.routes');
const dashboardRoutes = require('../modules/dashboard/dashboard.routes');
const notificationsRoutes = require('../modules/notifications/notifications.routes');
const exportsRoutes = require('../modules/exports/exports.routes');

const router = express.Router();

router.get('/health', async (_req, res) => {
  try {
    const dbStatus = await checkDbConnection();
    return sendSuccess(res, {
      status: 'ok',
      environment: config.nodeEnv,
      timezone: config.timezone,
      database: 'connected',
      utcNow: dbStatus.utc_now || new Date().toISOString()
    });
  } catch (err) {
    return sendError(
      res,
      503,
      'DB_UNAVAILABLE',
      'Database connection check failed.',
      config.isProduction ? [] : [{ detail: err.message }]
    );
  }
});

router.use('/auth', authRoutes);
router.use('/users', usersRoutes);
router.use('/audit-logs', auditRoutes);
router.use('/settings', settingsRoutes);
router.use('/counties', countiesRoutes);
router.use('/targets', targetsRoutes);
router.use('/schools', schoolsRoutes);
router.use('/teachers', teachersRoutes);
router.use('/imports', importsRoutes);
router.use('/training-events', trainingRoutes);
router.use('/logistics', logisticsRoutes);
router.use('/attendance', attendanceRoutes);
router.use('/eligibility', eligibilityRoutes);
router.use('/visits', visitsRoutes);
router.use('/cascading', cascadingRoutes);
router.use('/reports', reportsRoutes);
router.use('/evidence', evidenceRoutes);
router.use('/dashboard', dashboardRoutes);
router.use('/notifications', notificationsRoutes);
router.use('/exports', exportsRoutes);

module.exports = router;
