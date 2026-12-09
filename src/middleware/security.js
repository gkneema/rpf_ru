const { AppError } = require('../utils/apiResponse');

/**
 * Prevents browsers and shared proxies from caching authenticated or sensitive responses.
 */
function noCacheSensitive(req, res, next) {
  const isSensitivePath =
    req.path.startsWith('/api/') ||
    req.path === '/login' ||
    req.path === '/dashboard' ||
    req.path.startsWith('/admin/');

  if (req.user || isSensitivePath) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
  return next();
}

/**
 * Adds strict Permissions-Policy header restricting unused browser APIs.
 */
function permissionsPolicy(_req, res, next) {
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  return next();
}

/**
 * Defends against HTTP Parameter Pollution by rejecting unexpected array query values.
 */
function rejectParamPollution(req, _res, next) {
  if (!req.query || typeof req.query !== 'object') return next();
  for (const [key, val] of Object.entries(req.query)) {
    if (Array.isArray(val)) {
      return next(
        new AppError(400, 'INVALID_QUERY_PARAM', `Duplicate query parameter "${key}" is not allowed.`)
      );
    }
  }
  return next();
}

module.exports = {
  noCacheSensitive,
  permissionsPolicy,
  rejectParamPollution
};
