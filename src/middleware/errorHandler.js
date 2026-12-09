const config = require('../config/env');
const { AppError, sendError } = require('../utils/apiResponse');

/**
 * 404 handler for unmatched routes.
 */
function notFoundHandler(req, res) {
  if (req.originalUrl.startsWith('/api/')) {
    return sendError(res, 404, 'NOT_FOUND', `Route ${req.method} ${req.originalUrl} not found.`);
  }
  return res.status(404).render('error', {
    title: 'Page Not Found',
    statusCode: 404,
    message: 'The requested page could not be found.'
  });
}

/**
 * Global Express error middleware returning structured JSON for APIs and safe pages for UI.
 */
function errorHandler(err, req, res, next) {
  if (res.headersSent) {
    return next(err);
  }
  const isAppError = err instanceof AppError;
  const statusCode = isAppError ? err.statusCode : (err.statusCode || 500);
  const code = isAppError ? err.code : (err.code === 'EBADCSRFTOKEN' ? 'CSRF_INVALID' : 'INTERNAL_ERROR');
  const message = isAppError || statusCode < 500
    ? err.message
    : (config.isProduction ? 'An unexpected server error occurred.' : err.message);

  if (!isAppError && statusCode >= 500) {
    console.error('[ERROR]', err);
  }

  if (req.originalUrl.startsWith('/api/') || req.accepts(['json', 'html']) === 'json') {
    return sendError(res, statusCode, code, message, err.details || []);
  }

  return res.status(statusCode).render('error', {
    title: statusCode >= 500 ? 'Server Error' : 'Request Error',
    statusCode,
    message
  });
}

module.exports = {
  notFoundHandler,
  errorHandler
};
