const { query, withTransaction } = require('../../config/db');
const { AppError } = require('../../utils/apiResponse');
const { parsePositiveInt } = require('../../middleware/validate');
const { normalizeOptionalText } = require('../../utils/normalize');
const { toMysqlUtcDatetime } = require('../../utils/dates');
const settingsService = require('../settings/settings.service');
const { isQualifyingStatus } = require('../attendance/attendance.service');
const { recordAudit } = require('../audit/audit.service');

function assertEventScope(user, event) {
  if (!user) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.');
  if (user.isGlobalScope) return;
  const countyAllowed = user.countyIds.includes(Number(event.county_id));
  const eventAllowed = user.eventIds.includes(Number(event.id));
  if (!countyAllowed && !eventAllowed) {
    throw new AppError(403, 'SCOPE_FORBIDDEN', 'Access denied for the requested training event.');
  }
}

async function resolveInitialEvent(eventId, { conn = null } = {}) {
  const sql = `SELECT id, event_type, parent_initial_event_id, county_id, school_category_id,
                      title, venue, DATE_FORMAT(start_date, '%Y-%m-%d') AS start_date,
                      DATE_FORMAT(end_date, '%Y-%m-%d') AS end_date,
                      duration_days, qualifying_days_required, status
               FROM training_events
               WHERE id = ?
               LIMIT 1`;
  const exec = conn ? async (q, p) => (await conn.execute(q, p))[0] : query;
  const rows = await exec(sql, [eventId]);
  const event = rows[0];
  if (!event) {
    throw new AppError(404, 'EVENT_NOT_FOUND', 'Training event not found.');
  }
  if (event.event_type === 'initial') {
    return { initialEvent: event, reviewEvent: null };
  }
  if (!event.parent_initial_event_id) {
    throw new AppError(
      422,
      'NO_PARENT_INITIAL_EVENT',
      'This review event is not linked to a parent initial training event.'
    );
  }
  const parentRows = await exec(sql, [event.parent_initial_event_id]);
  if (!parentRows[0]) {
    throw new AppError(404, 'PARENT_EVENT_NOT_FOUND', 'Parent initial training event not found.');
  }
  return { initialEvent: parentRows[0], reviewEvent: event };
}

async function getEligibilitySettings() {
  const [subSetting, lateSetting] = await Promise.all([
    settingsService.getSetting('substitute_eligible_for_review'),
    settingsService.getSetting('late_partial_qualifies')
  ]);
  return {
    substituteEligibleForReview: subSetting ? Boolean(subSetting.parsed_value) : true,
    latePartialQualifies: lateSetting ? Boolean(lateSetting.parsed_value) : false
  };
}

/**
 * Pure computation helper mapping initial event invitations, participants, attendance,
 * and preserved exception overrides to deterministic eligibility decisions.
 */
function evaluateTeacherEligibility({
  invitations,
  participants,
  attendanceRows,
  existingOverrides,
  qualifyingDaysRequired,
  substituteEligibleForReview,
  latePartialQualifies
}) {
  const participantByTeacher = new Map();
  for (const p of participants) {
    participantByTeacher.set(Number(p.teacher_id), p);
  }

  const attendanceByParticipant = new Map();
  for (const a of attendanceRows) {
    const pid = Number(a.participant_id);
    if (!attendanceByParticipant.has(pid)) attendanceByParticipant.set(pid, []);
    attendanceByParticipant.get(pid).push(a);
  }

  const teacherIds = new Set();
  for (const inv of invitations) teacherIds.add(Number(inv.teacher_id));
  for (const p of participants) teacherIds.add(Number(p.teacher_id));

  const overrideMap = new Map(existingOverrides.map((ov) => [Number(ov.teacher_id), ov]));
  const results = [];

  for (const teacherId of teacherIds) {
    // Preserve active supervisor-authorized exception overrides across recomputations
    if (overrideMap.has(teacherId)) {
      continue;
    }

    const participant = participantByTeacher.get(teacherId) || null;
    const qualifyingDays = [];

    if (participant) {
      const pAtt = attendanceByParticipant.get(Number(participant.id)) || [];
      for (const a of pAtt) {
        if (isQualifyingStatus(a.status, latePartialQualifies)) {
          qualifyingDays.push({
            day_number: a.day_number,
            session_date: a.session_date,
            status: a.status
          });
        }
      }
      qualifyingDays.sort((a, b) => a.day_number - b.day_number);
    }

    let isEligible = 0;
    let basisType = 'ineligible';

    if (participant && qualifyingDays.length >= qualifyingDaysRequired) {
      if (participant.participation_type === 'substitute') {
        if (substituteEligibleForReview) {
          isEligible = 1;
          basisType = 'substitute_attended';
        }
      } else {
        isEligible = 1;
        basisType = 'attended_initial';
      }
    }

    results.push({
      teacher_id: teacherId,
      is_eligible: isEligible,
      basis_type: basisType,
      qualifying_days: qualifyingDays
    });
  }

  return results;
}

