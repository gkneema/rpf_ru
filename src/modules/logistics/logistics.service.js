const { query, withTransaction } = require('../../config/db');
const { AppError } = require('../../utils/apiResponse');
const { parsePositiveInt } = require('../../middleware/validate');
const { normalizeOptionalText } = require('../../utils/normalize');
const { toMysqlUtcDatetime } = require('../../utils/dates');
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

function parseOptionalPositiveId(raw, fieldName) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  return parsePositiveInt(raw, fieldName);
}

async function fetchEventOrThrow(eventId, { conn = null, forUpdate = false } = {}) {
  const sql = `SELECT id, event_type, county_id, school_category_id, title, venue,
                      DATE_FORMAT(start_date, '%Y-%m-%d') AS start_date,
                      DATE_FORMAT(end_date, '%Y-%m-%d') AS end_date,
                      status
               FROM training_events
               WHERE id = ?
               LIMIT 1${forUpdate ? ' FOR UPDATE' : ''}`;
  const rows = conn ? (await conn.execute(sql, [eventId]))[0] : await query(sql, [eventId]);
  if (!rows[0]) {
    throw new AppError(404, 'EVENT_NOT_FOUND', 'Training event not found.');
  }
  return rows[0];
}

/**
 * Allocates a participant into a room inside an active transaction, enforcing
 * SELECT ... FOR UPDATE capacity locking and optional category alignment.
 */
async function allocateParticipantToRoomTx({ conn, eventId, roomId, participantId, participantCategoryId, actorUserId }) {
  const [roomRows] = await conn.execute(
    `SELECT id, event_id, room_name, capacity, school_category_id, is_active
     FROM training_rooms
     WHERE id = ? AND event_id = ?
     LIMIT 1 FOR UPDATE`,
    [roomId, eventId]
  );
  const room = roomRows[0];
  if (!room || !room.is_active) {
    throw new AppError(422, 'INVALID_ROOM', 'Target training room does not exist or is inactive for this event.');
  }
  if (room.school_category_id && Number(room.school_category_id) !== Number(participantCategoryId)) {
    throw new AppError(422, 'ROOM_CATEGORY_MISMATCH', `Room "${room.room_name}" is restricted to a different school category.`);
  }

  const [occRows] = await conn.execute(
    'SELECT COUNT(*) AS occupied FROM room_allocations WHERE room_id = ? AND is_active = 1',
    [roomId]
  );
  const occupied = Number(occRows[0]?.occupied || 0);
  if (occupied >= Number(room.capacity)) {
    throw new AppError(409, 'CAPACITY_EXCEEDED', `Room "${room.room_name}" capacity reached (${occupied}/${room.capacity}).`);
  }

  const [allocRes] = await conn.execute(
    `INSERT INTO room_allocations (event_id, room_id, participant_id, is_active, allocated_by)
     VALUES (?, ?, ?, 1, ?)`,
    [eventId, roomId, participantId, actorUserId]
  );

  return {
    allocation_id: allocRes.insertId,
    room_id: Number(room.id),
    room_name: room.room_name
  };
}

/**
 * Assigns an initial room or transfers a participant between active event rooms inside an active
 * transaction. Locks and validates target room capacity BEFORE releasing any existing allocation.
 */
