const { query, withTransaction } = require('../../config/db');
const { AppError } = require('../../utils/apiResponse');
const { parsePositiveInt } = require('../../middleware/validate');
const { normalizeOptionalText } = require('../../utils/normalize');
const { toMysqlUtcDatetime } = require('../../utils/dates');
const settingsService = require('../settings/settings.service');
const { recordAudit } = require('../audit/audit.service');
const { assignOrTransferParticipantRoomTx, checkInParticipantTx } = require('../logistics/logistics.service');

const VALID_ATTENDANCE_STATUSES = new Set(['Present', 'Absent', 'Late/Partial', 'Excused']);

function assertEventScope(user, event) {
  if (!user) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.');
  if (user.isGlobalScope) return;
  const countyAllowed = user.countyIds.includes(Number(event.county_id));
  const eventAllowed = user.eventIds.includes(Number(event.id));
  if (!countyAllowed && !eventAllowed) {
    throw new AppError(403, 'SCOPE_FORBIDDEN', 'Access denied for the requested training event.');
  }
}

/**
 * Determines whether an attendance status counts as a qualifying training day (Phase 0 Sec. 1 #13).
 * Excused and Absent NEVER qualify. Present always qualifies. Late/Partial qualifies only when configured.
 */
function isQualifyingStatus(status, latePartialQualifies = false) {
  if (status === 'Present') return true;
  if (status === 'Late/Partial' && latePartialQualifies) return true;
  return false;
}

async function getLatePartialQualifies() {
  const setting = await settingsService.getSetting('late_partial_qualifies');
  return Boolean(setting?.parsed_value === true);
}

async function fetchEventOrThrow(eventId, { conn = null } = {}) {
  const sql = `SELECT id, event_type, county_id, school_category_id, title, venue,
                      DATE_FORMAT(start_date, '%Y-%m-%d') AS start_date,
                      DATE_FORMAT(end_date, '%Y-%m-%d') AS end_date,
                      duration_days, qualifying_days_required, status
               FROM training_events
               WHERE id = ?
               LIMIT 1`;
  const rows = conn ? (await conn.execute(sql, [eventId]))[0] : await query(sql, [eventId]);
  if (!rows[0]) {
    throw new AppError(404, 'EVENT_NOT_FOUND', 'Training event not found.');
  }
  return rows[0];
}

