const { AppError } = require('./apiResponse');

/**
 * Normalizes an optional identifier code (e.g., institution_code, tsc_number).
 * Coerces blank/whitespace strings to NULL so MySQL UNIQUE keys allow multiple records without codes.
 */
function normalizeOptionalCode(raw, { maxLength = 64, fieldName = 'code' } = {}) {
  if (raw === undefined || raw === null) return null;
  const cleaned = String(raw).trim().toUpperCase().replace(/\s+/g, '');
  if (!cleaned) return null;
  if (cleaned.length > maxLength) {
    throw new AppError(422, 'INVALID_CODE', `${fieldName} cannot exceed ${maxLength} characters.`);
  }
  return cleaned;
}

/**
 * Normalizes optional text fields: trims, collapses whitespace, coerces blank to NULL.
 */
function normalizeOptionalText(raw, { maxLength = 180, fieldName = 'field' } = {}) {
  if (raw === undefined || raw === null) return null;
  const cleaned = String(raw).trim().replace(/\s+/g, ' ');
  if (!cleaned) return null;
  if (cleaned.length > maxLength) {
    throw new AppError(422, 'FIELD_TOO_LONG', `${fieldName} cannot exceed ${maxLength} characters.`);
  }
  return cleaned;
}

/**
 * Normalizes an entity name (school or person) for deterministic duplicate screening.
 * Example: "St. Mary's Primary  School" -> "st marys primary school"
 */
function normalizeName(raw) {
  return String(raw || '')
    .toLowerCase()
    .replace(/['’`.]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalizes optional email address; coerces blank to NULL and validates basic format when present.
 */
function normalizeOptionalEmail(raw, fieldName = 'email') {
  if (raw === undefined || raw === null) return null;
  const cleaned = String(raw).trim().toLowerCase();
  if (!cleaned) return null;
  if (cleaned.length > 190 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned)) {
    throw new AppError(422, 'INVALID_EMAIL', `${fieldName} must be a valid email address.`);
  }
  return cleaned;
}

/**
 * Normalizes optional phone number; coerces blank to NULL.
 */
function normalizeOptionalPhone(raw, fieldName = 'phone') {
  if (raw === undefined || raw === null) return null;
  const cleaned = String(raw).trim().replace(/[\s()-]+/g, '');
  if (!cleaned) return null;
  if (cleaned.length > 40 || !/^\+?[0-9]{6,20}$/.test(cleaned)) {
    throw new AppError(422, 'INVALID_PHONE', `${fieldName} must be a valid phone number.`);
  }
  return cleaned;
}

const STOP_WORDS = new Set(['school', 'primary', 'secondary', 'high', 'mixed', 'day', 'boarding', 'girls', 'boys', 'junior', 'senior', 'academy', 'the', 'of']);

/**
 * Computes token similarity between two normalized names for fuzzy duplicate screening.
 * Returns a score between 0 and 1.
 */
function computeNameSimilarity(normA, normB) {
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;

  const tokensA = new Set(normA.split(' ').filter(Boolean));
  const tokensB = new Set(normB.split(' ').filter(Boolean));
  if (tokensA.size === 0 || tokensB.size === 0) return 0;

  let intersection = 0;
  for (const token of tokensA) {
    if (tokensB.has(token)) intersection += 1;
  }
  const dice = (2 * intersection) / (tokensA.size + tokensB.size);

  // Also check distinctive (non-generic) tokens so "Kasarani Primary" matches "Kasarani Primary School"
  const distinctA = [...tokensA].filter((t) => !STOP_WORDS.has(t));
  const distinctB = [...tokensB].filter((t) => !STOP_WORDS.has(t));
  if (distinctA.length > 0 && distinctB.length > 0) {
    const setB = new Set(distinctB);
    const distinctOverlap = distinctA.filter((t) => setB.has(t)).length;
    const distinctDice = (2 * distinctOverlap) / (distinctA.length + distinctB.length);
    if (distinctDice === 1 && (normA.includes(normB) || normB.includes(normA))) {
      return Math.max(dice, 0.9);
    }
    return Math.max(dice, distinctDice * 0.85);
  }

  return dice;
}

module.exports = {
  normalizeOptionalCode,
  normalizeOptionalText,
  normalizeName,
  normalizeOptionalEmail,
  normalizeOptionalPhone,
  computeNameSimilarity
};