async function assignOrTransferParticipantRoomTx({
  conn,
  eventId,
  participantId,
  participantCategoryId,
  targetRoomId,
  actorUserId,
  reason = 'Room transfer',
  throwIfSameRoom = false,
  ipAddress = null
}) {
  const [activeAllocRows] = await conn.execute(
    `SELECT ra.id, ra.room_id, tr.room_name
     FROM room_allocations ra
     INNER JOIN training_rooms tr ON tr.id = ra.room_id
     WHERE ra.event_id = ? AND ra.participant_id = ? AND ra.is_active = 1
     LIMIT 1 FOR UPDATE`,
    [eventId, participantId]
  );
  const currentAlloc = activeAllocRows[0] || null;
  if (currentAlloc && Number(currentAlloc.room_id) === Number(targetRoomId)) {
    if (throwIfSameRoom) {
      throw new AppError(409, 'ALREADY_IN_ROOM', 'Participant is already allocated to this room.');
    }
    return {
      allocation_id: Number(currentAlloc.id),
      event_id: Number(eventId),
      participant_id: Number(participantId),
      from_room_id: Number(currentAlloc.room_id),
      to_room_id: Number(targetRoomId),
      room_id: Number(targetRoomId),
      room_name: currentAlloc.room_name,
      changed: false
    };
  }

  const [targetRoomRows] = await conn.execute(
    `SELECT id, room_name, capacity, school_category_id, is_active
     FROM training_rooms
     WHERE id = ? AND event_id = ?
     LIMIT 1 FOR UPDATE`,
    [targetRoomId, eventId]
  );
  const targetRoom = targetRoomRows[0];
  if (!targetRoom || !targetRoom.is_active) {
    throw new AppError(422, 'INVALID_ROOM', 'Target training room does not exist or is inactive for this event.');
  }
  if (targetRoom.school_category_id && Number(targetRoom.school_category_id) !== Number(participantCategoryId)) {
    throw new AppError(422, 'ROOM_CATEGORY_MISMATCH', `Room "${targetRoom.room_name}" is restricted to a different school category.`);
  }

  const [occRows] = await conn.execute(
    'SELECT COUNT(*) AS occupied FROM room_allocations WHERE room_id = ? AND is_active = 1',
    [targetRoomId]
  );
  const occupied = Number(occRows[0]?.occupied || 0);
  if (occupied >= Number(targetRoom.capacity)) {
    throw new AppError(409, 'CAPACITY_EXCEEDED', `Room "${targetRoom.room_name}" capacity reached (${occupied}/${targetRoom.capacity}).`);
  }

  const nowUtc = toMysqlUtcDatetime();
  if (currentAlloc) {
    await conn.execute(
      'UPDATE room_allocations SET is_active = 0, released_at = ?, release_reason = ? WHERE id = ?',
      [nowUtc, reason, currentAlloc.id]
    );
  }

  const [newAlloc] = await conn.execute(
    `INSERT INTO room_allocations (event_id, room_id, participant_id, is_active, allocated_by)
     VALUES (?, ?, ?, 1, ?)`,
    [eventId, targetRoomId, participantId, actorUserId]
  );

  await recordAudit({
    actorUserId,
    action: currentAlloc ? 'room_allocation.transferred' : 'room_allocation.assigned',
    entityType: 'room_allocation',
    entityId: newAlloc.insertId,
    summary: {
      event_id: Number(eventId),
      participant_id: Number(participantId),
      from_room_id: currentAlloc ? Number(currentAlloc.room_id) : null,
      to_room_id: Number(targetRoomId),
      reason
    },
    ipAddress,
    conn
  });

  return {
    allocation_id: newAlloc.insertId,
    event_id: Number(eventId),
    participant_id: Number(participantId),
    from_room_id: currentAlloc ? Number(currentAlloc.room_id) : null,
    to_room_id: Number(targetRoomId),
    room_id: Number(targetRoomId),
    room_name: targetRoom.room_name,
    changed: true
  };
}

/**
 * Checks in an invited or exception teacher inside an active transaction, confirming
 * their invitation and optionally allocating a room. Shared by logistics check-in and unified attendance.
 */