async function getEventAttendanceRegister(eventId, { user } = {}) {
  const event = await fetchEventOrThrow(eventId);
  if (user) assertEventScope(user, event);

  const [latePartialQualifies, days, rooms, participants, pendingInvitations, records] = await Promise.all([
    getLatePartialQualifies(),
    query(
      `SELECT id, event_id, day_number, DATE_FORMAT(session_date, '%Y-%m-%d') AS session_date
       FROM training_days
       WHERE event_id = ?
       ORDER BY day_number ASC`,
      [eventId]
    ),
    query(
      `SELECT tr.id, tr.event_id, tr.room_name, tr.capacity, tr.school_category_id,
              sc.name AS school_category_name, tr.is_active,
              (SELECT COUNT(*) FROM room_allocations ra WHERE ra.room_id = tr.id AND ra.is_active = 1) AS occupied_count
       FROM training_rooms tr
       LEFT JOIN school_categories sc ON sc.id = tr.school_category_id
       WHERE tr.event_id = ?
       ORDER BY tr.is_active DESC, tr.id ASC`,
      [eventId]
    ),
    query(
      `SELECT tp.id, tp.event_id, tp.teacher_id, tp.participation_type,
              t.full_name AS teacher_name, t.tsc_number,
              tp.school_id_snapshot, s.name AS school_name_snapshot,
              tp.school_category_id_snapshot, sc.name AS school_category_name_snapshot,
              ra.room_id, tr.room_name
       FROM training_participants tp
       INNER JOIN teachers t ON t.id = tp.teacher_id
       INNER JOIN schools s ON s.id = tp.school_id_snapshot
       INNER JOIN school_categories sc ON sc.id = tp.school_category_id_snapshot
       LEFT JOIN room_allocations ra ON ra.participant_id = tp.id AND ra.is_active = 1
       LEFT JOIN training_rooms tr ON tr.id = ra.room_id
       WHERE tp.event_id = ?
       ORDER BY COALESCE(tr.room_name, 'ZZZ') ASC, s.name ASC, t.full_name ASC`,
      [eventId]
    ),
    query(
      `SELECT ti.id, ti.event_id, ti.teacher_id,
              t.full_name AS teacher_name, t.tsc_number,
              ti.school_id_snapshot, s.name AS school_name_snapshot,
              ti.school_category_id_snapshot, sc.name AS school_category_name_snapshot,
              ti.invitation_status
       FROM training_invitations ti
       INNER JOIN teachers t ON t.id = ti.teacher_id
       INNER JOIN schools s ON s.id = ti.school_id_snapshot
       INNER JOIN school_categories sc ON sc.id = ti.school_category_id_snapshot
       WHERE ti.event_id = ?
         AND ti.invitation_status IN ('invited', 'confirmed')
         AND NOT EXISTS (
           SELECT 1 FROM training_participants tp
           WHERE tp.event_id = ti.event_id AND tp.teacher_id = ti.teacher_id
         )
       ORDER BY s.name ASC, t.full_name ASC`,
      [eventId]
    ),
    query(
      `SELECT ta.id, ta.event_id, ta.training_day_id, ta.participant_id, ta.status,
              ta.recorded_by, ru.full_name AS recorded_by_name, ta.recorded_at,
              ta.corrected_by, cu.full_name AS corrected_by_name, ta.corrected_at, ta.correction_reason
       FROM training_attendance ta
       LEFT JOIN users ru ON ru.id = ta.recorded_by
       LEFT JOIN users cu ON cu.id = ta.corrected_by
       WHERE ta.event_id = ?`,
      [eventId]
    )
  ]);

  const enrichedRooms = rooms.map((r) => ({
    ...r,
    occupied_count: Number(r.occupied_count || 0),
    remaining_seats: Math.max(0, Number(r.capacity) - Number(r.occupied_count || 0))
  }));

  const recordByParticipantAndDay = new Map();
  const dayStats = new Map();
  for (const d of days) {
    dayStats.set(Number(d.id), {
      day_id: Number(d.id),
      day_number: d.day_number,
      session_date: d.session_date,
      Present: 0,
      Absent: 0,
      'Late/Partial': 0,
      Excused: 0,
      unmarked: participants.length
    });
  }

  for (const rec of records) {
    const key = `${rec.participant_id}:${rec.training_day_id}`;
    recordByParticipantAndDay.set(key, rec);
    const stat = dayStats.get(Number(rec.training_day_id));
    if (stat) {
      stat[rec.status] = (stat[rec.status] || 0) + 1;
      stat.unmarked = Math.max(0, stat.unmarked - 1);
    }
  }

  const enrichedParticipants = participants.map((p) => {
    const attendanceByDay = {};
    let qualifyingDaysCount = 0;

    for (const d of days) {
      const rec = recordByParticipantAndDay.get(`${p.id}:${d.id}`) || null;
      attendanceByDay[d.id] = rec;
      if (rec && isQualifyingStatus(rec.status, latePartialQualifies)) {
        qualifyingDaysCount += 1;
      }
    }

    return {
      ...p,
      attendance_by_day: attendanceByDay,
      qualifying_days_count: qualifyingDaysCount,
      meets_qualifying_threshold: qualifyingDaysCount >= Number(event.qualifying_days_required || 1)
    };
  });

  return {
    event,
    late_partial_qualifies: latePartialQualifies,
    days,
    day_summaries: [...dayStats.values()],
    rooms: enrichedRooms,
    participants: enrichedParticipants,
    pending_invitations: pendingInvitations
  };
}

/**
 * Records first-time daily attendance for one or many participants on a training day (FR-026–FR-029).
 * Prevents silently overwriting existing attendance with a different status (enforcing FR-030 audited corrections).
 */
