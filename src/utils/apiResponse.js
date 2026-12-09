/**
 * Application error with explicit HTTP status and machine-readable code.
 */
class AppError extends Error {
  constructor(statusCode, code, message, details = []) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

/**
 * Sends a standard successful JSON envelope.
 */
function sendSuccess(res, data = {}, meta = undefined, statusCode = 200) {
  const payload = { success: true, data };
  if (meta !== undefined) {
    payload.meta = meta;
  }
  return res.status(statusCode).json(payload);
}

/**
 * Sends a standard error JSON envelope.
 */
function sendError(res, statusCode, code, message, details = []) {
  return res.status(statusCode).json({
    success: false,
    error: { code, message, details }
  });
}

/**
 * Wraps an async Express route handler so rejections forward to error middleware.
 */
function asyncHandler(fn) {
  return function wrappedHandler(req, res, next) {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

module.exports = {
  AppError,
  sendSuccess,
  sendError,
  asyncHandler
};
