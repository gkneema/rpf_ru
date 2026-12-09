const { query, withTransaction } = require('../../config/db');
const { AppError } = require('../../utils/apiResponse');
const { parsePagination } = require('../../utils/dates');
const { parsePositiveInt, parseIsoDateOnly } = require('../../middleware/validate');
const { normalizeOptionalText } = require('../../utils/normalize');
const { recordAudit } = require('../audit/audit.service');

const VALID_STATUSES = new Set(['active', 'cancelled']);

function assertCountyAllowed(allowedCountyIds, countyId) {
  if (Array.isArray(allowedCountyIds) && !allowedCountyIds.includes(Number(countyId))) {
    throw new AppError(403, 'SCOPE_FORBIDDEN', 'Access denied for the requested county.');
  }
}

function parseNonNegativeInt(raw, fieldName = 'reported_participant_count') {
  if (raw === undefined || raw === null || String(raw).trim() === '') return 0;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 0) {
    throw new AppError(422, 'INVALID_NUMBER', `${fieldName} must be a non-negative integer.`);
  }
  return num;
}

async function listCascadingSessions({ queryParams = {}, allowedCountyIds = null } = {}) {
  const { page, limit, offset } = parsePagination(queryParams);
  const where = ['1=1'];
  const params = [];

  const includeCancelled = queryParams.includeCancelled === 'true' || queryParams.includeCancelled === '1';
  if (!includeCancelled) {
    where.push("cs.status = 'active'");
  }

  if (queryParams.county_id !== undefined && queryParams.county_id !== '') {
    const reqCountyId = parsePositiveInt(queryParams.county_id, 'county_id');
    assertCountyAllowed(allowedCountyIds, reqCountyId);
    where.push('cs.county_id = ?');
    params.push(reqCountyId);
  } else if (Array.isArray(allowedCountyIds)) {
    if (allowedCountyIds.length === 0) {
      return {
        items: [],
        summary: { active_sessions: 0, distinct_recipients_reached: 0, total_reported_count: 0, flagged_sessions: 0 },
        meta: { page, limit, total: 0 }
      };
    }
    const ph = allowedCountyIds.map(() => '?').join(',');
    where.push(`cs.county_id IN (${ph})`);
    params.push(...allowedCountyIds);
  }

  if (queryParams.flaggedOnly === 'true' || queryParams.flaggedOnly === '1') {
    where.push('cs.duplicate_flag_reason IS NOT NULL');
  }

  if (queryParams.search && String(queryParams.search).trim()) {
    const term = `%${String(queryParams.search).trim()}%`;
    where.push('(ct.full_name LIKE ? OR s.name LIKE ? OR cs.topics_covered LIKE ?)');
    params.push(term, term, term);
  }

  const whereSql = where.join(' AND ');
  const [countRows, summaryRows, distinctRows, items] = await Promise.all([
    query(
      `SELECT COUNT(*) AS total
       FROM cascading_sessions cs
       INNER JOIN teachers ct ON ct.id = cs.conducting_teacher_id
       INNER JOIN schools s ON s.id = cs.school_id_snapshot
       WHERE ${whereSql}`,
      params
    ),
    query(
      `SELECT COUNT(*) AS active_sessions,
              COALESCE(SUM(cs.reported_participant_count), 0) AS total_reported_count,
              SUM(cs.duplicate_flag_reason IS NOT NULL) AS flagged_sessions
       FROM cascading_sessions cs
       INNER JOIN teachers ct ON ct.id = cs.conducting_teacher_id
       INNER JOIN schools s ON s.id = cs.school_id_snapshot
       WHERE ${whereSql}`,
      params
    ),
    query(
      `SELECT COUNT(DISTINCT cp.recipient_teacher_id) AS distinct_recipients
       FROM cascading_participants cp
       INNER JOIN cascading_sessions cs ON cs.id = cp.session_id
       INNER JOIN teachers ct ON ct.id = cs.conducting_teacher_id
       INNER JOIN schools s ON s.id = cs.school_id_snapshot
       WHERE ${whereSql}`,
      params
    ),
    query(
      `SELECT cs.id, cs.county_id, c.code AS county_code, c.name AS county_name,
              cs.school_id_snapshot, s.name AS school_name_snapshot,
              cs.school_category_id_snapshot, sc.name AS school_category_name_snapshot,
              cs.conducting_teacher_id, ct.full_name AS conducting_teacher_name, ct.tsc_number AS conducting_teacher_tsc,
              DATE_FORMAT(cs.session_date, '%Y-%m-%d') AS session_date,
              cs.topics_covered, cs.reported_participant_count, cs.notes,
              cs.duplicate_flag_reason, cs.status,
              cs.entered_by, eu.full_name AS entered_by_name,
              cs.created_at,
              (SELECT COUNT(*) FROM cascading_participants cp WHERE cp.session_id = cs.id) AS named_recipient_count
       FROM cascading_sessions cs
       INNER JOIN counties c ON c.id = cs.county_id
       INNER JOIN schools s ON s.id = cs.school_id_snapshot
       INNER JOIN school_categories sc ON sc.id = cs.school_category_id_snapshot
       INNER JOIN teachers ct ON ct.id = cs.conducting_teacher_id
       LEFT JOIN users eu ON eu.id = cs.entered_by
       WHERE ${whereSql}
       ORDER BY cs.session_date DESC, cs.id DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    )
  ]);

  const total = Number(countRows[0]?.total || 0);
  return {
    items,
    summary: {
      active_sessions: Number(summaryRows[0]?.active_sessions || 0),
      distinct_recipients_reached: Number(distinctRows[0]?.distinct_recipients || 0),
      total_reported_count: Number(summaryRows[0]?.total_reported_count || 0),
      flagged_sessions: Number(summaryRows[0]?.flagged_sessions || 0)
    },
    meta: { page, limit, total }
  };
}

async function getCascadingSessionById(sessionId, { allowedCountyIds = null } = {}) {
  const rows = await query(
    `SELECT cs.id, cs.county_id, c.code AS county_code, c.name AS county_name,
            cs.school_id_snapshot, s.name AS school_name_snapshot,
            cs.school_category_id_snapshot, sc.name AS school_category_name_snapshot,
            cs.conducting_teacher_id, ct.full_name AS conducting_teacher_name, ct.tsc_number AS conducting_teacher_tsc,
            DATE_FORMAT(cs.session_date, '%Y-%m-%d') AS session_date,
            cs.topics_covered, cs.reported_participant_count, cs.notes,
            cs.duplicate_flag_reason, cs.status,
            cs.entered_by, eu.full_name AS entered_by_name,
            cs.created_at, cs.updated_at
     FROM cascading_sessions cs
     INNER JOIN counties c ON c.id = cs.county_id
     INNER JOIN schools s ON s.id = cs.school_id_snapshot
     INNER JOIN school_categories sc ON sc.id = cs.school_category_id_snapshot
     INNER JOIN teachers ct ON ct.id = cs.conducting_teacher_id
     LEFT JOIN users eu ON eu.id = cs.entered_by
     WHERE cs.id = ?
     LIMIT 1`,
    [sessionId]
  );
  const session = rows[0];
  if (!session) {
    throw new AppError(404, 'SESSION_NOT_FOUND', 'Cascading session not found.');
  }
  assertCountyAllowed(allowedCountyIds, session.county_id);

  const [participants, availableRecipients] = await Promise.all([
    query(
      `SELECT cp.id, cp.session_id, cp.recipient_teacher_id,
              rt.full_name AS recipient_name, rt.tsc_number AS recipient_tsc,
              cp.school_id_snapshot, rs.name AS school_name_snapshot,
              cp.school_category_id_snapshot, rsc.name AS school_category_name_snapshot,
              rt.school_id AS current_school_id, cs2.name AS current_school_name,
              (SELECT COUNT(*) FROM cascading_participants cp2
               INNER JOIN cascading_sessions cs3 ON cs3.id = cp2.session_id
               WHERE cp2.recipient_teacher_id = cp.recipient_teacher_id
                 AND cp2.session_id <> cp.session_id
                 AND cs3.status = 'active') AS other_sessions_count,
              cp.created_at
       FROM cascading_participants cp
       INNER JOIN teachers rt ON rt.id = cp.recipient_teacher_id
       INNER JOIN schools rs ON rs.id = cp.school_id_snapshot
       INNER JOIN school_categories rsc ON rsc.id = cp.school_category_id_snapshot
       INNER JOIN schools cs2 ON cs2.id = rt.school_id
       WHERE cp.session_id = ?
       ORDER BY rs.name ASC, rt.full_name ASC`,
      [sessionId]
    ),
    query(
      `SELECT t.id, t.full_name, t.tsc_number, s.name AS school_name
       FROM teachers t
       INNER JOIN schools s ON s.id = t.school_id
       WHERE t.is_active = 1 AND s.is_active = 1 AND s.county_id = ?
         AND t.id <> ?
         AND NOT EXISTS (
           SELECT 1 FROM cascading_participants cp
           WHERE cp.session_id = ? AND cp.recipient_teacher_id = t.id
         )
       ORDER BY s.name ASC, t.full_name ASC
       LIMIT 300`,
      [session.county_id, session.conducting_teacher_id, sessionId]
    )
  ]);

  return {
    ...session,
    named_recipient_count: participants.length,
    participants,
    available_recipients: availableRecipients
  };
}

async function listEligibleConductingTeachers({ allowedCountyIds = null } = {}) {
  const where = ['t.is_active = 1', 's.is_active = 1'];
  const params = [];
  if (Array.isArray(allowedCountyIds)) {
    if (allowedCountyIds.length === 0) return [];
    const ph = allowedCountyIds.map(() => '?').join(',');
    where.push(`s.county_id IN (${ph})`);
    params.push(...allowedCountyIds);
  }
  return query(
    `SELECT t.id, t.full_name, t.tsc_number, s.name AS school_name, c.code AS county_code
     FROM teachers t
     INNER JOIN schools s ON s.id = t.school_id
     INNER JOIN counties c ON c.id = s.county_id
     WHERE ${where.join(' AND ')}
     ORDER BY c.code ASC, s.name ASC, t.full_name ASC
     LIMIT 300`,
    params
  );
}

/**
 * Creates a curriculum cascading session with historical school/category snapshotting (Phase 0 #15)
 * and duplicate-session screening/flagging (FR-055, FR-056).
 */
async function createCascadingSession({ data, user, allowedCountyIds = null, ipAddress }) {
  const conductingTeacherId = parsePositiveInt(data.conducting_teacher_id, 'conducting_teacher_id');
  const sessionDate = parseIsoDateOnly(data.session_date, 'session_date', { defaultToday: true });
  const topicsCovered = normalizeOptionalText(data.topics_covered, { maxLength: 500, fieldName: 'topics_covered' });
  if (!topicsCovered || topicsCovered.length < 3) {
    throw new AppError(422, 'INVALID_TOPICS', 'topics_covered must be at least 3 characters.');
  }

  const reportedCount = parseNonNegativeInt(data.reported_participant_count, 'reported_participant_count');
  const notes = normalizeOptionalText(data.notes, { maxLength: 3000, fieldName: 'notes' });
  const confirmDuplicate = data.confirm_duplicate === true || data.confirm_duplicate === 'true';
  const duplicateFlagReason = normalizeOptionalText(data.duplicate_flag_reason, {
    maxLength: 300,
    fieldName: 'duplicate_flag_reason'
  });

  return withTransaction(async (conn) => {
    const [teacherRows] = await conn.execute(
      `SELECT t.id, t.full_name, t.school_id, t.school_category_id, t.is_active,
              s.county_id, s.name AS school_name, s.is_active AS school_active
       FROM teachers t
       INNER JOIN schools s ON s.id = t.school_id
       WHERE t.id = ?
       LIMIT 1`,
      [conductingTeacherId]
    );
    const teacher = teacherRows[0];
    if (!teacher || !teacher.is_active || !teacher.school_active) {
      throw new AppError(422, 'INVALID_TEACHER', 'Conducting teacher does not exist or is inactive.');
    }
    assertCountyAllowed(allowedCountyIds, teacher.county_id);

    // Duplicate session detection: same conducting teacher OR same school on the same session_date
    const [dupes] = await conn.execute(
      `SELECT cs.id, DATE_FORMAT(cs.session_date, '%Y-%m-%d') AS session_date,
              cs.topics_covered, ct.full_name AS conducting_teacher_name, s.name AS school_name
       FROM cascading_sessions cs
       INNER JOIN teachers ct ON ct.id = cs.conducting_teacher_id
       INNER JOIN schools s ON s.id = cs.school_id_snapshot
       WHERE cs.status = 'active'
         AND cs.session_date = ?
         AND (cs.conducting_teacher_id = ? OR cs.school_id_snapshot = ?)
       LIMIT 5`,
      [sessionDate, conductingTeacherId, teacher.school_id]
    );

    let savedFlagReason = null;
    if (dupes.length > 0) {
      if (!confirmDuplicate) {
        throw new AppError(
          409,
          'POTENTIAL_DUPLICATE_SESSION',
          `An active cascading session already exists for ${teacher.school_name} or ${teacher.full_name} on ${sessionDate}. Confirm with a duplicate_flag_reason to record a distinct session.`,
          dupes
        );
      }
      if (!duplicateFlagReason || duplicateFlagReason.length < 5) {
        throw new AppError(
          422,
          'DUPLICATE_REASON_REQUIRED',
          'A duplicate_flag_reason (min 5 characters) is required when confirming a same-day cascading session.'
        );
      }
      savedFlagReason = duplicateFlagReason;
    }

    const [insertRes] = await conn.execute(
      `INSERT INTO cascading_sessions
       (county_id, school_id_snapshot, school_category_id_snapshot, conducting_teacher_id,
        session_date, topics_covered, reported_participant_count, notes, duplicate_flag_reason, status, entered_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
      [
        teacher.county_id,
        teacher.school_id,
        teacher.school_category_id,
        conductingTeacherId,
        sessionDate,
        topicsCovered,
        reportedCount,
        notes,
        savedFlagReason,
        user.id
      ]
    );

    await recordAudit({
      actorUserId: user.id,
      action: savedFlagReason ? 'cascading_session.created_flagged' : 'cascading_session.created',
      entityType: 'cascading_session',
      entityId: insertRes.insertId,
      summary: {
        county_id: Number(teacher.county_id),
        school_id_snapshot: Number(teacher.school_id),
        conducting_teacher_id: conductingTeacherId,
        session_date: sessionDate,
        reported_participant_count: reportedCount,
        duplicate_flag_reason: savedFlagReason
      },
      ipAddress,
      conn
    });

    return {
      id: insertRes.insertId,
      county_id: Number(teacher.county_id),
      school_id_snapshot: Number(teacher.school_id),
      school_category_id_snapshot: Number(teacher.school_category_id),
      conducting_teacher_id: conductingTeacherId,
      session_date: sessionDate,
      topics_covered: topicsCovered,
      reported_participant_count: reportedCount,
      notes,
      duplicate_flag_reason: savedFlagReason,
      status: 'active'
    };
  });
}

async function updateCascadingSession({ sessionId, data, user, allowedCountyIds = null, ipAddress }) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      `SELECT id, county_id, DATE_FORMAT(session_date, '%Y-%m-%d') AS session_date,
              topics_covered, reported_participant_count, notes, status
       FROM cascading_sessions
       WHERE id = ?
       LIMIT 1 FOR UPDATE`,
      [sessionId]
    );
    const current = rows[0];
    if (!current) {
      throw new AppError(404, 'SESSION_NOT_FOUND', 'Cascading session not found.');
    }
    assertCountyAllowed(allowedCountyIds, current.county_id);

    const nextDate = data.session_date !== undefined ? parseIsoDateOnly(data.session_date, 'session_date') : current.session_date;
    const nextTopics =
      data.topics_covered !== undefined
        ? normalizeOptionalText(data.topics_covered, { maxLength: 500, fieldName: 'topics_covered' })
        : current.topics_covered;
    if (!nextTopics || nextTopics.length < 3) {
      throw new AppError(422, 'INVALID_TOPICS', 'topics_covered must be at least 3 characters.');
    }
    const nextCount =
      data.reported_participant_count !== undefined
        ? parseNonNegativeInt(data.reported_participant_count, 'reported_participant_count')
        : Number(current.reported_participant_count);
    const nextNotes =
      data.notes !== undefined ? normalizeOptionalText(data.notes, { maxLength: 3000, fieldName: 'notes' }) : current.notes;
    const nextStatus = data.status !== undefined ? String(data.status).trim().toLowerCase() : current.status;
    if (!VALID_STATUSES.has(nextStatus)) {
      throw new AppError(422, 'INVALID_STATUS', 'status must be active or cancelled.');
    }

    await conn.execute(
      `UPDATE cascading_sessions
       SET session_date = ?, topics_covered = ?, reported_participant_count = ?, notes = ?, status = ?
       WHERE id = ?`,
      [nextDate, nextTopics, nextCount, nextNotes, nextStatus, sessionId]
    );

    await recordAudit({
      actorUserId: user.id,
      action: nextStatus === 'cancelled' && current.status !== 'cancelled' ? 'cascading_session.cancelled' : 'cascading_session.updated',
      entityType: 'cascading_session',
      entityId: sessionId,
      summary: {
        before: { reported_participant_count: current.reported_participant_count, status: current.status },
        after: { reported_participant_count: nextCount, status: nextStatus }
      },
      ipAddress,
      conn
    });

    return {
      id: Number(sessionId),
      county_id: Number(current.county_id),
      session_date: nextDate,
      topics_covered: nextTopics,
      reported_participant_count: nextCount,
      notes: nextNotes,
      status: nextStatus
    };
  });
}

