const { query, withTransaction } = require('../../config/db');
const { AppError } = require('../../utils/apiResponse');
const { parseIsoDateOnly, parsePositiveInt } = require('../../middleware/validate');
const { recordAudit } = require('../audit/audit.service');

const INDICATOR_LABELS = {
  teachers_initial_trained: 'Teachers Trained (Initial)',
  teachers_review_trained: 'Teachers Trained (Review)',
  schools_visited: 'Schools Visited',
  teachers_cascaded: 'Teachers Reached (Cascading)',
  schools_enrolled: 'Schools Enrolled'
};

function normalizeIndicatorCode(raw) {
  const code = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
  if (!/^[a-z0-9_-]{2,80}$/.test(code)) {
    throw new AppError(422, 'INVALID_INDICATOR_CODE', 'indicator_code must be 2–80 lowercase alphanumeric/underscore/hyphen characters.');
  }
  return code;
}

function parseNullableTargetValue(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return null;
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0) {
    throw new AppError(422, 'INVALID_TARGET_VALUE', 'target_value must be blank (unconfirmed) or a non-negative integer.');
  }
  return num;
}

function parseOptionalPositiveId(raw, fieldName) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return null;
  }
  return parsePositiveInt(raw, fieldName);
}

async function listTargets({ queryParams = {}, allowedCountyIds = null } = {}) {
  const where = ['1=1'];
  const params = [];

  const includeInactive = queryParams.includeInactive === 'true' || queryParams.includeInactive === '1';
  if (!includeInactive) {
    where.push('pt.is_active = 1');
  }

  if (queryParams.indicator_code) {
    where.push('pt.indicator_code = ?');
    params.push(String(queryParams.indicator_code).trim().toLowerCase());
  }

  if (queryParams.reporting_period) {
    where.push('pt.reporting_period = ?');
    params.push(String(queryParams.reporting_period).trim());
  }

  if (queryParams.school_category_id !== undefined && queryParams.school_category_id !== '') {
    const catId = parsePositiveInt(queryParams.school_category_id, 'school_category_id');
    where.push('pt.school_category_id = ?');
    params.push(catId);
  }

  if (queryParams.county_id !== undefined && queryParams.county_id !== '') {
    const reqCountyId = parsePositiveInt(queryParams.county_id, 'county_id');
    if (Array.isArray(allowedCountyIds) && !allowedCountyIds.includes(reqCountyId)) {
      throw new AppError(403, 'SCOPE_FORBIDDEN', 'Access denied for targets in the requested county.');
    }
    where.push('pt.county_id = ?');
    params.push(reqCountyId);
  } else if (Array.isArray(allowedCountyIds)) {
    if (allowedCountyIds.length === 0) {
      where.push('pt.county_id IS NULL');
    } else {
      const placeholders = allowedCountyIds.map(() => '?').join(',');
      where.push(`(pt.county_id IS NULL OR pt.county_id IN (${placeholders}))`);
      params.push(...allowedCountyIds);
    }
  }

  return query(
    `SELECT pt.id, pt.indicator_code, pt.county_id,
            c.code AS county_code, c.name AS county_name,
            pt.school_category_id,
            sc.code AS school_category_code, sc.name AS school_category_name,
            pt.reporting_period, pt.target_value,
            DATE_FORMAT(pt.effective_date, '%Y-%m-%d') AS effective_date,
            pt.notes, pt.is_active,
            pt.created_by, u.full_name AS created_by_name,
            pt.created_at, pt.updated_at
     FROM project_targets pt
     LEFT JOIN counties c ON c.id = pt.county_id
     LEFT JOIN school_categories sc ON sc.id = pt.school_category_id
     LEFT JOIN users u ON u.id = pt.created_by
     WHERE ${where.join(' AND ')}
     ORDER BY pt.is_active DESC, pt.indicator_code ASC, (pt.county_id IS NOT NULL) ASC, pt.effective_date DESC, pt.id DESC`,
    params
  );
}

