const { query, withTransaction } = require('../../config/db');
const { AppError } = require('../../utils/apiResponse');
const { parsePagination, toMysqlUtcDatetime } = require('../../utils/dates');
const { parsePositiveInt, parseIsoDateOnly } = require('../../middleware/validate');
const { normalizeOptionalText } = require('../../utils/normalize');
const settingsService = require('../settings/settings.service');
const { recordAudit } = require('../audit/audit.service');

const VALID_IMPL_STATUSES = new Set(['not_started', 'in_progress', 'on_track', 'needs_support', 'completed']);
const VALID_VISIT_STATUSES = new Set(['active', 'cancelled']);
const VALID_FOLLOWUP_STATUSES = new Set(['open', 'in_progress', 'completed', 'overdue']);

function assertCountyAllowed(allowedCountyIds, countyId) {
  if (Array.isArray(allowedCountyIds) && !allowedCountyIds.includes(Number(countyId))) {
    throw new AppError(403, 'SCOPE_FORBIDDEN', 'Access denied for the requested county.');
  }
}

async function getMaxVisitsWithoutException() {
  const setting = await settingsService.getSetting('max_school_visits_without_exception');
  const val = Number(setting?.parsed_value);
  return Number.isInteger(val) && val >= 1 ? val : 2;
}

function enrichFollowUp(row) {
  const todayIso = new Date().toISOString().slice(0, 10);
  const isOverdue =
    row.status === 'overdue' ||
    ((row.status === 'open' || row.status === 'in_progress') && row.due_date < todayIso);
  return {
    ...row,
    is_overdue: isOverdue
  };
}