async function addCascadingRecipients({ sessionId, data, user, allowedCountyIds = null, ipAddress }) {
  const isSingle = data.recipient_teacher_id !== undefined && !Array.isArray(data.recipient_teacher_ids);
  const rawIds = Array.isArray(data.recipient_teacher_ids) ? data.recipient_teacher_ids : [data.recipient_teacher_id];
  const recipientIds = [...new Set(rawIds.map((id) => parsePositiveInt(id, 'recipient_teacher_id')))];
  if (recipientIds.length === 0) {
    throw new AppError(422, 'VALIDATION_ERROR', 'At least one recipient_teacher_id is required.');
  }

  return withTransaction(async (conn) => {
    const [sessionRows] = await conn.execute(
      'SELECT id, county_id, conducting_teacher_id, reported_participant_count, status FROM cascading_sessions WHERE id = ? LIMIT 1 FOR UPDATE',
      [sessionId]
    );
    const session = sessionRows[0];
    if (!session) {
      throw new AppError(404, 'SESSION_NOT_FOUND', 'Cascading session not found.');
    }
    assertCountyAllowed(allowedCountyIds, session.county_id);
    if (session.status === 'cancelled') {
      throw new AppError(409, 'SESSION_CANCELLED', 'Cannot add recipients to a cancelled cascading session.');
    }

    if (recipientIds.includes(Number(session.conducting_teacher_id))) {
      throw new AppError(422, 'SELF_CASCADING_INVALID', 'The conducting teacher cannot be recorded as a recipient of their own session.');
    }

    const ph = recipientIds.map(() => '?').join(',');
    const [teacherRows] = await conn.execute(
      `SELECT t.id, t.full_name, t.school_id, t.school_category_id, t.is_active,
              s.county_id, s.is_active AS school_active
       FROM teachers t
       INNER JOIN schools s ON s.id = t.school_id
       WHERE t.id IN (${ph})`,
      recipientIds
    );
    const teacherById = new Map(teacherRows.map((t) => [Number(t.id), t]));

    for (const rid of recipientIds) {
      const t = teacherById.get(rid);
      if (!t || !t.is_active || !t.school_active) {
        throw new AppError(422, 'INVALID_TEACHER', `Recipient teacher #${rid} does not exist or is inactive.`);
      }
      if (Number(t.county_id) !== Number(session.county_id)) {
        throw new AppError(422, 'TEACHER_COUNTY_MISMATCH', `Teacher "${t.full_name}" does not belong to this session's county.`);
      }
    }

    const [existingRows] = await conn.execute(
      `SELECT recipient_teacher_id FROM cascading_participants WHERE session_id = ? AND recipient_teacher_id IN (${ph})`,
      [sessionId, ...recipientIds]
    );
    const alreadyAdded = new Set(existingRows.map((r) => Number(r.recipient_teacher_id)));
    if (isSingle && alreadyAdded.has(recipientIds[0])) {
      throw new AppError(409, 'ALREADY_ADDED', 'This teacher is already recorded in this cascading session.');
    }

    const added = [];
    let skippedCount = 0;
    for (const rid of recipientIds) {
      if (alreadyAdded.has(rid)) {
        skippedCount += 1;
        continue;
      }
      const t = teacherById.get(rid);
      const [res] = await conn.execute(
        `INSERT INTO cascading_participants
         (session_id, recipient_teacher_id, school_id_snapshot, school_category_id_snapshot)
         VALUES (?, ?, ?, ?)`,
        [sessionId, rid, t.school_id, t.school_category_id]
      );
      added.push({
        id: res.insertId,
        session_id: Number(sessionId),
        recipient_teacher_id: rid,
        school_id_snapshot: Number(t.school_id),
        school_category_id_snapshot: Number(t.school_category_id)
      });
    }

    // Keep reported_participant_count at least equal to named recipients if it was lower
    const [totalNamedRows] = await conn.execute(
      'SELECT COUNT(*) AS cnt FROM cascading_participants WHERE session_id = ?',
      [sessionId]
    );
    const totalNamed = Number(totalNamedRows[0]?.cnt || 0);
    if (totalNamed > Number(session.reported_participant_count)) {
      await conn.execute('UPDATE cascading_sessions SET reported_participant_count = ? WHERE id = ?', [
        totalNamed,
        sessionId
      ]);
    }

    await recordAudit({
      actorUserId: user.id,
      action: 'cascading_participants.added',
      entityType: 'cascading_session',
      entityId: sessionId,
      summary: { added_count: added.length, skipped_count: skippedCount, recipient_teacher_ids: added.map((a) => a.recipient_teacher_id) },
      ipAddress,
      conn
    });

    return {
      session_id: Number(sessionId),
      added_count: added.length,
      skipped_count: skippedCount,
      total_named_recipients: totalNamed,
      participants: added
    };
  });
}