async function createTarget({ data, actorUserId, ipAddress }) {
  const indicatorCode = normalizeIndicatorCode(data.indicator_code);
  const countyId = parseOptionalPositiveId(data.county_id, 'county_id');
  const schoolCategoryId = parseOptionalPositiveId(data.school_category_id, 'school_category_id');
  const reportingPeriod = String(data.reporting_period || 'overall').trim().slice(0, 64) || 'overall';
  const targetValue = parseNullableTargetValue(data.target_value);
  const effectiveDate = parseIsoDateOnly(data.effective_date, 'effective_date', { defaultToday: true });
  const notes = data.notes !== undefined ? String(data.notes || '').trim().slice(0, 255) || null : null;

  return withTransaction(async (conn) => {
    if (countyId !== null) {
      const [countyRows] = await conn.execute('SELECT id FROM counties WHERE id = ? LIMIT 1', [countyId]);
      if (countyRows.length === 0) {
        throw new AppError(422, 'INVALID_COUNTY', 'Specified county_id does not exist.');
      }
    }
    if (schoolCategoryId !== null) {
      const [catRows] = await conn.execute('SELECT id FROM school_categories WHERE id = ? LIMIT 1', [schoolCategoryId]);
      if (catRows.length === 0) {
        throw new AppError(422, 'INVALID_SCHOOL_CATEGORY', 'Specified school_category_id does not exist.');
      }
    }

    const [res] = await conn.execute(
      `INSERT INTO project_targets
       (indicator_code, county_id, school_category_id, reporting_period, target_value, effective_date, notes, is_active, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      [indicatorCode, countyId, schoolCategoryId, reportingPeriod, targetValue, effectiveDate, notes, actorUserId]
    );

    await recordAudit({
      actorUserId,
      action: 'target.created',
      entityType: 'project_target',
      entityId: res.insertId,
      summary: {
        indicator_code: indicatorCode,
        county_id: countyId,
        school_category_id: schoolCategoryId,
        reporting_period: reportingPeriod,
        target_value: targetValue,
        effective_date: effectiveDate
      },
      ipAddress,
      conn
    });

    return {
      id: res.insertId,
      indicator_code: indicatorCode,
      county_id: countyId,
      school_category_id: schoolCategoryId,
      reporting_period: reportingPeriod,
      target_value: targetValue,
      effective_date: effectiveDate,
      notes,
      is_active: 1
    };
  });
}

async function updateTarget({ targetId, data, actorUserId, ipAddress }) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      `SELECT id, indicator_code, county_id, school_category_id, reporting_period,
              target_value, DATE_FORMAT(effective_date, '%Y-%m-%d') AS effective_date,
              notes, is_active
       FROM project_targets
       WHERE id = ? LIMIT 1 FOR UPDATE`,
      [targetId]
    );
    const current = rows[0];
    if (!current) {
      throw new AppError(404, 'TARGET_NOT_FOUND', 'Project target not found.');
    }

    const nextIndicator =
      data.indicator_code !== undefined ? normalizeIndicatorCode(data.indicator_code) : current.indicator_code;
    const nextPeriod =
      data.reporting_period !== undefined
        ? String(data.reporting_period || '').trim().slice(0, 64) || 'overall'
        : current.reporting_period;
    const nextValue =
      data.target_value !== undefined ? parseNullableTargetValue(data.target_value) : current.target_value;
    const nextEffective =
      data.effective_date !== undefined
        ? parseIsoDateOnly(data.effective_date, 'effective_date')
        : current.effective_date;
    const nextNotes =
      data.notes !== undefined ? String(data.notes || '').trim().slice(0, 255) || null : current.notes;
    const nextActive = data.is_active !== undefined ? (data.is_active ? 1 : 0) : current.is_active;

    await conn.execute(
      `UPDATE project_targets
       SET indicator_code = ?, reporting_period = ?, target_value = ?,
           effective_date = ?, notes = ?, is_active = ?
       WHERE id = ?`,
      [nextIndicator, nextPeriod, nextValue, nextEffective, nextNotes, nextActive, targetId]
    );

    await recordAudit({
      actorUserId,
      action: nextActive === 0 && current.is_active === 1 ? 'target.deactivated' : 'target.updated',
      entityType: 'project_target',
      entityId: targetId,
      summary: {
        before: {
          target_value: current.target_value,
          reporting_period: current.reporting_period,
          effective_date: current.effective_date,
          is_active: current.is_active
        },
        after: {
          target_value: nextValue,
          reporting_period: nextPeriod,
          effective_date: nextEffective,
          is_active: nextActive
        }
      },
      ipAddress,
      conn
    });

    return {
      id: Number(targetId),
      indicator_code: nextIndicator,
      county_id: current.county_id,
      school_category_id: current.school_category_id,
      reporting_period: nextPeriod,
      target_value: nextValue,
      effective_date: nextEffective,
      notes: nextNotes,
      is_active: nextActive
    };
  });
}

module.exports = {
  INDICATOR_LABELS,
  listTargets,
  createTarget,
  updateTarget
};
