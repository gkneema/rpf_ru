const express = require('express');
const { checkDbConnection } = require('../config/db');
const { sendSuccess, sendError } = require('../utils/apiResponse');
const config = require('../config/env');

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

module.exports = router;
