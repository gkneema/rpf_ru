const config = require('../config/env');

/**
 * Returns current UTC timestamp formatted for MySQL DATETIME (`YYYY-MM-DD HH:MM:SS`).
 */
function toMysqlUtcDatetime(input = new Date()) {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`Invalid date value: ${input}`);
  }
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * Formats a UTC Date or ISO/MySQL datetime string in East Africa Time (Africa/Nairobi).
 */
function formatNairobi(input, { includeTime = true } = {}) {
  if (!input) return '';
  let d;
  if (input instanceof Date) {
    d = input;
  } else if (typeof input === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(input)) {
    d = new Date(`${input.replace(' ', 'T')}Z`);
  } else {
    d = new Date(input);
  }
  if (Number.isNaN(d.getTime())) return '';

  const options = {
    timeZone: config.timezone,
    year: 'numeric',
    month: 'short',
    day: '2-digit'
  };
  if (includeTime) {
    options.hour = '2-digit';
    options.minute = '2-digit';
    options.hour12 = false;
  }
  return new Intl.DateTimeFormat('en-GB', options).format(d);
}

/**
 * Returns today's calendar date (YYYY-MM-DD) in Africa/Nairobi timezone.
 */
function todayNairobiIso(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: config.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(now);
}

/**
 * Normalizes pagination query parameters safely.
 */
function parsePagination(query = {}, defaults = { page: 1, limit: 25, maxLimit: 100 }) {
  const page = Math.max(1, Number.parseInt(query.page, 10) || defaults.page);
  const rawLimit = Number.parseInt(query.limit, 10) || defaults.limit;
  const limit = Math.min(defaults.maxLimit, Math.max(1, rawLimit));
  const offset = (page - 1) * limit;
  return { page, limit, offset };
}

module.exports = {
  toMysqlUtcDatetime,
  formatNairobi,
  todayNairobiIso,
  parsePagination
};