/**
 * Recomputes and persists review_eligibility rows for an initial training event (FR-039).
 * Preserves authorized_exception rows while refreshing attendance-based eligibility.
 */
async function recomputeEligibilityForInitialEvent(initialEventId, { conn = null } = {}) {
  const { substituteEligibleForReview, latePartialQualifies } = await getEligibilitySettings();

  const runWork = async (txConn) => {
    const [evRows] = await txConn.execute(
      'SELECT id, event_type, county_id, qualifying_days_required FROM training_events WHERE id = ? LIMIT 1',
      [initialEventId]
    );
    const ev = evRows[0];
    if (!ev || ev.event_type !== 'initial') {
      throw new AppError(422, 'INVALID_EVENT_TYPE', 'Eligibility can only be computed against an initial training event.');
    }

    const [invitations] = await txConn.execute(
      'SELECT teacher_id, invitation_status FROM training_invitations WHERE event_id = ?',
      [initialEventId]
    );
    const [participants] = await txConn.execute(
      'SELECT id, teacher_id, participation_type FROM training_participants WHERE event_id = ?',
      [initialEventId]
    );
    const [attendanceRows] = await txConn.execute(
      `SELECT ta.participant_id, ta.status, td.day_number,
              DATE_FORMAT(td.session_date, '%Y-%m-%d') AS session_date
       FROM training_attendance ta
       INNER JOIN training_days td ON td.id = ta.training_day_id
       WHERE ta.event_id = ?`,
      [initialEventId]
    );
    const [existingOverrides] = await txConn.execute(
      `SELECT teacher_id FROM review_eligibility
       WHERE initial_event_id = ? AND basis_type = 'authorized_exception' AND is_eligible = 1`,
      [initialEventId]
    );

    const evaluated = evaluateTeacherEligibility({
      invitations,
      participants,
      attendanceRows,
      existingOverrides,
      qualifyingDaysRequired: Number(ev.qualifying_days_required || 1),
      substituteEligibleForReview,
      latePartialQualifies
    });

    const nowUtc = toMysqlUtcDatetime();
    for (const row of evaluated) {
      await txConn.execute(
        `INSERT INTO review_eligibility
         (initial_event_id, teacher_id, is_eligible, basis_type, qualifying_days_json, exception_reason, authorized_by, computed_at)
         VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)
         ON DUPLICATE KEY UPDATE
           is_eligible = VALUES(is_eligible),
           basis_type = VALUES(basis_type),
           qualifying_days_json = VALUES(qualifying_days_json),
           exception_reason = NULL,
           authorized_by = NULL,
           computed_at = VALUES(computed_at)`,
        [
          initialEventId,
          row.teacher_id,
          row.is_eligible,
          row.basis_type,
          JSON.stringify(row.qualifying_days),
          nowUtc
        ]
      );
    }

    return {
      initial_event_id: Number(initialEventId),
      evaluated_count: evaluated.length,
      preserved_overrides: existingOverrides.length,
      substitute_eligible_for_review: substituteEligibleForReview,
      late_partial_qualifies: latePartialQualifies
    };
  };

  if (conn) return runWork(conn);
  return withTransaction(runWork);
}