async function checkInParticipantTx({
  conn,
  event,
  invitationId = null,
  teacherIdInput = null,
  requestedType = 'invitee',
  roomId = null,
  notes = null,
  actorUserId,
  ipAddress = null
}) {
  const eventId = Number(event.id);
  let invitation = null;
  if (invitationId) {
    const [invRows] = await conn.execute(
      `SELECT id, event_id, teacher_id, school_id_snapshot, school_category_id_snapshot, invitation_status
       FROM training_invitations
       WHERE id = ? AND event_id = ?
       LIMIT 1 FOR UPDATE`,
      [invitationId, eventId]
    );
    invitation = invRows[0];
    if (!invitation) {
      throw new AppError(404, 'INVITATION_NOT_FOUND', 'Training invitation not found for this event.');
    }
  } else if (teacherIdInput) {
    const [invRows] = await conn.execute(
      `SELECT id, event_id, teacher_id, school_id_snapshot, school_category_id_snapshot, invitation_status
       FROM training_invitations
       WHERE event_id = ? AND teacher_id = ?
       LIMIT 1 FOR UPDATE`,
      [eventId, teacherIdInput]
    );
    invitation = invRows[0] || null;
  }

  let teacherId;
  let schoolIdSnapshot;
  let categoryIdSnapshot;
  let participationType;
  let linkedInvitationId = null;

  if (invitation) {
    if (invitation.invitation_status === 'replaced') {
      throw new AppError(409, 'INVITATION_REPLACED', 'This invitation has already been replaced by a substitute.');
    }
    if (invitation.invitation_status === 'cancelled') {
      throw new AppError(409, 'INVITATION_CANCELLED', 'Cannot check in a cancelled invitation.');
    }
    teacherId = Number(invitation.teacher_id);
    schoolIdSnapshot = Number(invitation.school_id_snapshot);
    categoryIdSnapshot = Number(invitation.school_category_id_snapshot);
    participationType = 'invitee';
    linkedInvitationId = Number(invitation.id);
  } else {
    if (requestedType !== 'exception') {
      throw new AppError(
        422,
        'INVITATION_REQUIRED',
        'Teacher is not on the invitation list. Register a substitution or pass participation_type="exception".'
      );
    }
    const [tRows] = await conn.execute(
      `SELECT t.id, t.school_id, t.school_category_id, t.is_active, s.county_id, s.is_active AS school_active
       FROM teachers t
       INNER JOIN schools s ON s.id = t.school_id
       WHERE t.id = ?
       LIMIT 1`,
      [teacherIdInput]
    );
    const t = tRows[0];
    if (!t || !t.is_active || !t.school_active) {
      throw new AppError(422, 'INVALID_TEACHER', 'Teacher does not exist or is inactive.');
    }
    if (Number(t.county_id) !== Number(event.county_id)) {
      throw new AppError(422, 'TEACHER_COUNTY_MISMATCH', 'Teacher does not belong to this event county.');
    }
    teacherId = Number(t.id);
    schoolIdSnapshot = Number(t.school_id);
    categoryIdSnapshot = Number(t.school_category_id);
    participationType = 'exception';
  }

  const [dupCheckIn] = await conn.execute(
    'SELECT id FROM training_participants WHERE event_id = ? AND teacher_id = ? LIMIT 1',
    [eventId, teacherId]
  );
  if (dupCheckIn.length > 0) {
    throw new AppError(409, 'ALREADY_CHECKED_IN', 'This teacher is already checked in for this event.');
  }

  const nowUtc = toMysqlUtcDatetime();
  const [partRes] = await conn.execute(
    `INSERT INTO training_participants
     (event_id, invitation_id, teacher_id, school_id_snapshot, school_category_id_snapshot,
      participation_type, checked_in_at, checked_in_by, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [eventId, linkedInvitationId, teacherId, schoolIdSnapshot, categoryIdSnapshot, participationType, nowUtc, actorUserId, notes]
  );
  const participantId = partRes.insertId;

  if (linkedInvitationId && invitation.invitation_status === 'invited') {
    await conn.execute("UPDATE training_invitations SET invitation_status = 'confirmed' WHERE id = ?", [
      linkedInvitationId
    ]);
  }

  let allocation = null;
  if (roomId) {
    allocation = await allocateParticipantToRoomTx({
      conn,
      eventId,
      roomId,
      participantId,
      participantCategoryId: categoryIdSnapshot,
      actorUserId
    });
  }

  await recordAudit({
    actorUserId,
    action: 'training_participant.checked_in',
    entityType: 'training_participant',
    entityId: participantId,
    summary: {
      event_id: eventId,
      teacher_id: teacherId,
      participation_type: participationType,
      room_id: allocation ? allocation.room_id : null
    },
    ipAddress,
    conn
  });

  return {
    id: participantId,
    event_id: eventId,
    invitation_id: linkedInvitationId,
    teacher_id: teacherId,
    school_id_snapshot: schoolIdSnapshot,
    school_category_id_snapshot: categoryIdSnapshot,
    participation_type: participationType,
    room_allocation: allocation
  };
}

async function getEventLogisticsSummary(eventId, { user } = {}) {
  const event = await fetchEventOrThrow(eventId);
  if (user) assertEventScope(user, event);

  const [rooms, participants, substitutions, pendingInvitations, countyTeachers] = await Promise.all([
    query(
      `SELECT tr.id, tr.event_id, tr.room_name, tr.capacity, tr.school_category_id,
              sc.name AS school_category_name, tr.is_active,
              (SELECT COUNT(*) FROM room_allocations ra WHERE ra.room_id = tr.id AND ra.is_active = 1) AS occupied_count
       FROM training_rooms tr
       LEFT JOIN school_categories sc ON sc.id = tr.school_category_id
       WHERE tr.event_id = ?
       ORDER BY tr.is_active DESC, tr.room_name ASC`,
      [eventId]
    ),
    query(
      `SELECT tp.id, tp.event_id, tp.invitation_id, tp.teacher_id,
              t.full_name AS teacher_name, t.tsc_number, t.phone AS teacher_phone,
              tp.school_id_snapshot, s.name AS school_name_snapshot,
              tp.school_category_id_snapshot, sc.name AS school_category_name_snapshot,
              tp.participation_type, tp.checked_in_at, tp.notes,
              cu.full_name AS checked_in_by_name,
              ra.id AS allocation_id, ra.room_id, tr.room_name
       FROM training_participants tp
       INNER JOIN teachers t ON t.id = tp.teacher_id
       INNER JOIN schools s ON s.id = tp.school_id_snapshot
       INNER JOIN school_categories sc ON sc.id = tp.school_category_id_snapshot
       LEFT JOIN users cu ON cu.id = tp.checked_in_by
       LEFT JOIN room_allocations ra ON ra.participant_id = tp.id AND ra.is_active = 1
       LEFT JOIN training_rooms tr ON tr.id = ra.room_id
       WHERE tp.event_id = ?
       ORDER BY tp.checked_in_at DESC, tp.id DESC`,
      [eventId]
    ),
    query(
      `SELECT ts.id, ts.event_id, ts.invitation_id, ts.participant_id,
              ts.original_teacher_id, ot.full_name AS original_teacher_name, ot.tsc_number AS original_tsc,
              ts.substitute_teacher_id, st.full_name AS substitute_teacher_name, st.tsc_number AS substitute_tsc,
              ts.reason, ts.verified_at, vu.full_name AS verified_by_name
       FROM teacher_substitutions ts
       INNER JOIN teachers ot ON ot.id = ts.original_teacher_id
       INNER JOIN teachers st ON st.id = ts.substitute_teacher_id
       LEFT JOIN users vu ON vu.id = ts.verified_by
       WHERE ts.event_id = ?
       ORDER BY ts.verified_at DESC, ts.id DESC`,
      [eventId]
    ),
    query(
      `SELECT ti.id, ti.teacher_id, t.full_name AS teacher_name, t.tsc_number,
              s.name AS school_name_snapshot, sc.name AS school_category_name_snapshot,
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
      `SELECT t.id, t.full_name, t.tsc_number, s.name AS school_name
       FROM teachers t
       INNER JOIN schools s ON s.id = t.school_id
       WHERE t.is_active = 1 AND s.is_active = 1 AND s.county_id = ?
         AND NOT EXISTS (
           SELECT 1 FROM training_participants tp
           WHERE tp.event_id = ? AND tp.teacher_id = t.id
         )
       ORDER BY s.name ASC, t.full_name ASC
       LIMIT 300`,
      [event.county_id, eventId]
    )
  ]);

  return {
    event,
    rooms,
    participants,
    substitutions,
    pending_invitations: pendingInvitations,
    available_substitutes: countyTeachers
  };
}