async function listVisits({ queryParams = {}, allowedCountyIds = null } = {}) {
  const { page, limit, offset } = parsePagination(queryParams);
  const where = ['1=1'];
  const params = [];

  const includeCancelled = queryParams.includeCancelled === 'true' || queryParams.includeCancelled === '1';
  if (!includeCancelled) {
    where.push("sv.status = 'active'");
  }

  if (queryParams.county_id !== undefined && queryParams.county_id !== '') {
    const reqCountyId = parsePositiveInt(queryParams.county_id, 'county_id');
    assertCountyAllowed(allowedCountyIds, reqCountyId);
    where.push('sv.county_id = ?');
    params.push(reqCountyId);
  } else if (Array.isArray(allowedCountyIds)) {
    if (allowedCountyIds.length === 0) {
      return { items: [], meta: { page, limit, total: 0 } };
    }
    const ph = allowedCountyIds.map(() => '?').join(',');
    where.push(`sv.county_id IN (${ph})`);
    params.push(...allowedCountyIds);
  }

  if (queryParams.school_id !== undefined && queryParams.school_id !== '') {
    where.push('sv.school_id = ?');
    params.push(parsePositiveInt(queryParams.school_id, 'school_id'));
  }

  if (queryParams.implementation_status && VALID_IMPL_STATUSES.has(queryParams.implementation_status)) {
    where.push('sv.implementation_status = ?');
    params.push(queryParams.implementation_status);
  }

  if (queryParams.search && String(queryParams.search).trim()) {
    const term = `%${String(queryParams.search).trim()}%`;
    where.push('(s.name LIKE ? OR sv.purpose LIKE ? OR u.full_name LIKE ?)');
    params.push(term, term, term);
  }

  const whereSql = where.join(' AND ');
  const countRows = await query(
    `SELECT COUNT(*) AS total
     FROM school_visits sv
     INNER JOIN schools s ON s.id = sv.school_id
     INNER JOIN users u ON u.id = sv.master_trainer_id
     WHERE ${whereSql}`,
    params
  );
  const total = Number(countRows[0]?.total || 0);

  const items = await query(
    `SELECT sv.id, sv.school_id, s.name AS school_name, s.institution_code AS school_code,
            sv.county_id, c.code AS county_code, c.name AS county_name,
            sc.name AS school_category_name,
            sv.master_trainer_id, u.full_name AS master_trainer_name,
            DATE_FORMAT(sv.visit_date, '%Y-%m-%d') AS visit_date,
            sv.visit_sequence, sv.purpose, sv.implementation_status,
            sv.is_exception, sv.exception_reason,
            sv.exception_approved_by, eu.full_name AS exception_approved_by_name,
            sv.status, sv.created_at, sv.updated_at,
            (SELECT COUNT(*) FROM visit_follow_up_actions fa WHERE fa.visit_id = sv.id) AS total_follow_ups,
            (SELECT COUNT(*) FROM visit_follow_up_actions fa WHERE fa.visit_id = sv.id AND fa.status <> 'completed') AS open_follow_ups,
            (SELECT COUNT(*) FROM visit_follow_up_actions fa WHERE fa.visit_id = sv.id AND fa.status <> 'completed' AND fa.due_date < UTC_DATE()) AS overdue_follow_ups
     FROM school_visits sv
     INNER JOIN schools s ON s.id = sv.school_id
     INNER JOIN counties c ON c.id = sv.county_id
     INNER JOIN school_categories sc ON sc.id = s.school_category_id
     INNER JOIN users u ON u.id = sv.master_trainer_id
     LEFT JOIN users eu ON eu.id = sv.exception_approved_by
     WHERE ${whereSql}
     ORDER BY sv.visit_date DESC, sv.id DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  return { items, meta: { page, limit, total } };
}

async function listSchoolsWithVisitCounts({ allowedCountyIds = null } = {}) {
  const where = ['s.is_active = 1'];
  const params = [];
  if (Array.isArray(allowedCountyIds)) {
    if (allowedCountyIds.length === 0) return [];
    const ph = allowedCountyIds.map(() => '?').join(',');
    where.push(`s.county_id IN (${ph})`);
    params.push(...allowedCountyIds);
  }
  return query(
    `SELECT s.id, s.name, s.county_id, c.code AS county_code, c.name AS county_name,
            (SELECT COUNT(*) FROM school_visits sv WHERE sv.school_id = s.id AND sv.status <> 'cancelled') AS active_visit_count
     FROM schools s
     INNER JOIN counties c ON c.id = s.county_id
     WHERE ${where.join(' AND ')}
     ORDER BY c.code ASC, s.name ASC
     LIMIT 300`,
    params
  );
}

async function getVisitById(visitId, { allowedCountyIds = null } = {}) {
  const rows = await query(
    `SELECT sv.id, sv.school_id, s.name AS school_name, s.institution_code AS school_code,
            sv.county_id, c.code AS county_code, c.name AS county_name,
            sc.name AS school_category_name,
            sv.master_trainer_id, u.full_name AS master_trainer_name,
            DATE_FORMAT(sv.visit_date, '%Y-%m-%d') AS visit_date,
            sv.visit_sequence, sv.purpose, sv.observations, sv.implementation_status,
            sv.recommendations, sv.is_exception, sv.exception_reason,
            sv.exception_approved_by, eu.full_name AS exception_approved_by_name,
            sv.status, sv.created_at, sv.updated_at
     FROM school_visits sv
     INNER JOIN schools s ON s.id = sv.school_id
     INNER JOIN counties c ON c.id = sv.county_id
     INNER JOIN school_categories sc ON sc.id = s.school_category_id
     INNER JOIN users u ON u.id = sv.master_trainer_id
     LEFT JOIN users eu ON eu.id = sv.exception_approved_by
     WHERE sv.id = ?
     LIMIT 1`,
    [visitId]
  );
  const visit = rows[0];
  if (!visit) {
    throw new AppError(404, 'VISIT_NOT_FOUND', 'School visit not found.');
  }
  assertCountyAllowed(allowedCountyIds, visit.county_id);

  const followUps = await query(
    `SELECT fa.id, fa.visit_id, fa.action_description, fa.owner_name,
            DATE_FORMAT(fa.due_date, '%Y-%m-%d') AS due_date,
            fa.status, fa.completion_notes, fa.completed_at, fa.created_at
     FROM visit_follow_up_actions fa
     WHERE fa.visit_id = ?
     ORDER BY (fa.status = 'completed') ASC, fa.due_date ASC, fa.id ASC`,
    [visitId]
  );

  return {
    ...visit,
    follow_ups: followUps.map(enrichFollowUp)
  };
}

/**
 * Records a new school visit enforcing the configurable 2-visit cap (FR-043–FR-045, Phase 0 #16).
 * Standard visits (<= cap) require `visits:write`.
 * 3rd+ visits (> cap) require `visits:exception` (Overall Project Supervisor or SA) + mandatory `exception_reason`.
 */
async function createVisit({ data, user, allowedCountyIds = null, ipAddress }) {
  const schoolId = parsePositiveInt(data.school_id, 'school_id');
  const visitDate = parseIsoDateOnly(data.visit_date, 'visit_date', { defaultToday: true });
  const purpose = normalizeOptionalText(data.purpose, { maxLength: 255, fieldName: 'purpose' });
  if (!purpose || purpose.length < 3) {
    throw new AppError(422, 'INVALID_PURPOSE', 'Visit purpose must be at least 3 characters.');
  }

  const implStatus = data.implementation_status
    ? String(data.implementation_status).trim().toLowerCase()
    : 'in_progress';
  if (!VALID_IMPL_STATUSES.has(implStatus)) {
    throw new AppError(
      422,
      'INVALID_IMPLEMENTATION_STATUS',
      `implementation_status must be one of: ${[...VALID_IMPL_STATUSES].join(', ')}.`
    );
  }

  const observations = normalizeOptionalText(data.observations, { maxLength: 5000, fieldName: 'observations' });
  const recommendations = normalizeOptionalText(data.recommendations, { maxLength: 5000, fieldName: 'recommendations' });
  const requestedException = data.is_exception === true || data.is_exception === 'true' || data.is_exception === '1';
  const exceptionReason = normalizeOptionalText(data.exception_reason, { maxLength: 300, fieldName: 'exception_reason' });

  const maxWithoutException = await getMaxVisitsWithoutException();

  return withTransaction(async (conn) => {
    // Lock school row to serialize visit count checks against concurrent requests
    const [schoolRows] = await conn.execute(
      'SELECT id, county_id, name, is_active FROM schools WHERE id = ? LIMIT 1 FOR UPDATE',
      [schoolId]
    );
    const school = schoolRows[0];
    if (!school) {
      throw new AppError(422, 'INVALID_SCHOOL', 'Specified school_id does not exist.');
    }
    assertCountyAllowed(allowedCountyIds, school.county_id);
    if (!school.is_active) {
      throw new AppError(409, 'SCHOOL_INACTIVE', 'Cannot record a visit for an inactive school.');
    }

    const [countRows] = await conn.execute(
      "SELECT COUNT(*) AS cnt FROM school_visits WHERE school_id = ? AND status <> 'cancelled'",
      [schoolId]
    );
    const nonCancelledCount = Number(countRows[0]?.cnt || 0);
    const visitSequence = nonCancelledCount + 1;
    const exceedsCap = nonCancelledCount >= maxWithoutException;

    let isException = 0;
    let exceptionApprovedBy = null;
    let savedExceptionReason = null;

    if (exceedsCap) {
      if (!user.permissions.has('visits:exception')) {
        throw new AppError(
          409,
          'VISIT_CAP_EXCEEDED',
          `School "${school.name}" already has ${nonCancelledCount} active visit(s) (cap: ${maxWithoutException}). Only an Overall Project Supervisor or SA can authorize an additional visit exception.`
        );
      }
      if (!requestedException || !exceptionReason || exceptionReason.length < 5) {
        throw new AppError(
          422,
          'EXCEPTION_REASON_REQUIRED',
          `Visit #${visitSequence} exceeds the ${maxWithoutException}-visit cap. Set is_exception=true and provide an exception_reason (min 5 characters).`
        );
      }
      isException = 1;
      exceptionApprovedBy = user.id;
      savedExceptionReason = exceptionReason;
    } else if (!user.permissions.has('visits:write')) {
      throw new AppError(
        403,
        'FORBIDDEN',
        'Standard school visits require visits:write permission (visits:exception applies only to visits beyond the cap).'
      );
    }

    const masterTrainerId =
      data.master_trainer_id !== undefined && data.master_trainer_id !== null && String(data.master_trainer_id).trim() !== ''
        ? parsePositiveInt(data.master_trainer_id, 'master_trainer_id')
        : user.id;

    if (masterTrainerId !== user.id) {
      const [uRows] = await conn.execute('SELECT id, is_active FROM users WHERE id = ? LIMIT 1', [masterTrainerId]);
      if (!uRows[0] || !uRows[0].is_active) {
        throw new AppError(422, 'INVALID_TRAINER', 'Specified master_trainer_id must reference an active user.');
      }
    }

    const [insertRes] = await conn.execute(
      `INSERT INTO school_visits
       (school_id, county_id, master_trainer_id, visit_date, visit_sequence, purpose,
        observations, implementation_status, recommendations,
        is_exception, exception_reason, exception_approved_by, status, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      [
        schoolId,
        school.county_id,
        masterTrainerId,
        visitDate,
        visitSequence,
        purpose,
        observations,
        implStatus,
        recommendations,
        isException,
        savedExceptionReason,
        exceptionApprovedBy,
        user.id
      ]
    );

    await recordAudit({
      actorUserId: user.id,
      action: isException ? 'school_visit.exception_created' : 'school_visit.created',
      entityType: 'school_visit',
      entityId: insertRes.insertId,
      summary: {
        school_id: schoolId,
        county_id: school.county_id,
        visit_sequence: visitSequence,
        visit_date: visitDate,
        is_exception: Boolean(isException),
        exception_reason: savedExceptionReason
      },
      ipAddress,
      conn
    });

    return {
      id: insertRes.insertId,
      school_id: schoolId,
      county_id: Number(school.county_id),
      master_trainer_id: masterTrainerId,
      visit_date: visitDate,
      visit_sequence: visitSequence,
      purpose,
      observations,
      implementation_status: implStatus,
      recommendations,
      is_exception: isException,
      exception_reason: savedExceptionReason,
      exception_approved_by: exceptionApprovedBy,
      status: 'active'
    };
  });
}

async function updateVisit({ visitId, data, user, allowedCountyIds = null, ipAddress }) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      `SELECT id, school_id, county_id, DATE_FORMAT(visit_date, '%Y-%m-%d') AS visit_date,
              purpose, observations, implementation_status, recommendations, status
       FROM school_visits
       WHERE id = ?
       LIMIT 1 FOR UPDATE`,
      [visitId]
    );
    const current = rows[0];
    if (!current) {
      throw new AppError(404, 'VISIT_NOT_FOUND', 'School visit not found.');
    }
    assertCountyAllowed(allowedCountyIds, current.county_id);

    const nextDate = data.visit_date !== undefined ? parseIsoDateOnly(data.visit_date, 'visit_date') : current.visit_date;
    const nextPurpose =
      data.purpose !== undefined ? normalizeOptionalText(data.purpose, { maxLength: 255, fieldName: 'purpose' }) : current.purpose;
    if (!nextPurpose || nextPurpose.length < 3) {
      throw new AppError(422, 'INVALID_PURPOSE', 'Visit purpose must be at least 3 characters.');
    }

    const nextImpl =
      data.implementation_status !== undefined
        ? String(data.implementation_status).trim().toLowerCase()
        : current.implementation_status;
    if (!VALID_IMPL_STATUSES.has(nextImpl)) {
      throw new AppError(422, 'INVALID_IMPLEMENTATION_STATUS', 'Invalid implementation_status.');
    }

    const nextStatus = data.status !== undefined ? String(data.status).trim().toLowerCase() : current.status;
    if (!VALID_VISIT_STATUSES.has(nextStatus)) {
      throw new AppError(422, 'INVALID_STATUS', 'status must be active or cancelled.');
    }

    const nextObs =
      data.observations !== undefined
        ? normalizeOptionalText(data.observations, { maxLength: 5000, fieldName: 'observations' })
        : current.observations;
    const nextRec =
      data.recommendations !== undefined
        ? normalizeOptionalText(data.recommendations, { maxLength: 5000, fieldName: 'recommendations' })
        : current.recommendations;

    await conn.execute(
      `UPDATE school_visits
       SET visit_date = ?, purpose = ?, observations = ?, implementation_status = ?, recommendations = ?, status = ?
       WHERE id = ?`,
      [nextDate, nextPurpose, nextObs, nextImpl, nextRec, nextStatus, visitId]
    );

    await recordAudit({
      actorUserId: user.id,
      action: nextStatus === 'cancelled' && current.status !== 'cancelled' ? 'school_visit.cancelled' : 'school_visit.updated',
      entityType: 'school_visit',
      entityId: visitId,
      summary: {
        before: { implementation_status: current.implementation_status, status: current.status },
        after: { implementation_status: nextImpl, status: nextStatus }
      },
      ipAddress,
      conn
    });

    return {
      id: Number(visitId),
      school_id: Number(current.school_id),
      county_id: Number(current.county_id),
      visit_date: nextDate,
      purpose: nextPurpose,
      observations: nextObs,
      implementation_status: nextImpl,
      recommendations: nextRec,
      status: nextStatus
    };
  });
}

async function addFollowUpAction({ visitId, data, user, allowedCountyIds = null, ipAddress }) {
  const description = normalizeOptionalText(data.action_description, { maxLength: 400, fieldName: 'action_description' });
  const ownerName = normalizeOptionalText(data.owner_name, { maxLength: 150, fieldName: 'owner_name' });
  const dueDate = parseIsoDateOnly(data.due_date, 'due_date');

  if (!description || description.length < 3) {
    throw new AppError(422, 'INVALID_DESCRIPTION', 'action_description must be at least 3 characters.');
  }
  if (!ownerName || ownerName.length < 2) {
    throw new AppError(422, 'INVALID_OWNER', 'owner_name must be at least 2 characters.');
  }

  return withTransaction(async (conn) => {
    const [visitRows] = await conn.execute('SELECT id, county_id, status FROM school_visits WHERE id = ? LIMIT 1', [visitId]);
    const visit = visitRows[0];
    if (!visit) {
      throw new AppError(404, 'VISIT_NOT_FOUND', 'School visit not found.');
    }
    assertCountyAllowed(allowedCountyIds, visit.county_id);
    if (visit.status === 'cancelled') {
      throw new AppError(409, 'VISIT_CANCELLED', 'Cannot add follow-up actions to a cancelled visit.');
    }

    const [res] = await conn.execute(
      `INSERT INTO visit_follow_up_actions
       (visit_id, action_description, owner_name, due_date, status, created_by)
       VALUES (?, ?, ?, ?, 'open', ?)`,
      [visitId, description, ownerName, dueDate, user.id]
    );

    await recordAudit({
      actorUserId: user.id,
      action: 'visit_follow_up.created',
      entityType: 'visit_follow_up',
      entityId: res.insertId,
      summary: { visit_id: Number(visitId), owner_name: ownerName, due_date: dueDate },
      ipAddress,
      conn
    });

    return enrichFollowUp({
      id: res.insertId,
      visit_id: Number(visitId),
      action_description: description,
      owner_name: ownerName,
      due_date: dueDate,
      status: 'open',
      completion_notes: null,
      completed_at: null
    });
  });
}

async function updateFollowUpAction({ visitId, actionId, data, user, allowedCountyIds = null, ipAddress }) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      `SELECT fa.id, fa.visit_id, fa.action_description, fa.owner_name,
              DATE_FORMAT(fa.due_date, '%Y-%m-%d') AS due_date,
              fa.status, fa.completion_notes, fa.completed_at, sv.county_id
       FROM visit_follow_up_actions fa
       INNER JOIN school_visits sv ON sv.id = fa.visit_id
       WHERE fa.id = ? AND fa.visit_id = ?
       LIMIT 1 FOR UPDATE`,
      [actionId, visitId]
    );
    const current = rows[0];
    if (!current) {
      throw new AppError(404, 'FOLLOW_UP_NOT_FOUND', 'Follow-up action not found for this visit.');
    }
    assertCountyAllowed(allowedCountyIds, current.county_id);

    const nextStatus = data.status !== undefined ? String(data.status).trim().toLowerCase() : current.status;
    if (!VALID_FOLLOWUP_STATUSES.has(nextStatus)) {
      throw new AppError(422, 'INVALID_STATUS', 'Follow-up status must be open, in_progress, completed, or overdue.');
    }
    const nextNotes =
      data.completion_notes !== undefined
        ? normalizeOptionalText(data.completion_notes, { maxLength: 400, fieldName: 'completion_notes' })
        : current.completion_notes;
    const nextDueDate = data.due_date !== undefined ? parseIsoDateOnly(data.due_date, 'due_date') : current.due_date;
    const nextOwner =
      data.owner_name !== undefined
        ? normalizeOptionalText(data.owner_name, { maxLength: 150, fieldName: 'owner_name' })
        : current.owner_name;

    const completedAt =
      nextStatus === 'completed'
        ? current.completed_at
          ? toMysqlUtcDatetime(current.completed_at)
          : toMysqlUtcDatetime()
        : null;

    await conn.execute(
      `UPDATE visit_follow_up_actions
       SET status = ?, completion_notes = ?, due_date = ?, owner_name = ?, completed_at = ?
       WHERE id = ?`,
      [nextStatus, nextNotes, nextDueDate, nextOwner, completedAt, actionId]
    );

    await recordAudit({
      actorUserId: user.id,
      action: 'visit_follow_up.updated',
      entityType: 'visit_follow_up',
      entityId: actionId,
      summary: {
        visit_id: Number(visitId),
        before: { status: current.status },
        after: { status: nextStatus, completion_notes: nextNotes }
      },
      ipAddress,
      conn
    });

    return enrichFollowUp({
      id: Number(actionId),
      visit_id: Number(visitId),
      action_description: current.action_description,
      owner_name: nextOwner,
      due_date: nextDueDate,
      status: nextStatus,
      completion_notes: nextNotes,
      completed_at: completedAt
    });
  });
}

module.exports = {
  getMaxVisitsWithoutException,
  listVisits,
  listSchoolsWithVisitCounts,
  getVisitById,
  createVisit,
  updateVisit,
  addFollowUpAction,
  updateFollowUpAction
};