async function getEventEligibilityList(eventId, { user, refresh = true } = {}) {
  const { initialEvent, reviewEvent } = await resolveInitialEvent(eventId);
  if (user) {
    assertEventScope(user, reviewEvent || initialEvent);
  }

  if (refresh) {
    await recomputeEligibilityForInitialEvent(initialEvent.id);
  }

  const [policy, rows, countyTeachers] = await Promise.all([
    getEligibilitySettings(),
    query(
      `SELECT re.id, re.initial_event_id, re.teacher_id,
              t.full_name AS teacher_name, t.tsc_number, t.phone AS teacher_phone,
              s.id AS school_id, s.name AS school_name, sc.name AS school_category_name,
              re.is_eligible, re.basis_type, re.qualifying_days_json,
              re.exception_reason, re.authorized_by, au.full_name AS authorized_by_name,
              re.computed_at
       FROM review_eligibility re
       INNER JOIN teachers t ON t.id = re.teacher_id
       INNER JOIN schools s ON s.id = t.school_id
       INNER JOIN school_categories sc ON sc.id = t.school_category_id
       LEFT JOIN users au ON au.id = re.authorized_by
       WHERE re.initial_event_id = ?
       ORDER BY re.is_eligible DESC, re.basis_type ASC, s.name ASC, t.full_name ASC`,
      [initialEvent.id]
    ),
    query(
      `SELECT t.id, t.full_name, t.tsc_number, s.name AS school_name
       FROM teachers t
       INNER JOIN schools s ON s.id = t.school_id
       WHERE t.is_active = 1 AND s.is_active = 1 AND s.county_id = ?
       ORDER BY s.name ASC, t.full_name ASC
       LIMIT 300`,
      [initialEvent.county_id]
    )
  ]);

  const parsedRows = rows.map((r) => ({
    ...r,
    is_eligible: Boolean(r.is_eligible),
    qualifying_days:
      typeof r.qualifying_days_json === 'string'
        ? JSON.parse(r.qualifying_days_json || '[]')
        : r.qualifying_days_json || []
  }));

  const summary = {
    total: parsedRows.length,
    eligible: parsedRows.filter((r) => r.is_eligible).length,
    ineligible: parsedRows.filter((r) => !r.is_eligible).length,
    overrides: parsedRows.filter((r) => r.basis_type === 'authorized_exception').length,
    substitutes_eligible: parsedRows.filter((r) => r.basis_type === 'substitute_attended').length
  };

  return {
    initial_event: initialEvent,
    review_event: reviewEvent,
    policy,
    summary,
    items: parsedRows,
    county_teachers: countyTeachers
  };
}

/**
 * Grants or revokes an authorized review training eligibility exception override (FR-039, FR-042).
 * Restricted to users with `eligibility:override` (Super Admin & Overall Project Supervisor).
 */
async function setEligibilityOverride({ eventId, data, user, ipAddress }) {
  const teacherId = parsePositiveInt(data.teacher_id, 'teacher_id');
  const revoke = data.revoke === true || data.revoke === 'true' || data.is_eligible === false;
  const reason = normalizeOptionalText(data.exception_reason, { maxLength: 300, fieldName: 'exception_reason' });

  if (!revoke && (!reason || reason.length < 5)) {
    throw new AppError(422, 'REASON_REQUIRED', 'An exception_reason (min 5 characters) is required to authorize an override.');
  }

  return withTransaction(async (conn) => {
    const { initialEvent, reviewEvent } = await resolveInitialEvent(eventId, { conn });
    assertEventScope(user, reviewEvent || initialEvent);

    const [tRows] = await conn.execute(
      `SELECT t.id, t.full_name, t.is_active, s.county_id, s.is_active AS school_active
       FROM teachers t
       INNER JOIN schools s ON s.id = t.school_id
       WHERE t.id = ?
       LIMIT 1`,
      [teacherId]
    );
    const teacher = tRows[0];
    if (!teacher || !teacher.is_active || !teacher.school_active) {
      throw new AppError(422, 'INVALID_TEACHER', 'Teacher does not exist or is inactive.');
    }
    if (Number(teacher.county_id) !== Number(initialEvent.county_id)) {
      throw new AppError(422, 'TEACHER_COUNTY_MISMATCH', 'Teacher does not belong to the initial event county.');
    }

    const nowUtc = toMysqlUtcDatetime();

    if (revoke) {
      await conn.execute(
        `DELETE FROM review_eligibility
         WHERE initial_event_id = ? AND teacher_id = ? AND basis_type = 'authorized_exception'`,
        [initialEvent.id, teacherId]
      );
      await recomputeEligibilityForInitialEvent(initialEvent.id, { conn });

      await recordAudit({
        actorUserId: user.id,
        action: 'review_eligibility.override_revoked',
        entityType: 'review_eligibility',
        entityId: `${initialEvent.id}:${teacherId}`,
        summary: {
          initial_event_id: Number(initialEvent.id),
          teacher_id: teacherId,
          reason: reason || 'Override revoked'
        },
        ipAddress,
        conn
      });

      return {
        initial_event_id: Number(initialEvent.id),
        teacher_id: teacherId,
        revoked: true
      };
    }

    await conn.execute(
      `INSERT INTO review_eligibility
       (initial_event_id, teacher_id, is_eligible, basis_type, qualifying_days_json, exception_reason, authorized_by, computed_at)
       VALUES (?, ?, 1, 'authorized_exception', '[]', ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         is_eligible = 1,
         basis_type = 'authorized_exception',
         exception_reason = VALUES(exception_reason),
         authorized_by = VALUES(authorized_by),
         computed_at = VALUES(computed_at)`,
      [initialEvent.id, teacherId, reason, user.id, nowUtc]
    );

    await recordAudit({
      actorUserId: user.id,
      action: 'review_eligibility.override_granted',
      entityType: 'review_eligibility',
      entityId: `${initialEvent.id}:${teacherId}`,
      summary: {
        initial_event_id: Number(initialEvent.id),
        teacher_id: teacherId,
        teacher_name: teacher.full_name,
        exception_reason: reason
      },
      ipAddress,
      conn
    });

    return {
      initial_event_id: Number(initialEvent.id),
      teacher_id: teacherId,
      is_eligible: true,
      basis_type: 'authorized_exception',
      exception_reason: reason,
      authorized_by: user.id
    };
  });
}