async function createRoom({ eventId, data, user, ipAddress }) {
  const roomName = normalizeOptionalText(data.room_name, { maxLength: 120, fieldName: 'room_name' });
  if (!roomName || roomName.length < 2) {
    throw new AppError(422, 'INVALID_ROOM_NAME', 'room_name must be at least 2 characters.');
  }
  const capacity = parsePositiveInt(data.capacity, 'capacity');
  const schoolCategoryId = parseOptionalPositiveId(data.school_category_id, 'school_category_id');

  return withTransaction(async (conn) => {
    const event = await fetchEventOrThrow(eventId, { conn });
    assertEventScope(user, event);

    if (schoolCategoryId !== null) {
      const [catRows] = await conn.execute('SELECT id, is_active FROM school_categories WHERE id = ? LIMIT 1', [schoolCategoryId]);
      if (!catRows[0] || !catRows[0].is_active) {
        throw new AppError(422, 'INVALID_SCHOOL_CATEGORY', 'Specified school_category_id must exist and be active.');
      }
    }

    const [dupes] = await conn.execute(
      'SELECT id FROM training_rooms WHERE event_id = ? AND room_name = ? LIMIT 1',
      [eventId, roomName]
    );
    if (dupes.length > 0) {
      throw new AppError(409, 'DUPLICATE_ROOM', `Room "${roomName}" already exists for this event.`);
    }

    const [res] = await conn.execute(
      `INSERT INTO training_rooms (event_id, room_name, capacity, school_category_id, is_active)
       VALUES (?, ?, ?, ?, 1)`,
      [eventId, roomName, capacity, schoolCategoryId]
    );

    await recordAudit({
      actorUserId: user.id,
      action: 'training_room.created',
      entityType: 'training_room',
      entityId: res.insertId,
      summary: { event_id: Number(eventId), room_name: roomName, capacity, school_category_id: schoolCategoryId },
      ipAddress,
      conn
    });

    return {
      id: res.insertId,
      event_id: Number(eventId),
      room_name: roomName,
      capacity,
      school_category_id: schoolCategoryId,
      is_active: 1,
      occupied_count: 0
    };
  });
}