async function recordDailyAttendance({ eventId, dayId, data, user, ipAddress }) {
  const rawRecords = Array.isArray(data.records)
    ? data.records
    : data.participant_id !== undefined
      ? [{ participant_id: data.participant_id, status: data.status }]
      : [];

  if (rawRecords.length === 0) {
    throw new AppError(422, 'VALIDATION_ERROR', 'At least one attendance record is required.');
  }

  const normalized = [];
  const seenParticipants = new Set();
  for (const rec of rawRecords) {
    const participantId = parsePositiveInt(rec?.participant_id, 'participant_id');
    const status = String(rec?.status || '').trim();
    if (!VALID_ATTENDANCE_STATUSES.has(status)) {
      throw new AppError(
        422,
        'INVALID_ATTENDANCE_STATUS',
        `status must be one of: ${[...VALID_ATTENDANCE_STATUSES].join(', ')}.`
      );
    }
    if (seenParticipants.has(participantId)) {
      throw new AppError(422, 'DUPLICATE_PARTICIPANT_IN_BATCH', `Duplicate participant_id #${participantId} in submission.`);
    }
    seenParticipants.add(participantId);
    normalized.push({ participantId, status });
  }

  return withTransaction(async (conn) => {
    const event = await fetchEventOrThrow(eventId, { conn });
    assertEventScope(user, event);

    if (event.status === 'closed' || event.status === 'cancelled') {
      throw new AppError(
        409,
        'EVENT_NOT_OPEN',
        `Cannot record new attendance on a ${event.status} event. Use audited corrections if authorized.`
      );
    }

    const [dayRows] = await conn.execute(
      'SELECT id, day_number, DATE_FORMAT(session_date, "%Y-%m-%d") AS session_date FROM training_days WHERE id = ? AND event_id = ? LIMIT 1',
      [dayId, eventId]
    );
    const day = dayRows[0];
    if (!day) {
      throw new AppError(404, 'DAY_NOT_FOUND', 'Training day not found for this event.');
    }

    const participantIds = normalized.map((n) => n.participantId);
    const ph = participantIds.map(() => '?').join(',');
    const [validParts] = await conn.execute(
      `SELECT id FROM training_participants WHERE event_id = ? AND id IN (${ph})`,
      [eventId, ...participantIds]
    );
    if (validParts.length !== participantIds.length) {
      throw new AppError(422, 'INVALID_PARTICIPANT', 'One or more participants are not checked in for this event.');
    }

    const [existingRows] = await conn.execute(
      `SELECT id, participant_id, status FROM training_attendance
       WHERE training_day_id = ? AND participant_id IN (${ph})
       FOR UPDATE`,
      [dayId, ...participantIds]
    );
    const existingByPart = new Map(existingRows.map((r) => [Number(r.participant_id), r]));

    for (const item of normalized) {
      const existing = existingByPart.get(item.participantId);
      if (existing && existing.status !== item.status) {
        throw new AppError(
          409,
          'ATTENDANCE_ALREADY_RECORDED',
          `Attendance for participant #${item.participantId} is already recorded as "${existing.status}". Use the audited correction endpoint with a reason to change it.`
        );
      }
    }

    const nowUtc = toMysqlUtcDatetime();
    const created = [];
    let unchangedCount = 0;

    for (const item of normalized) {
      if (existingByPart.has(item.participantId)) {
        unchangedCount += 1;
        continue;
      }
      const [res] = await conn.execute(
        `INSERT INTO training_attendance
         (event_id, training_day_id, participant_id, status, recorded_by, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [eventId, dayId, item.participantId, item.status, user.id, nowUtc]
      );
      created.push({
        id: res.insertId,
        event_id: Number(eventId),
        training_day_id: Number(dayId),
        participant_id: item.participantId,
        status: item.status
      });
    }

    if (created.length > 0) {
      await recordAudit({
        actorUserId: user.id,
        action: 'attendance.recorded',
        entityType: 'training_day',
        entityId: dayId,
        summary: {
          event_id: Number(eventId),
          day_number: day.day_number,
          session_date: day.session_date,
          recorded_count: created.length,
          unchanged_count: unchangedCount
        },
        ipAddress,
        conn
      });
    }

    return {
      event_id: Number(eventId),
      training_day_id: Number(dayId),
      recorded_count: created.length,
      unchanged_count: unchangedCount,
      records: created
    };
  });
}

/**
 * Applies an audited correction to an existing attendance record (FR-030).
 * Permitted for authorized roles (SA, Overall Supervisor, Logistics Admin) even after event closure,
 * and requires a mandatory non-empty correction_reason.
 */
async function correctAttendanceRecord({ eventId, attendanceId, data, user, ipAddress }) {
  const nextStatus = String(data.status || '').trim();
  if (!VALID_ATTENDANCE_STATUSES.has(nextStatus)) {
    throw new AppError(
      422,
      'INVALID_ATTENDANCE_STATUS',
      `status must be one of: ${[...VALID_ATTENDANCE_STATUSES].join(', ')}.`
    );
  }
  const reason = normalizeOptionalText(data.correction_reason, { maxLength: 300, fieldName: 'correction_reason' });
  if (!reason || reason.length < 5) {
    throw new AppError(422, 'CORRECTION_REASON_REQUIRED', 'A correction_reason (min 5 characters) is mandatory.');
  }

  return withTransaction(async (conn) => {
    const event = await fetchEventOrThrow(eventId, { conn });
    assertEventScope(user, event);

    const [rows] = await conn.execute(
      `SELECT id, event_id, training_day_id, participant_id, status
       FROM training_attendance
       WHERE id = ? AND event_id = ?
       LIMIT 1 FOR UPDATE`,
      [attendanceId, eventId]
    );
    const current = rows[0];
    if (!current) {
      throw new AppError(404, 'ATTENDANCE_NOT_FOUND', 'Attendance record not found for this event.');
    }

    if (current.status === nextStatus) {
      throw new AppError(409, 'NO_CHANGE', `Attendance status is already "${nextStatus}".`);
    }

    const nowUtc = toMysqlUtcDatetime();
    await conn.execute(
      `UPDATE training_attendance
       SET status = ?, corrected_by = ?, corrected_at = ?, correction_reason = ?
       WHERE id = ?`,
      [nextStatus, user.id, nowUtc, reason, attendanceId]
    );

    await recordAudit({
      actorUserId: user.id,
      action: 'attendance.corrected',
      entityType: 'training_attendance',
      entityId: attendanceId,
      summary: {
        event_id: Number(eventId),
        training_day_id: Number(current.training_day_id),
        participant_id: Number(current.participant_id),
        before: { status: current.status },
        after: { status: nextStatus },
        correction_reason: reason
      },
      ipAddress,
      conn
    });

    return {
      id: Number(attendanceId),
      event_id: Number(eventId),
      training_day_id: Number(current.training_day_id),
      participant_id: Number(current.participant_id),
      previous_status: current.status,
      status: nextStatus,
      correction_reason: reason,
      corrected_by: user.id
    };
  });
}

/**
 * Unified day-of-event roll call & room assignment (Step 2 workflow).
 * Allows Admin or Logistics to check in invited teachers on-site, assign/transfer them to specific
 * rooms (enforcing capacity locking), and mark Day attendance atomically inside one transaction.
 */
async function recordDayAttendanceAndRooms({ eventId, dayId, data, user, ipAddress }) {
  const rawEntries = Array.isArray(data?.entries) ? data.entries : [];
  if (rawEntries.length === 0) {
    throw new AppError(422, 'VALIDATION_ERROR', 'At least one entry is required.');
  }

  const normalized = [];
  const seenInvitations = new Set();
  const seenParticipants = new Set();

  for (const item of rawEntries) {
    const invitationId =
      item?.invitation_id !== undefined && item?.invitation_id !== null && String(item.invitation_id).trim() !== ''
        ? parsePositiveInt(item.invitation_id, 'invitation_id')
        : null;
    const participantId =
      item?.participant_id !== undefined && item?.participant_id !== null && String(item.participant_id).trim() !== ''
        ? parsePositiveInt(item.participant_id, 'participant_id')
        : null;
    if (!invitationId && !participantId) {
      throw new AppError(422, 'VALIDATION_ERROR', 'Each entry requires invitation_id or participant_id.');
    }

    const status =
      item?.status !== undefined && item?.status !== null && String(item.status).trim() !== ''
        ? String(item.status).trim()
        : null;
    if (status && !VALID_ATTENDANCE_STATUSES.has(status)) {
      throw new AppError(
        422,
        'INVALID_ATTENDANCE_STATUS',
        `status must be one of: ${[...VALID_ATTENDANCE_STATUSES].join(', ')}.`
      );
    }

    const roomId =
      item?.room_id !== undefined && item?.room_id !== null && String(item.room_id).trim() !== ''
        ? parsePositiveInt(item.room_id, 'room_id')
        : null;
    if (!status && !roomId) {
      throw new AppError(422, 'VALIDATION_ERROR', 'Each entry must include status or room_id.');
    }

    if (invitationId) {
      if (seenInvitations.has(invitationId)) {
        throw new AppError(422, 'DUPLICATE_ENTRY', `Duplicate invitation_id #${invitationId} in submission.`);
      }
      seenInvitations.add(invitationId);
    }
    if (participantId) {
      if (seenParticipants.has(participantId)) {
        throw new AppError(422, 'DUPLICATE_ENTRY', `Duplicate participant_id #${participantId} in submission.`);
      }
      seenParticipants.add(participantId);
    }

    normalized.push({ invitationId, participantId, status, roomId });
  }

  return withTransaction(async (conn) => {
    const event = await fetchEventOrThrow(eventId, { conn });
    assertEventScope(user, event);

    if (event.status === 'closed' || event.status === 'cancelled') {
      throw new AppError(
        409,
        'EVENT_NOT_OPEN',
        `Cannot record attendance or rooms on a ${event.status} event.`
      );
    }

    const [dayRows] = await conn.execute(
      'SELECT id, day_number, DATE_FORMAT(session_date, "%Y-%m-%d") AS session_date FROM training_days WHERE id = ? AND event_id = ? LIMIT 1',
      [dayId, eventId]
    );
    const day = dayRows[0];
    if (!day) {
      throw new AppError(404, 'DAY_NOT_FOUND', 'Training day not found for this event.');
    }

    const nowUtc = toMysqlUtcDatetime();
    let checkedInCount = 0;
    let roomAssignedCount = 0;
    let attendanceRecordedCount = 0;
    let unchangedAttendanceCount = 0;
    const results = [];

    for (const entry of normalized) {
      if (entry.status && !user.permissions.has('attendance:write')) {
        throw new AppError(403, 'FORBIDDEN', 'Missing permission attendance:write.');
      }
      if ((entry.roomId || entry.invitationId) && !user.permissions.has('logistics:manage')) {
        if (entry.roomId) {
          throw new AppError(403, 'FORBIDDEN', 'Missing permission logistics:manage to assign rooms.');
        }
      }

      let participant = null;
      if (entry.participantId) {
        const [pRows] = await conn.execute(
          `SELECT id, event_id, invitation_id, teacher_id, school_category_id_snapshot
           FROM training_participants
           WHERE id = ? AND event_id = ?
           LIMIT 1 FOR UPDATE`,
          [entry.participantId, eventId]
        );
        participant = pRows[0];
        if (!participant) {
          throw new AppError(422, 'INVALID_PARTICIPANT', `Participant #${entry.participantId} is not checked in for this event.`);
        }
      } else {
        // Resolve existing participant by invitation_id or invitation's teacher_id, else check in
        const [invRows] = await conn.execute(
          'SELECT id, teacher_id FROM training_invitations WHERE id = ? AND event_id = ? LIMIT 1',
          [entry.invitationId, eventId]
        );
        const inv = invRows[0];
        if (!inv) {
          throw new AppError(404, 'INVITATION_NOT_FOUND', `Invitation #${entry.invitationId} not found for this event.`);
        }

        const [existingPartRows] = await conn.execute(
          `SELECT id, event_id, invitation_id, teacher_id, school_category_id_snapshot
           FROM training_participants
           WHERE event_id = ? AND (invitation_id = ? OR teacher_id = ?)
           LIMIT 1 FOR UPDATE`,
          [eventId, inv.id, inv.teacher_id]
        );
        if (existingPartRows[0]) {
          participant = existingPartRows[0];
        } else {
          if (!user.permissions.has('logistics:manage')) {
            throw new AppError(403, 'FORBIDDEN', 'Missing permission logistics:manage to check in invited teachers.');
          }
          const checkedIn = await checkInParticipantTx({
            conn,
            event,
            invitationId: entry.invitationId,
            requestedType: 'invitee',
            roomId: null,
            actorUserId: user.id,
            ipAddress
          });
          participant = {
            id: checkedIn.id,
            event_id: checkedIn.event_id,
            invitation_id: checkedIn.invitation_id,
            teacher_id: checkedIn.teacher_id,
            school_category_id_snapshot: checkedIn.school_category_id_snapshot
          };
          checkedInCount += 1;
        }
      }

      let roomAllocation = null;
      if (entry.roomId) {
        roomAllocation = await assignOrTransferParticipantRoomTx({
          conn,
          eventId,
          participantId: participant.id,
          participantCategoryId: participant.school_category_id_snapshot,
          targetRoomId: entry.roomId,
          actorUserId: user.id,
          reason: 'On-site attendance room assignment',
          throwIfSameRoom: false,
          ipAddress
        });
        if (roomAllocation.changed) {
          roomAssignedCount += 1;
        }
      }

      let attendanceStatus = null;
      if (entry.status) {
        const [existingAttRows] = await conn.execute(
          `SELECT id, status FROM training_attendance
           WHERE training_day_id = ? AND participant_id = ?
           LIMIT 1 FOR UPDATE`,
          [dayId, participant.id]
        );
        const existingAtt = existingAttRows[0];
        if (existingAtt) {
          if (existingAtt.status !== entry.status) {
            throw new AppError(
              409,
              'ATTENDANCE_ALREADY_RECORDED',
              `Attendance for participant #${participant.id} is already recorded as "${existingAtt.status}". Use the audited correction endpoint with a reason to change it.`
            );
          }
          unchangedAttendanceCount += 1;
          attendanceStatus = existingAtt.status;
        } else {
          await conn.execute(
            `INSERT INTO training_attendance
             (event_id, training_day_id, participant_id, status, recorded_by, recorded_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [eventId, dayId, participant.id, entry.status, user.id, nowUtc]
          );
          attendanceRecordedCount += 1;
          attendanceStatus = entry.status;
        }
      }

      results.push({
        participant_id: Number(participant.id),
        invitation_id: participant.invitation_id ? Number(participant.invitation_id) : null,
        room_id: roomAllocation ? roomAllocation.room_id : null,
        room_name: roomAllocation ? roomAllocation.room_name : null,
        status: attendanceStatus
      });
    }

    if (checkedInCount > 0 || roomAssignedCount > 0 || attendanceRecordedCount > 0) {
      await recordAudit({
        actorUserId: user.id,
        action: 'attendance_and_rooms.recorded',
        entityType: 'training_day',
        entityId: dayId,
        summary: {
          event_id: Number(eventId),
          day_number: day.day_number,
          session_date: day.session_date,
          checked_in_count: checkedInCount,
          room_assigned_count: roomAssignedCount,
          attendance_recorded_count: attendanceRecordedCount,
          unchanged_attendance_count: unchangedAttendanceCount
        },
        ipAddress,
        conn
      });
    }

    return {
      event_id: Number(eventId),
      training_day_id: Number(dayId),
      checked_in_count: checkedInCount,
      room_assigned_count: roomAssignedCount,
      attendance_recorded_count: attendanceRecordedCount,
      unchanged_attendance_count: unchangedAttendanceCount,
      results
    };
  });
}

module.exports = {
  VALID_ATTENDANCE_STATUSES,
  isQualifyingStatus,
  getEventAttendanceRegister,
  recordDailyAttendance,
  recordDayAttendanceAndRooms,
  correctAttendanceRecord
};
