const crypto = require('node:crypto');
const { AppError } = require('../utils/apiResponse');

const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function generateCsrfToken() {
  return crypto.randomBytes(32).toString('hex');
}

function ensureCsrfToken(req, res, next) {
  if (!req.session) return next();
  const needsAnonymousToken =
    req.method === 'GET' && (req.path === '/login' || req.path === '/api/v1/auth/csrf');

  if (!req.session.csrfToken && (req.session.userId || needsAnonymousToken)) {
    req.session.csrfToken = generateCsrfToken();
  }
  res.locals.csrfToken = req.session.csrfToken || '';
  return next();
}

/**
 * Regenerates the session on login (mitigating session fixation) and rotates the CSRF token.
 */
function establishAuthenticatedSession(req, userId, sessionVersion = 1) {
  return new Promise((resolve, reject) => {
    req.session.regenerate((err) => {
      if (err) return reject(err);
      req.session.userId = userId;
      req.session.sessionVersion = Number(sessionVersion || 1);
      req.session.csrfToken = generateCsrfToken();
      return req.session.save((saveErr) => (saveErr ? reject(saveErr) : resolve(req.session.csrfToken)));
    });
  });
}

function timingSafeMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Protects state-changing requests using the session-bound synchronizer token.
 * Unauthenticated public API bootstrap endpoints (/api/v1/auth/login, forgot/reset-password)
 * do not carry an authenticated session cookie and are exempted only while unauthenticated.
 */
function verifyCsrf(req, _res, next) {
  if (!STATE_CHANGING_METHODS.has(req.method)) return next();

  const isPublicApiAuth =
    !req.session?.userId &&
    (req.path === '/api/v1/auth/login' ||
      req.path === '/api/v1/auth/forgot-password' ||
      req.path === '/api/v1/auth/reset-password');

  if (isPublicApiAuth) return next();

  const expected = req.session?.csrfToken;
  const provided = req.get('x-csrf-token') || req.body?._csrf;

  if (!expected || !provided || !timingSafeMatch(String(provided), String(expected))) {
    return next(new AppError(403, 'CSRF_INVALID', 'Invalid or missing CSRF token.'));
  }

  return next();
}

module.exports = {
  ensureCsrfToken,
  establishAuthenticatedSession,
  verifyCsrf
};