async function updateRoom({ eventId, roomId, data, user, ipAddress }) {
  return withTransaction(async (conn) => {
    const event = await fetchEventOrThrow(eventId, { conn });
    assertEventScope(user, event);

    const [rows] = await conn.execute(
      'SELECT id, event_id, room_name, capacity, school_category_id, is_active FROM training_rooms WHERE id = ? AND event_id = ? LIMIT 1 FOR UPDATE',
      [roomId, eventId]
    );
    const current = rows[0];
    if (!current) {
      throw new AppError(404, 'ROOM_NOT_FOUND', 'Training room not found for this event.');
    }

    const nextName =
      data.room_name !== undefined
        ? normalizeOptionalText(data.room_name, { maxLength: 120, fieldName: 'room_name' })
        : current.room_name;
    if (!nextName || nextName.length < 2) {
      throw new AppError(422, 'INVALID_ROOM_NAME', 'room_name must be at least 2 characters.');
    }
    const nextCapacity = data.capacity !== undefined ? parsePositiveInt(data.capacity, 'capacity') : Number(current.capacity);
    const nextActive = data.is_active !== undefined ? (data.is_active ? 1 : 0) : current.is_active;

    const [occRows] = await conn.execute(
      'SELECT COUNT(*) AS occupied FROM room_allocations WHERE room_id = ? AND is_active = 1',
      [roomId]
    );
    const occupied = Number(occRows[0]?.occupied || 0);

    if (nextCapacity < occupied) {
      throw new AppError(
        409,
        'CAPACITY_BELOW_OCCUPANCY',
        `Cannot lower room capacity to ${nextCapacity} while ${occupied} participant(s) are allocated.`
      );
    }
    if (nextActive === 0 && occupied > 0) {
      throw new AppError(
        409,
        'ROOM_NOT_EMPTY',
        `Transfer all ${occupied} active participant(s) out before deactivating this room.`
      );
    }

    const [dupes] = await conn.execute(
      'SELECT id FROM training_rooms WHERE event_id = ? AND room_name = ? AND id <> ? LIMIT 1',
      [eventId, nextName, roomId]
    );
    if (dupes.length > 0) {
      throw new AppError(409, 'DUPLICATE_ROOM', `Another room named "${nextName}" already exists for this event.`);
    }

    await conn.execute(
      'UPDATE training_rooms SET room_name = ?, capacity = ?, is_active = ? WHERE id = ?',
      [nextName, nextCapacity, nextActive, roomId]
    );

    await recordAudit({
      actorUserId: user.id,
      action: 'training_room.updated',
      entityType: 'training_room',
      entityId: roomId,
      summary: {
        event_id: Number(eventId),
        before: { room_name: current.room_name, capacity: current.capacity, is_active: current.is_active },
        after: { room_name: nextName, capacity: nextCapacity, is_active: nextActive }
      },
      ipAddress,
      conn
    });

    return {
      id: Number(roomId),
      event_id: Number(eventId),
      room_name: nextName,
      capacity: nextCapacity,
      is_active: nextActive,
      occupied_count: occupied
    };
  });
}