/**
 * Invites all currently eligible teachers from the parent initial event to a linked review event (FR-041).
 */
async function inviteAllEligibleToReviewEvent({ reviewEventId, user, ipAddress }) {
  return withTransaction(async (conn) => {
    const { initialEvent, reviewEvent } = await resolveInitialEvent(reviewEventId, { conn });
    if (!reviewEvent) {
      throw new AppError(422, 'NOT_A_REVIEW_EVENT', 'Target event must be a review training event linked to an initial event.');
    }
    assertEventScope(user, reviewEvent);
    if (reviewEvent.status === 'closed' || reviewEvent.status === 'cancelled') {
      throw new AppError(409, 'EVENT_NOT_OPEN', `Cannot invite teachers to a ${reviewEvent.status} event.`);
    }

    await recomputeEligibilityForInitialEvent(initialEvent.id, { conn });

    const [eligibleRows] = await conn.execute(
      `SELECT re.teacher_id, t.school_id, t.school_category_id
       FROM review_eligibility re
       INNER JOIN teachers t ON t.id = re.teacher_id AND t.is_active = 1
       INNER JOIN schools s ON s.id = t.school_id AND s.is_active = 1
       WHERE re.initial_event_id = ? AND re.is_eligible = 1
         AND NOT EXISTS (
           SELECT 1 FROM training_invitations ti
           WHERE ti.event_id = ? AND ti.teacher_id = re.teacher_id
         )`,
      [initialEvent.id, reviewEvent.id]
    );

    const invitedIds = [];
    for (const row of eligibleRows) {
      if (reviewEvent.school_category_id && Number(row.school_category_id) !== Number(reviewEvent.school_category_id)) {
        continue;
      }
      await conn.execute(
        `INSERT INTO training_invitations
         (event_id, teacher_id, school_id_snapshot, school_category_id_snapshot, invitation_status, notes, invited_by)
         VALUES (?, ?, ?, ?, 'invited', 'Invited from review eligibility list', ?)`,
        [reviewEvent.id, row.teacher_id, row.school_id, row.school_category_id, user.id]
      );
      invitedIds.push(Number(row.teacher_id));
    }

    await recordAudit({
      actorUserId: user.id,
      action: 'review_eligibility.bulk_invited',
      entityType: 'training_event',
      entityId: reviewEvent.id,
      summary: {
        review_event_id: Number(reviewEvent.id),
        initial_event_id: Number(initialEvent.id),
        invited_count: invitedIds.length
      },
      ipAddress,
      conn
    });

    return {
      review_event_id: Number(reviewEvent.id),
      initial_event_id: Number(initialEvent.id),
      invited_count: invitedIds.length,
      teacher_ids: invitedIds
    };
  });
}

module.exports = {
  evaluateTeacherEligibility,
  recomputeEligibilityForInitialEvent,
  getEventEligibilityList,
  setEligibilityOverride,
  inviteAllEligibleToReviewEvent
};
