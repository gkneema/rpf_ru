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

module.exports = {
  requireFields,
  parsePositiveInt
};