async function checkInParticipant({ eventId, data, user, ipAddress }) {
  const invitationId = parseOptionalPositiveId(data.invitation_id, 'invitation_id');
  const teacherIdInput = parseOptionalPositiveId(data.teacher_id, 'teacher_id');
  const roomId = parseOptionalPositiveId(data.room_id, 'room_id');
  const requestedType = data.participation_type ? String(data.participation_type).trim().toLowerCase() : null;
  const notes = normalizeOptionalText(data.notes, { maxLength: 255, fieldName: 'notes' });

  if (!invitationId && !teacherIdInput) {
    throw new AppError(422, 'VALIDATION_ERROR', 'Either invitation_id or teacher_id is required for check-in.');
  }

  return withTransaction(async (conn) => {
    const event = await fetchEventOrThrow(eventId, { conn });
    assertEventScope(user, event);
    if (event.status === 'closed' || event.status === 'cancelled') {
      throw new AppError(409, 'EVENT_NOT_OPEN', `Cannot check in participants for a ${event.status} event.`);
    }

    return checkInParticipantTx({
      conn,
      event,
      invitationId,
      teacherIdInput,
      requestedType,
      roomId,
      notes,
      actorUserId: user.id,
      ipAddress
    });
  });
}

async function recordSubstitution({ eventId, data, user, ipAddress }) {
  const invitationId = parsePositiveInt(data.invitation_id, 'invitation_id');
  const substituteTeacherId = parsePositiveInt(data.substitute_teacher_id, 'substitute_teacher_id');
  const reason = normalizeOptionalText(data.reason, { maxLength: 300, fieldName: 'reason' });
  const roomId = parseOptionalPositiveId(data.room_id, 'room_id');

  if (!reason || reason.length < 3) {
    throw new AppError(422, 'REASON_REQUIRED', 'A substitution reason (min 3 characters) is required.');
  }

  return withTransaction(async (conn) => {
    const event = await fetchEventOrThrow(eventId, { conn });
    assertEventScope(user, event);
    if (event.status === 'closed' || event.status === 'cancelled') {
      throw new AppError(409, 'EVENT_NOT_OPEN', `Cannot record substitutions for a ${event.status} event.`);
    }

    const [invRows] = await conn.execute(
      `SELECT id, event_id, teacher_id, invitation_status
       FROM training_invitations
       WHERE id = ? AND event_id = ?
       LIMIT 1 FOR UPDATE`,
      [invitationId, eventId]
    );
    const invitation = invRows[0];
    if (!invitation) {
      throw new AppError(404, 'INVITATION_NOT_FOUND', 'Training invitation not found for this event.');
    }
    if (invitation.invitation_status === 'replaced') {
      throw new AppError(409, 'ALREADY_SUBSTITUTED', 'This invitation has already been substituted.');
    }
    if (invitation.invitation_status === 'cancelled') {
      throw new AppError(409, 'INVITATION_CANCELLED', 'Cannot substitute a cancelled invitation.');
    }

    const originalTeacherId = Number(invitation.teacher_id);
    if (substituteTeacherId === originalTeacherId) {
      throw new AppError(422, 'INVALID_SUBSTITUTE', 'Substitute teacher cannot be the same as the original invitee.');
    }

    const [origCheckedIn] = await conn.execute(
      'SELECT id FROM training_participants WHERE event_id = ? AND teacher_id = ? LIMIT 1',
      [eventId, originalTeacherId]
    );
    if (origCheckedIn.length > 0) {
      throw new AppError(409, 'ORIGINAL_ALREADY_CHECKED_IN', 'Original invitee is already checked in and cannot be substituted.');
    }

    const [subRows] = await conn.execute(
      `SELECT t.id, t.full_name, t.school_id, t.school_category_id, t.is_active,
              s.county_id, s.is_active AS school_active
       FROM teachers t
       INNER JOIN schools s ON s.id = t.school_id
       WHERE t.id = ?
       LIMIT 1`,
      [substituteTeacherId]
    );
    const sub = subRows[0];
    if (!sub || !sub.is_active || !sub.school_active) {
      throw new AppError(422, 'INVALID_TEACHER', 'Substitute teacher does not exist or is inactive.');
    }
    if (Number(sub.county_id) !== Number(event.county_id)) {
      throw new AppError(422, 'TEACHER_COUNTY_MISMATCH', 'Substitute teacher must belong to this event county.');
    }

    const [subCheckedIn] = await conn.execute(
      'SELECT id FROM training_participants WHERE event_id = ? AND teacher_id = ? LIMIT 1',
      [eventId, substituteTeacherId]
    );
    if (subCheckedIn.length > 0) {
      throw new AppError(409, 'ALREADY_CHECKED_IN', 'Substitute teacher is already checked in to this event.');
    }

    const nowUtc = toMysqlUtcDatetime();

    await conn.execute("UPDATE training_invitations SET invitation_status = 'replaced' WHERE id = ?", [invitationId]);

    const [partRes] = await conn.execute(
      `INSERT INTO training_participants
       (event_id, invitation_id, teacher_id, school_id_snapshot, school_category_id_snapshot,
        participation_type, checked_in_at, checked_in_by, notes)
       VALUES (?, ?, ?, ?, ?, 'substitute', ?, ?, ?)`,
      [eventId, invitationId, substituteTeacherId, sub.school_id, sub.school_category_id, nowUtc, user.id, `Substitute: ${reason}`.slice(0, 255)]
    );
    const participantId = partRes.insertId;

    const [subInsert] = await conn.execute(
      `INSERT INTO teacher_substitutions
       (event_id, invitation_id, original_teacher_id, substitute_teacher_id, participant_id, reason, verified_by, verified_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [eventId, invitationId, originalTeacherId, substituteTeacherId, participantId, reason, user.id, nowUtc]
    );

    let allocation = null;
    if (roomId) {
      allocation = await allocateParticipantToRoomTx({
        conn,
        eventId,
        roomId,
        participantId,
        participantCategoryId: sub.school_category_id,
        actorUserId: user.id
      });
    }

    await recordAudit({
      actorUserId: user.id,
      action: 'training_substitution.recorded',
      entityType: 'teacher_substitution',
      entityId: subInsert.insertId,
      summary: {
        event_id: Number(eventId),
        invitation_id: invitationId,
        original_teacher_id: originalTeacherId,
        substitute_teacher_id: substituteTeacherId,
        participant_id: participantId,
        reason,
        room_id: allocation ? allocation.room_id : null
      },
      ipAddress,
      conn
    });

    return {
      id: subInsert.insertId,
      event_id: Number(eventId),
      invitation_id: invitationId,
      original_teacher_id: originalTeacherId,
      substitute_teacher_id: substituteTeacherId,
      participant_id: participantId,
      reason,
      room_allocation: allocation
    };
  });
}

async function transferParticipantRoom({ eventId, participantId, data, user, ipAddress }) {
  const targetRoomId = parsePositiveInt(data.target_room_id, 'target_room_id');
  const reason = normalizeOptionalText(data.reason, { maxLength: 255, fieldName: 'reason' }) || 'Room transfer';

  return withTransaction(async (conn) => {
    const event = await fetchEventOrThrow(eventId, { conn });
    assertEventScope(user, event);

    const [partRows] = await conn.execute(
      `SELECT id, event_id, teacher_id, school_category_id_snapshot
       FROM training_participants
       WHERE id = ? AND event_id = ?
       LIMIT 1 FOR UPDATE`,
      [participantId, eventId]
    );
    const participant = partRows[0];
    if (!participant) {
      throw new AppError(404, 'PARTICIPANT_NOT_FOUND', 'Checked-in participant not found for this event.');
    }

    return assignOrTransferParticipantRoomTx({
      conn,
      eventId,
      participantId,
      participantCategoryId: participant.school_category_id_snapshot,
      targetRoomId,
      actorUserId: user.id,
      reason,
      throwIfSameRoom: true,
      ipAddress
    });
  });
}

module.exports = {
  getEventLogisticsSummary,
  createRoom,
  updateRoom,
  checkInParticipant,
  recordSubstitution,
  transferParticipantRoom,
  allocateParticipantToRoomTx,
  assignOrTransferParticipantRoomTx,
  checkInParticipantTx
};
