const { AppError } = require('../utils/apiResponse');

/**
 * Ensures required body fields exist and are non-empty strings/values.
 * @param {string[]} fields
 */
function requireFields(fields) {
  return (req, _res, next) => {
    const details = [];
    for (const field of fields) {
      const val = req.body?.[field];
      if (val === undefined || val === null || (typeof val === 'string' && val.trim() === '')) {
        details.push({ field, message: `${field} is required.` });
      }
    }
    if (details.length > 0) {
      return next(new AppError(422, 'VALIDATION_ERROR', 'Missing or invalid required fields.', details));
    }
    return next();
  };
}

/**
 * Parses positive integer route/query identifiers safely.
 */
function parsePositiveInt(value, fieldName = 'id') {
  const num = Number(value);
  if (!Number.isInteger(num) || num <= 0) {
    throw new AppError(422, 'INVALID_IDENTIFIER', `${fieldName} must be a positive integer.`);
  }
  return num;
}

/**
 * Validates and returns a strict YYYY-MM-DD calendar date string.
 */
function parseIsoDateOnly(value, fieldName = 'date', { defaultToday = false } = {}) {
  if (value === undefined || value === null || String(value).trim() === '') {
    if (defaultToday) {
      return new Date().toISOString().slice(0, 10);
    }
    throw new AppError(422, 'INVALID_DATE', `${fieldName} must be a valid YYYY-MM-DD date.`);
  }
  const str = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    throw new AppError(422, 'INVALID_DATE', `${fieldName} must be formatted as YYYY-MM-DD.`);
  }
  const parsed = new Date(`${str}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== str) {
    throw new AppError(422, 'INVALID_DATE', `${fieldName} is not a valid calendar date.`);
  }
  return str;
}

module.exports = {
  requireFields,
  parsePositiveInt,
  parseIsoDateOnly
};