async function removeCascadingRecipient({ sessionId, participantId, user, allowedCountyIds = null, ipAddress }) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      `SELECT cp.id, cp.session_id, cp.recipient_teacher_id, cs.county_id, cs.status
       FROM cascading_participants cp
       INNER JOIN cascading_sessions cs ON cs.id = cp.session_id
       WHERE cp.id = ? AND cp.session_id = ?
       LIMIT 1 FOR UPDATE`,
      [participantId, sessionId]
    );
    const current = rows[0];
    if (!current) {
      throw new AppError(404, 'PARTICIPANT_NOT_FOUND', 'Cascading recipient not found in this session.');
    }
    assertCountyAllowed(allowedCountyIds, current.county_id);

    await conn.execute('DELETE FROM cascading_participants WHERE id = ?', [participantId]);

    await recordAudit({
      actorUserId: user.id,
      action: 'cascading_participant.removed',
      entityType: 'cascading_session',
      entityId: sessionId,
      summary: { participant_id: Number(participantId), recipient_teacher_id: Number(current.recipient_teacher_id) },
      ipAddress,
      conn
    });

    return { removed: true, participant_id: Number(participantId) };
  });
}

module.exports = {
  listCascadingSessions,
  getCascadingSessionById,
  listEligibleConductingTeachers,
  createCascadingSession,
  updateCascadingSession,
  addCascadingRecipients,
  removeCascadingRecipient
};
