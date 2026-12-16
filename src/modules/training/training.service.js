const { query, withTransaction } = require('../../config/db');
const { AppError } = require('../../utils/apiResponse');
const { parsePagination, todayNairobiIso } = require('../../utils/dates');
const { parsePositiveInt, parseIsoDateOnly } = require('../../middleware/validate');
const {
  normalizeOptionalCode,
  normalizeOptionalText,
  normalizeName,
  normalizeOptionalEmail,
  normalizeOptionalPhone
} = require('../../utils/normalize');
const {
  parseSpreadsheetUpload,
  buildCsvBuffer,
  buildXlsxBuffer
} = require('../../utils/spreadsheet');
const { recordAudit } = require('../audit/audit.service');
const { recomputeEligibilityForInitialEvent } = require('../eligibility/eligibility.service');

const VALID_EVENT_TYPES = new Set(['initial', 'review']);
const VALID_EVENT_STATUSES = new Set(['planned', 'active', 'closed', 'cancelled']);
const VALID_INVITATION_STATUSES = new Set(['invited', 'confirmed', 'replaced', 'cancelled']);
const MAX_EVENT_DURATION_DAYS = 30;
const DEFAULT_EVENT_ROOMS = Object.freeze([
  { room_name: 'Room 1', capacity: 50, school_category_id: null },
  { room_name: 'Room 2', capacity: 50, school_category_id: null },
  { room_name: 'Room 3', capacity: 46, school_category_id: null }
]);

function normalizeRoomsInput(rawRooms) {
  if (rawRooms === undefined) {
    return DEFAULT_EVENT_ROOMS.map((r) => ({ ...r }));
  }
  if (!Array.isArray(rawRooms)) {
    throw new AppError(422, 'INVALID_ROOMS', 'rooms must be an array of { room_name, capacity } entries.');
  }
  const seenNames = new Set();
  const normalized = [];
  for (const r of rawRooms) {
    const roomName = normalizeOptionalText(r?.room_name, { maxLength: 120, fieldName: 'room_name' });
    if (!roomName || roomName.length < 2) {
      throw new AppError(422, 'INVALID_ROOM_NAME', 'Each room_name must be at least 2 characters.');
    }
    const lower = roomName.toLowerCase();
    if (seenNames.has(lower)) {
      throw new AppError(409, 'DUPLICATE_ROOM', `Duplicate room name "${roomName}" in event setup.`);
    }
    seenNames.add(lower);

    const capacity = parsePositiveInt(r?.capacity, 'capacity');
    const schoolCategoryId = parseOptionalPositiveId(r?.school_category_id, 'school_category_id');
    normalized.push({ room_name: roomName, capacity, school_category_id: schoolCategoryId });
  }
  return normalized;
}

function computeDateRangeDays(startDate, endDate) {
  const start = new Date(`${startDate}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);
  if (end < start) {
    throw new AppError(422, 'INVALID_DATE_RANGE', 'end_date cannot be earlier than start_date.');
  }
  const diffDays = Math.round((end.getTime() - start.getTime()) / (24 * 60 * 60 * 1000)) + 1;
  if (diffDays > MAX_EVENT_DURATION_DAYS) {
    throw new AppError(422, 'DURATION_TOO_LONG', `Training event duration cannot exceed ${MAX_EVENT_DURATION_DAYS} days.`);
  }
  const days = [];
  for (let i = 0; i < diffDays; i += 1) {
    const d = new Date(start.getTime() + i * 24 * 60 * 60 * 1000);
    days.push({
      dayNumber: i + 1,
      sessionDate: d.toISOString().slice(0, 10)
    });
  }
  return days;
}

function assertEventScope(user, event) {
  if (!user) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.');
  if (user.isGlobalScope) return;
  const countyAllowed = user.countyIds.includes(Number(event.county_id));
  const eventAllowed = user.eventIds.includes(Number(event.id));
  if (!countyAllowed && !eventAllowed) {
    throw new AppError(403, 'SCOPE_FORBIDDEN', 'Access denied for the requested training event.');
  }
}

function assertCountyScopeForWrite(user, countyId) {
  if (!user) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.');
  if (user.isGlobalScope) return;
  if (!user.countyIds.includes(Number(countyId))) {
    throw new AppError(403, 'SCOPE_FORBIDDEN', 'Access denied for the requested county.');
  }
}

function parseOptionalPositiveId(raw, fieldName) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  return parsePositiveInt(raw, fieldName);
}

/**
 * Validates county, optional school category, and parent initial event alignment inside a transaction.
 * Shared by createTrainingEvent and updateTrainingEvent.
 */
async function validateEventReferencesTx({
  conn,
  eventType,
  countyId,
  schoolCategoryId,
  parentInitialEventId,
  excludeEventId = null
}) {
  const [countyRows] = await conn.execute('SELECT id, is_active FROM counties WHERE id = ? LIMIT 1', [countyId]);
  if (!countyRows[0] || !countyRows[0].is_active) {
    throw new AppError(422, 'INVALID_COUNTY', 'Specified county must exist and be active.');
  }

  if (schoolCategoryId !== null) {
    const [catRows] = await conn.execute('SELECT id, is_active FROM school_categories WHERE id = ? LIMIT 1', [schoolCategoryId]);
    if (!catRows[0] || !catRows[0].is_active) {
      throw new AppError(422, 'INVALID_SCHOOL_CATEGORY', 'Specified school_category_id must exist and be active.');
    }
  }

  if (eventType === 'initial' && parentInitialEventId !== null) {
    throw new AppError(422, 'INVALID_PARENT_EVENT', 'Initial training events cannot reference a parent_initial_event_id.');
  }

  if (parentInitialEventId !== null) {
    const [parentRows] = await conn.execute(
      'SELECT id, event_type, county_id FROM training_events WHERE id = ? LIMIT 1',
      [parentInitialEventId]
    );
    const parent = parentRows[0];
    const isSelfRef = excludeEventId !== null && Number(parent?.id) === Number(excludeEventId);
    if (!parent || isSelfRef || parent.event_type !== 'initial' || Number(parent.county_id) !== Number(countyId)) {
      throw new AppError(
        422,
        'INVALID_PARENT_EVENT',
        'parent_initial_event_id must reference an initial training event in the same county.'
      );
    }
  }
}

async function listTrainingEvents({ queryParams = {}, user } = {}) {
  const { page, limit, offset } = parsePagination(queryParams);
  const where = ['1=1'];
  const params = [];

  if (user && !user.isGlobalScope) {
    const scopeClauses = [];
    if (user.countyIds.length > 0) {
      const ph = user.countyIds.map(() => '?').join(',');
      scopeClauses.push(`te.county_id IN (${ph})`);
      params.push(...user.countyIds);
    }
    if (user.eventIds.length > 0) {
      const ph = user.eventIds.map(() => '?').join(',');
      scopeClauses.push(`te.id IN (${ph})`);
      params.push(...user.eventIds);
    }
    if (scopeClauses.length === 0) {
      return { items: [], meta: { page, limit, total: 0 } };
    }
    where.push(`(${scopeClauses.join(' OR ')})`);
  }

  if (queryParams.event_type && VALID_EVENT_TYPES.has(queryParams.event_type)) {
    where.push('te.event_type = ?');
    params.push(queryParams.event_type);
  }
  if (queryParams.status && VALID_EVENT_STATUSES.has(queryParams.status)) {
    where.push('te.status = ?');
    params.push(queryParams.status);
  }
  if (queryParams.county_id !== undefined && queryParams.county_id !== '') {
    const reqCountyId = parsePositiveInt(queryParams.county_id, 'county_id');
    if (user && !user.isGlobalScope && !user.countyIds.includes(reqCountyId)) {
      throw new AppError(403, 'SCOPE_FORBIDDEN', 'Access denied for training events in the requested county.');
    }
    where.push('te.county_id = ?');
    params.push(reqCountyId);
  }
  if (queryParams.school_category_id !== undefined && queryParams.school_category_id !== '') {
    where.push('te.school_category_id = ?');
    params.push(parsePositiveInt(queryParams.school_category_id, 'school_category_id'));
  }
  const todayIso = todayNairobiIso();
  const rawTimeframe = queryParams.timeframe ? String(queryParams.timeframe).trim().toLowerCase() : 'all';
  let orderBySql = 'te.start_date DESC, te.id DESC';

  if (rawTimeframe === 'future' || rawTimeframe === 'upcoming') {
    where.push("te.end_date >= ? AND te.status IN ('planned', 'active')");
    params.push(todayIso);
    orderBySql = 'te.start_date ASC, te.id ASC';
  } else if (rawTimeframe === 'past') {
    where.push("(te.end_date < ? OR te.status IN ('closed', 'cancelled'))");
    params.push(todayIso);
    orderBySql = 'te.start_date DESC, te.id DESC';
  }

  if (queryParams.search && String(queryParams.search).trim()) {
    const term = `%${String(queryParams.search).trim()}%`;
    where.push('(te.title LIKE ? OR te.venue LIKE ?)');
    params.push(term, term);
  }

  const whereSql = where.join(' AND ');
  const countRows = await query(`SELECT COUNT(*) AS total FROM training_events te WHERE ${whereSql}`, params);
  const total = Number(countRows[0]?.total || 0);

  const items = await query(
    `SELECT te.id, te.event_type, te.parent_initial_event_id,
            pe.title AS parent_event_title,
            te.county_id, c.code AS county_code, c.name AS county_name,
            te.school_category_id, sc.code AS school_category_code, sc.name AS school_category_name,
            te.title, te.venue,
            DATE_FORMAT(te.start_date, '%Y-%m-%d') AS start_date,
            DATE_FORMAT(te.end_date, '%Y-%m-%d') AS end_date,
            te.duration_days, te.qualifying_days_required, te.status, te.notes,
            te.created_by, u.full_name AS created_by_name,
            te.created_at, te.updated_at,
            (SELECT COUNT(*) FROM training_days td WHERE td.event_id = te.id) AS day_count,
            (SELECT COUNT(*) FROM training_rooms tr WHERE tr.event_id = te.id AND tr.is_active = 1) AS room_count,
            (SELECT COALESCE(SUM(tr.capacity), 0) FROM training_rooms tr WHERE tr.event_id = te.id AND tr.is_active = 1) AS total_room_capacity,
            (SELECT COUNT(*) FROM training_invitations ti WHERE ti.event_id = te.id AND ti.invitation_status <> 'cancelled') AS invitation_count,
            (SELECT COUNT(*) FROM training_invitations ti WHERE ti.event_id = te.id AND ti.invitation_status = 'confirmed') AS confirmed_count
     FROM training_events te
     INNER JOIN counties c ON c.id = te.county_id
     LEFT JOIN school_categories sc ON sc.id = te.school_category_id
     LEFT JOIN training_events pe ON pe.id = te.parent_initial_event_id
     LEFT JOIN users u ON u.id = te.created_by
     WHERE ${whereSql}
     ORDER BY ${orderBySql}
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  for (const ev of items) {
    ev.is_past = ev.end_date < todayIso || ev.status === 'closed' || ev.status === 'cancelled';
    ev.room_count = Number(ev.room_count || 0);
    ev.total_room_capacity = Number(ev.total_room_capacity || 0);
  }

  return { items, meta: { page, limit, total } };
}

async function getTrainingEventById(eventId, { user } = {}) {
  const rows = await query(
    `SELECT te.id, te.event_type, te.parent_initial_event_id,
            pe.title AS parent_event_title,
            te.county_id, c.code AS county_code, c.name AS county_name,
            te.school_category_id, sc.code AS school_category_code, sc.name AS school_category_name,
            te.title, te.venue,
            DATE_FORMAT(te.start_date, '%Y-%m-%d') AS start_date,
            DATE_FORMAT(te.end_date, '%Y-%m-%d') AS end_date,
            te.duration_days, te.qualifying_days_required, te.status, te.notes,
            te.created_by, u.full_name AS created_by_name,
            te.created_at, te.updated_at
     FROM training_events te
     INNER JOIN counties c ON c.id = te.county_id
     LEFT JOIN school_categories sc ON sc.id = te.school_category_id
     LEFT JOIN training_events pe ON pe.id = te.parent_initial_event_id
     LEFT JOIN users u ON u.id = te.created_by
     WHERE te.id = ?
     LIMIT 1`,
    [eventId]
  );
  const event = rows[0];
  if (!event) {
    throw new AppError(404, 'EVENT_NOT_FOUND', 'Training event not found.');
  }
  if (user) {
    assertEventScope(user, event);
  }

  const [days, rooms, invitations] = await Promise.all([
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
       ORDER BY tr.id ASC`,
      [eventId]
    ),
    query(
      `SELECT ti.id, ti.event_id, ti.teacher_id,
              t.full_name AS teacher_name, t.tsc_number, t.phone AS teacher_phone, t.email AS teacher_email,
              ti.school_id_snapshot, ss.name AS school_name_snapshot, ss.institution_code AS school_code_snapshot,
              ti.school_category_id_snapshot, scs.name AS school_category_name_snapshot,
              t.school_id AS current_school_id, cs.name AS current_school_name,
              ti.invitation_status, ti.notes,
              ti.invited_by, iu.full_name AS invited_by_name,
              ti.created_at, ti.updated_at
       FROM training_invitations ti
       INNER JOIN teachers t ON t.id = ti.teacher_id
       INNER JOIN schools ss ON ss.id = ti.school_id_snapshot
       INNER JOIN school_categories scs ON scs.id = ti.school_category_id_snapshot
       INNER JOIN schools cs ON cs.id = t.school_id
       LEFT JOIN users iu ON iu.id = ti.invited_by
       WHERE ti.event_id = ?
       ORDER BY ss.name ASC, t.full_name ASC`,
      [eventId]
    )
  ]);

  return { ...event, days, rooms, invitations };
}

async function listEligibleTeachersForInvitation(eventId, { user } = {}) {
  const eventRows = await query(
    'SELECT id, event_type, parent_initial_event_id, county_id, school_category_id FROM training_events WHERE id = ? LIMIT 1',
    [eventId]
  );
  const event = eventRows[0];
  if (!event) {
    throw new AppError(404, 'EVENT_NOT_FOUND', 'Training event not found.');
  }
  if (user) assertEventScope(user, event);

  const where = [
    't.is_active = 1',
    's.is_active = 1',
    's.county_id = ?',
    'NOT EXISTS (SELECT 1 FROM training_invitations ti WHERE ti.event_id = ? AND ti.teacher_id = t.id)'
  ];
  const params = [event.county_id, eventId];

  if (event.school_category_id) {
    where.push('t.school_category_id = ?');
    params.push(event.school_category_id);
  }

  if (event.event_type === 'review' && event.parent_initial_event_id) {
    await recomputeEligibilityForInitialEvent(event.parent_initial_event_id);
    where.push(
      'EXISTS (SELECT 1 FROM review_eligibility re WHERE re.initial_event_id = ? AND re.teacher_id = t.id AND re.is_eligible = 1)'
    );
    params.push(event.parent_initial_event_id);
  }

  return query(
    `SELECT t.id, t.full_name, t.tsc_number, t.school_id, s.name AS school_name,
            t.school_category_id, sc.name AS school_category_name
     FROM teachers t
     INNER JOIN schools s ON s.id = t.school_id
     INNER JOIN school_categories sc ON sc.id = t.school_category_id
     WHERE ${where.join(' AND ')}
     ORDER BY s.name ASC, t.full_name ASC
     LIMIT 300`,
    params
  );
}

async function createTrainingEvent({ data, user, ipAddress }) {
  const eventType = String(data.event_type || '').trim().toLowerCase();
  if (!VALID_EVENT_TYPES.has(eventType)) {
    throw new AppError(422, 'INVALID_EVENT_TYPE', 'event_type must be initial or review.');
  }

  const countyId = parsePositiveInt(data.county_id, 'county_id');
  assertCountyScopeForWrite(user, countyId);

  const schoolCategoryId = parseOptionalPositiveId(data.school_category_id, 'school_category_id');
  const parentInitialEventId = parseOptionalPositiveId(data.parent_initial_event_id, 'parent_initial_event_id');

  if (eventType === 'initial' && parentInitialEventId !== null) {
    throw new AppError(422, 'INVALID_PARENT_EVENT', 'Initial training events cannot reference a parent_initial_event_id.');
  }

  const title = normalizeOptionalText(data.title, { maxLength: 180, fieldName: 'title' });
  const venue = normalizeOptionalText(data.venue, { maxLength: 180, fieldName: 'venue' });
  if (!title || title.length < 3) {
    throw new AppError(422, 'INVALID_TITLE', 'Event title must be at least 3 characters.');
  }
  if (!venue || venue.length < 2) {
    throw new AppError(422, 'INVALID_VENUE', 'Event venue must be at least 2 characters.');
  }

  const startDate = parseIsoDateOnly(data.start_date, 'start_date');
  const endDate = parseIsoDateOnly(data.end_date || startDate, 'end_date');
  const days = computeDateRangeDays(startDate, endDate);
  const durationDays = days.length;

  let qualifyingDaysRequired = 1;
  if (data.qualifying_days_required !== undefined && data.qualifying_days_required !== null && String(data.qualifying_days_required).trim() !== '') {
    qualifyingDaysRequired = parsePositiveInt(data.qualifying_days_required, 'qualifying_days_required');
  }
  if (qualifyingDaysRequired > durationDays) {
    throw new AppError(422, 'INVALID_QUALIFYING_DAYS', 'qualifying_days_required cannot exceed duration_days.');
  }

  const notes = normalizeOptionalText(data.notes, { maxLength: 500, fieldName: 'notes' });
  const roomsToCreate = normalizeRoomsInput(data.rooms);

  return withTransaction(async (conn) => {
    await validateEventReferencesTx({
      conn,
      eventType,
      countyId,
      schoolCategoryId,
      parentInitialEventId
    });

    const [insertRes] = await conn.execute(
      `INSERT INTO training_events
       (event_type, parent_initial_event_id, county_id, school_category_id, title, venue,
        start_date, end_date, duration_days, qualifying_days_required, status, notes, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'planned', ?, ?)`,
      [
        eventType,
        parentInitialEventId,
        countyId,
        schoolCategoryId,
        title,
        venue,
        startDate,
        endDate,
        durationDays,
        qualifyingDaysRequired,
        notes,
        user.id
      ]
    );
    const eventId = insertRes.insertId;

    const insertedDays = [];
    for (const day of days) {
      const [dRes] = await conn.execute(
        'INSERT INTO training_days (event_id, day_number, session_date) VALUES (?, ?, ?)',
        [eventId, day.dayNumber, day.sessionDate]
      );
      insertedDays.push({
        id: dRes.insertId,
        event_id: eventId,
        day_number: day.dayNumber,
        session_date: day.sessionDate
      });
    }

    const insertedRooms = [];
    for (const room of roomsToCreate) {
      const [rRes] = await conn.execute(
        `INSERT INTO training_rooms (event_id, room_name, capacity, school_category_id, is_active)
         VALUES (?, ?, ?, ?, 1)`,
        [eventId, room.room_name, room.capacity, room.school_category_id]
      );
      insertedRooms.push({
        id: rRes.insertId,
        event_id: eventId,
        room_name: room.room_name,
        capacity: room.capacity,
        school_category_id: room.school_category_id,
        is_active: 1,
        occupied_count: 0
      });
    }

    const totalRoomCapacity = insertedRooms.reduce((sum, r) => sum + Number(r.capacity), 0);

    await recordAudit({
      actorUserId: user.id,
      action: 'training_event.created',
      entityType: 'training_event',
      entityId: eventId,
      summary: {
        event_type: eventType,
        county_id: countyId,
        school_category_id: schoolCategoryId,
        title,
        venue,
        start_date: startDate,
        end_date: endDate,
        duration_days: durationDays,
        room_count: insertedRooms.length,
        total_room_capacity: totalRoomCapacity
      },
      ipAddress,
      conn
    });

    return {
      id: eventId,
      event_type: eventType,
      parent_initial_event_id: parentInitialEventId,
      county_id: countyId,
      school_category_id: schoolCategoryId,
      title,
      venue,
      start_date: startDate,
      end_date: endDate,
      duration_days: durationDays,
      qualifying_days_required: qualifyingDaysRequired,
      status: 'planned',
      notes,
      days: insertedDays,
      rooms: insertedRooms
    };
  });
}

async function updateTrainingEvent({ eventId, data, user, ipAddress }) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      `SELECT id, event_type, parent_initial_event_id, county_id, school_category_id,
              title, venue, DATE_FORMAT(start_date, '%Y-%m-%d') AS start_date,
              DATE_FORMAT(end_date, '%Y-%m-%d') AS end_date,
              duration_days, qualifying_days_required, status, notes
       FROM training_events
       WHERE id = ?
       LIMIT 1 FOR UPDATE`,
      [eventId]
    );
    const current = rows[0];
    if (!current) {
      throw new AppError(404, 'EVENT_NOT_FOUND', 'Training event not found.');
    }
    assertEventScope(user, current);
    assertCountyScopeForWrite(user, current.county_id);

    const nextEventType =
      data.event_type !== undefined ? String(data.event_type).trim().toLowerCase() : current.event_type;
    if (!VALID_EVENT_TYPES.has(nextEventType)) {
      throw new AppError(422, 'INVALID_EVENT_TYPE', 'event_type must be initial or review.');
    }

    const nextCountyId =
      data.county_id !== undefined ? parsePositiveInt(data.county_id, 'county_id') : Number(current.county_id);
    const currentCategoryId = current.school_category_id !== null ? Number(current.school_category_id) : null;
    const nextCategoryId =
      data.school_category_id !== undefined
        ? parseOptionalPositiveId(data.school_category_id, 'school_category_id')
        : currentCategoryId;
    const currentParentId =
      current.parent_initial_event_id !== null ? Number(current.parent_initial_event_id) : null;
    const nextParentId =
      data.parent_initial_event_id !== undefined
        ? parseOptionalPositiveId(data.parent_initial_event_id, 'parent_initial_event_id')
        : nextEventType === 'initial'
          ? null
          : currentParentId;

    const structuralChanged =
      nextEventType !== current.event_type ||
      nextCountyId !== Number(current.county_id) ||
      nextCategoryId !== currentCategoryId ||
      nextParentId !== currentParentId;

    if (structuralChanged) {
      if (current.status !== 'planned') {
        throw new AppError(
          409,
          'EVENT_STRUCTURE_LOCKED',
          'Event type, county, category, and parent event can only be changed while status is planned.'
        );
      }
      if (nextCountyId !== Number(current.county_id)) {
        assertCountyScopeForWrite(user, nextCountyId);
      }
      const [rosterRows] = await conn.execute(
        `SELECT
           (SELECT COUNT(*) FROM training_invitations WHERE event_id = ?) AS inv_cnt,
           (SELECT COUNT(*) FROM training_participants WHERE event_id = ?) AS part_cnt`,
        [eventId, eventId]
      );
      const rosterCount = Number(rosterRows[0]?.inv_cnt || 0) + Number(rosterRows[0]?.part_cnt || 0);
      if (
        rosterCount > 0 &&
        (nextEventType !== current.event_type ||
          nextCountyId !== Number(current.county_id) ||
          nextCategoryId !== currentCategoryId)
      ) {
        throw new AppError(
          409,
          'EVENT_HAS_ROSTER',
          'Cannot change event type, county, or category after teachers have been invited or checked in.'
        );
      }
      await validateEventReferencesTx({
        conn,
        eventType: nextEventType,
        countyId: nextCountyId,
        schoolCategoryId: nextCategoryId,
        parentInitialEventId: nextParentId,
        excludeEventId: eventId
      });
    }

    const nextTitle =
      data.title !== undefined ? normalizeOptionalText(data.title, { maxLength: 180, fieldName: 'title' }) : current.title;
    const nextVenue =
      data.venue !== undefined ? normalizeOptionalText(data.venue, { maxLength: 180, fieldName: 'venue' }) : current.venue;
    if (!nextTitle || nextTitle.length < 3) {
      throw new AppError(422, 'INVALID_TITLE', 'Event title must be at least 3 characters.');
    }
    if (!nextVenue || nextVenue.length < 2) {
      throw new AppError(422, 'INVALID_VENUE', 'Event venue must be at least 2 characters.');
    }

    const nextStatus = data.status !== undefined ? String(data.status).trim().toLowerCase() : current.status;
    if (!VALID_EVENT_STATUSES.has(nextStatus)) {
      throw new AppError(422, 'INVALID_STATUS', 'status must be planned, active, closed, or cancelled.');
    }

    const nextStart =
      data.start_date !== undefined ? parseIsoDateOnly(data.start_date, 'start_date') : current.start_date;
    const nextEnd =
      data.end_date !== undefined ? parseIsoDateOnly(data.end_date, 'end_date') : current.end_date;

    const datesChanged = nextStart !== current.start_date || nextEnd !== current.end_date;
    if (datesChanged && current.status !== 'planned') {
      throw new AppError(409, 'EVENT_DATES_LOCKED', 'Event dates can only be changed while status is planned.');
    }

    const days = computeDateRangeDays(nextStart, nextEnd);
    const nextDuration = days.length;

    const nextQualifying =
      data.qualifying_days_required !== undefined
        ? parsePositiveInt(data.qualifying_days_required, 'qualifying_days_required')
        : Math.min(current.qualifying_days_required, nextDuration);
    if (nextQualifying > nextDuration) {
      throw new AppError(422, 'INVALID_QUALIFYING_DAYS', 'qualifying_days_required cannot exceed duration_days.');
    }

    const nextNotes =
      data.notes !== undefined ? normalizeOptionalText(data.notes, { maxLength: 500, fieldName: 'notes' }) : current.notes;

    if (datesChanged) {
      const [attRows] = await conn.execute(
        'SELECT COUNT(*) AS cnt FROM training_attendance WHERE event_id = ?',
        [eventId]
      );
      if (Number(attRows[0]?.cnt || 0) > 0) {
        throw new AppError(409, 'ATTENDANCE_EXISTS', 'Cannot modify event dates after attendance has been recorded.');
      }
    }

    await conn.execute(
      `UPDATE training_events
       SET event_type = ?, parent_initial_event_id = ?, county_id = ?, school_category_id = ?,
           title = ?, venue = ?, start_date = ?, end_date = ?,
           duration_days = ?, qualifying_days_required = ?, status = ?, notes = ?
       WHERE id = ?`,
      [
        nextEventType,
        nextParentId,
        nextCountyId,
        nextCategoryId,
        nextTitle,
        nextVenue,
        nextStart,
        nextEnd,
        nextDuration,
        nextQualifying,
        nextStatus,
        nextNotes,
        eventId
      ]
    );

    if (datesChanged) {
      await conn.execute('DELETE FROM training_days WHERE event_id = ?', [eventId]);
      for (const day of days) {
        await conn.execute(
          'INSERT INTO training_days (event_id, day_number, session_date) VALUES (?, ?, ?)',
          [eventId, day.dayNumber, day.sessionDate]
        );
      }
    }

    await recordAudit({
      actorUserId: user.id,
      action: nextStatus !== current.status ? 'training_event.status_changed' : 'training_event.updated',
      entityType: 'training_event',
      entityId: eventId,
      summary: {
        before: {
          event_type: current.event_type,
          county_id: Number(current.county_id),
          school_category_id: currentCategoryId,
          parent_initial_event_id: currentParentId,
          status: current.status,
          start_date: current.start_date,
          end_date: current.end_date,
          title: current.title,
          venue: current.venue
        },
        after: {
          event_type: nextEventType,
          county_id: nextCountyId,
          school_category_id: nextCategoryId,
          parent_initial_event_id: nextParentId,
          status: nextStatus,
          start_date: nextStart,
          end_date: nextEnd,
          title: nextTitle,
          venue: nextVenue
        }
      },
      ipAddress,
      conn
    });

    return {
      id: Number(eventId),
      event_type: nextEventType,
      parent_initial_event_id: nextParentId,
      county_id: nextCountyId,
      school_category_id: nextCategoryId,
      title: nextTitle,
      venue: nextVenue,
      start_date: nextStart,
      end_date: nextEnd,
      duration_days: nextDuration,
      qualifying_days_required: nextQualifying,
      status: nextStatus,
      notes: nextNotes
    };
  });
}

/**
 * Adds single or bulk teacher invitations to a training event (FR-019, FR-020).
 * Snapshots school_id and school_category_id at invitation time (Phase 0 #15).
 */
async function addInvitations({ eventId, data, user, ipAddress }) {
  const isSingle = data.teacher_id !== undefined && !Array.isArray(data.teacher_ids);
  const rawIds = Array.isArray(data.teacher_ids) ? data.teacher_ids : [data.teacher_id];
  const teacherIds = [...new Set(rawIds.map((id) => parsePositiveInt(id, 'teacher_id')))];
  if (teacherIds.length === 0) {
    throw new AppError(422, 'VALIDATION_ERROR', 'At least one teacher_id is required.');
  }

  const notes = normalizeOptionalText(data.notes, { maxLength: 255, fieldName: 'notes' });

  return withTransaction(async (conn) => {
    const [eventRows] = await conn.execute(
      'SELECT id, event_type, parent_initial_event_id, county_id, school_category_id, status FROM training_events WHERE id = ? LIMIT 1 FOR UPDATE',
      [eventId]
    );
    const event = eventRows[0];
    if (!event) {
      throw new AppError(404, 'EVENT_NOT_FOUND', 'Training event not found.');
    }
    assertEventScope(user, event);

    if (event.status === 'closed' || event.status === 'cancelled') {
      throw new AppError(409, 'EVENT_NOT_OPEN', `Cannot invite teachers to a ${event.status} event.`);
    }

    const placeholders = teacherIds.map(() => '?').join(',');
    const [teacherRows] = await conn.execute(
      `SELECT t.id, t.full_name, t.school_id, t.school_category_id, t.is_active,
              s.county_id, s.is_active AS school_active
       FROM teachers t
       INNER JOIN schools s ON s.id = t.school_id
       WHERE t.id IN (${placeholders})`,
      teacherIds
    );
    const teacherById = new Map(teacherRows.map((t) => [Number(t.id), t]));

    for (const tid of teacherIds) {
      const t = teacherById.get(tid);
      if (!t || !t.is_active || !t.school_active) {
        throw new AppError(422, 'INVALID_TEACHER', `Teacher #${tid} does not exist or is inactive.`);
      }
      if (Number(t.county_id) !== Number(event.county_id)) {
        throw new AppError(
          422,
          'TEACHER_COUNTY_MISMATCH',
          `Teacher "${t.full_name}" does not belong to this event's county.`
        );
      }
      if (event.school_category_id && Number(t.school_category_id) !== Number(event.school_category_id)) {
        throw new AppError(
          422,
          'TEACHER_CATEGORY_MISMATCH',
          `Teacher "${t.full_name}" does not match the event's target school category.`
        );
      }
    }

    // Enforce Review Training Eligibility (FR-039–FR-041) when inviting to a linked review event
    if (event.event_type === 'review' && event.parent_initial_event_id) {
      await recomputeEligibilityForInitialEvent(event.parent_initial_event_id, { conn });
      const [eligRows] = await conn.execute(
        `SELECT teacher_id FROM review_eligibility
         WHERE initial_event_id = ? AND is_eligible = 1 AND teacher_id IN (${placeholders})`,
        [event.parent_initial_event_id, ...teacherIds]
      );
      const eligibleSet = new Set(eligRows.map((r) => Number(r.teacher_id)));
      for (const tid of teacherIds) {
        if (!eligibleSet.has(tid)) {
          const t = teacherById.get(tid);
          throw new AppError(
            409,
            'TEACHER_NOT_ELIGIBLE_FOR_REVIEW',
            `Teacher "${t.full_name}" is not eligible for review training based on parent initial event attendance or an authorized exception.`
          );
        }
      }
    }

    const [existingRows] = await conn.execute(
      `SELECT teacher_id FROM training_invitations WHERE event_id = ? AND teacher_id IN (${placeholders})`,
      [eventId, ...teacherIds]
    );
    const alreadyInvited = new Set(existingRows.map((r) => Number(r.teacher_id)));

    if (isSingle && alreadyInvited.has(teacherIds[0])) {
      throw new AppError(409, 'ALREADY_INVITED', 'This teacher is already invited to this training event.');
    }

    const created = [];
    let skippedCount = 0;

    for (const tid of teacherIds) {
      if (alreadyInvited.has(tid)) {
        skippedCount += 1;
        continue;
      }
      const t = teacherById.get(tid);
      const [res] = await conn.execute(
        `INSERT INTO training_invitations
         (event_id, teacher_id, school_id_snapshot, school_category_id_snapshot, invitation_status, notes, invited_by)
         VALUES (?, ?, ?, ?, 'invited', ?, ?)`,
        [eventId, tid, t.school_id, t.school_category_id, notes, user.id]
      );
      created.push({
        id: res.insertId,
        event_id: Number(eventId),
        teacher_id: tid,
        school_id_snapshot: Number(t.school_id),
        school_category_id_snapshot: Number(t.school_category_id),
        invitation_status: 'invited'
      });
    }

    await recordAudit({
      actorUserId: user.id,
      action: 'training_invitations.added',
      entityType: 'training_event',
      entityId: eventId,
      summary: {
        invited_count: created.length,
        skipped_count: skippedCount,
        teacher_ids: created.map((c) => c.teacher_id)
      },
      ipAddress,
      conn
    });

    return {
      invited_count: created.length,
      skipped_count: skippedCount,
      invitations: created
    };
  });
}

async function updateInvitation({ eventId, invitationId, data, user, ipAddress }) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      `SELECT ti.id, ti.event_id, ti.teacher_id, ti.invitation_status, ti.notes,
              te.county_id, te.status AS event_status
       FROM training_invitations ti
       INNER JOIN training_events te ON te.id = ti.event_id
       WHERE ti.id = ? AND ti.event_id = ?
       LIMIT 1 FOR UPDATE`,
      [invitationId, eventId]
    );
    const current = rows[0];
    if (!current) {
      throw new AppError(404, 'INVITATION_NOT_FOUND', 'Training invitation not found for this event.');
    }
    assertEventScope(user, { id: current.event_id, county_id: current.county_id });

    const nextStatus =
      data.invitation_status !== undefined
        ? String(data.invitation_status).trim().toLowerCase()
        : current.invitation_status;
    if (!VALID_INVITATION_STATUSES.has(nextStatus)) {
      throw new AppError(422, 'INVALID_INVITATION_STATUS', 'invitation_status must be invited, confirmed, replaced, or cancelled.');
    }
    const nextNotes =
      data.notes !== undefined ? normalizeOptionalText(data.notes, { maxLength: 255, fieldName: 'notes' }) : current.notes;

    await conn.execute(
      'UPDATE training_invitations SET invitation_status = ?, notes = ? WHERE id = ?',
      [nextStatus, nextNotes, invitationId]
    );

    await recordAudit({
      actorUserId: user.id,
      action: 'training_invitation.updated',
      entityType: 'training_invitation',
      entityId: invitationId,
      summary: {
        event_id: Number(eventId),
        teacher_id: Number(current.teacher_id),
        before: { invitation_status: current.invitation_status },
        after: { invitation_status: nextStatus }
      },
      ipAddress,
      conn
    });

    return {
      id: Number(invitationId),
      event_id: Number(eventId),
      teacher_id: Number(current.teacher_id),
      invitation_status: nextStatus,
      notes: nextNotes
    };
  });
}

const INVITATION_IMPORT_TEMPLATE = {
  headers: [
    'S/No',
    'Name',
    'Tsc No',
    'Telephone No.',
    'Email Address',
    'School Name',
    'County',
    'School Sub County',
    'School Code',
    'School Phase (Primary/Junior)',
    'Special School (Yes/No)',
    'Subjects (Subjects taught by the teacher)',
    'Type of special School (e.g. Visually Impaired)'
  ]
};

function pickSpreadsheetField(values, aliases) {
  for (const key of aliases) {
    if (values[key] !== undefined && String(values[key]).trim() !== '') {
      return String(values[key]).trim();
    }
  }
  return '';
}

function getInvitationImportTemplate(format = 'xlsx', event = null) {
  const fmt = String(format || 'xlsx').trim().toLowerCase();
  const sampleRows = [
    {
      'S/No': '1',
      Name: 'Bernard Mwangangi',
      'Tsc No': '342037',
      'Telephone No.': '0726757449',
      'Email Address': 'bmwangangi@example.org',
      'School Name': 'Ivumbuni Primary School',
      County: event?.county_name || 'Machakos',
      'School Sub County': 'Machakos',
      'School Code': '14701164633',
      'School Phase (Primary/Junior)': 'Primary',
      'Special School (Yes/No)': 'No',
      'Subjects (Subjects taught by the teacher)': 'Integrated Science',
      'Type of special School (e.g. Visually Impaired)': 'N/A'
    }
  ];
  if (fmt === 'csv') {
    return {
      filename: 'invited_teachers_template.csv',
      contentType: 'text/csv; charset=utf-8',
      buffer: buildCsvBuffer(INVITATION_IMPORT_TEMPLATE.headers, sampleRows)
    };
  }
  return {
    filename: 'invited_teachers_template.xlsx',
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: buildXlsxBuffer(
      INVITATION_IMPORT_TEMPLATE.headers,
      sampleRows,
      'InvitedTeachers'
    )
  };
}

function resolveRowCounty(rawValue, { countyByCode, countyByName }) {
  if (!rawValue) return null;
  const trimmed = String(rawValue).trim();
  const upper = trimmed.toUpperCase();
  const lower = trimmed.toLowerCase();
  const withoutSuffix = lower.replace(/\s+county$/i, '').trim();
  return (
    countyByCode.get(upper) ||
    countyByName.get(lower) ||
    countyByName.get(withoutSuffix) ||
    null
  );
}

function parseYesNoValue(rawValue, fieldName) {
  if (rawValue === undefined || rawValue === null) return 0;
  const cleaned = String(rawValue).trim().toLowerCase();
  if (!cleaned || cleaned === 'no' || cleaned === 'n' || cleaned === 'false' || cleaned === '0' || cleaned === 'n/a') {
    return 0;
  }
  if (cleaned === 'yes' || cleaned === 'y' || cleaned === 'true' || cleaned === '1') {
    return 1;
  }
  throw new Error(`${fieldName} must be Yes or No.`);
}

const SCHOOL_PHASE_MAP = new Map([
  ['primary', { catCode: 'primary', label: 'Primary' }],
  ['primary school', { catCode: 'primary', label: 'Primary' }],
  ['pri', { catCode: 'primary', label: 'Primary' }],
  ['junior', { catCode: 'junior_secondary', label: 'Junior' }],
  ['junior school', { catCode: 'junior_secondary', label: 'Junior' }],
  ['junior secondary', { catCode: 'junior_secondary', label: 'Junior' }],
  ['junior secondary school', { catCode: 'junior_secondary', label: 'Junior' }],
  ['junior_secondary', { catCode: 'junior_secondary', label: 'Junior' }],
  ['jss', { catCode: 'junior_secondary', label: 'Junior' }],
  ['senior', { catCode: 'senior_secondary', label: 'Senior' }],
  ['senior secondary', { catCode: 'senior_secondary', label: 'Senior' }],
  ['senior secondary school', { catCode: 'senior_secondary', label: 'Senior' }],
  ['senior_secondary', { catCode: 'senior_secondary', label: 'Senior' }],
  ['sss', { catCode: 'senior_secondary', label: 'Senior' }],
  ['special', { catCode: 'special_needs', label: 'Special Needs' }],
  ['special school', { catCode: 'special_needs', label: 'Special Needs' }],
  ['special needs', { catCode: 'special_needs', label: 'Special Needs' }],
  ['special_needs', { catCode: 'special_needs', label: 'Special Needs' }]
]);

function resolveSchoolPhaseAndCategory({ phaseRaw, isSpecialSchool, categoryByCode, categoryByName }) {
  const cleaned = String(phaseRaw || '').trim();
  const lower = cleaned.toLowerCase();
  if (cleaned) {
    const mapped = SCHOOL_PHASE_MAP.get(lower);
    if (mapped) {
      const category = categoryByCode.get(mapped.catCode) || null;
      return { category, schoolPhase: mapped.label };
    }
    const slug = lower.replace(/\s+/g, '_');
    const directCat = categoryByCode.get(slug) || categoryByName.get(lower) || null;
    if (directCat) {
      return { category: directCat, schoolPhase: cleaned.slice(0, 64) };
    }
    throw new Error(`Unknown School Phase "${cleaned}". Use Primary, Junior, Senior, or Special Needs.`);
  }
  if (isSpecialSchool === 1) {
    return {
      category: categoryByCode.get('special_needs') || null,
      schoolPhase: 'Special Needs'
    };
  }
  return { category: null, schoolPhase: null };
}

function normalizeSpecialSchoolType(rawValue) {
  const cleaned = normalizeOptionalText(rawValue, { maxLength: 160, fieldName: 'Type of special School' });
  if (!cleaned) return null;
  if (/^(n\/a|na|none|-)$/i.test(cleaned)) return null;
  return cleaned;
}

/**
 * Bulk-imports invited teachers for an event from an Excel (.xlsx) or .csv file.
 * Supports the standard school-phase roster layout (`S/No`, `Name`, `Tsc No`, `Telephone No.`,
 * `Email Address`, `School Name`, `County`, `School Sub County`, `School Code`,
 * `School Phase (Primary/Junior)`, `Special School (Yes/No)`, `Subjects`, `Type of special School`)
 * as well as legacy column headers. Matches existing teachers or creates new schools/teachers
 * cleanly inside the event county.
 */
async function importEventInvitations({ eventId, file, mode = 'commit', user, ipAddress }) {
  const normalizedMode = String(mode || 'commit').trim().toLowerCase();
  if (!new Set(['commit', 'dry_run']).has(normalizedMode)) {
    throw new AppError(422, 'INVALID_IMPORT_MODE', 'mode must be commit or dry_run.');
  }

  const parsed = parseSpreadsheetUpload(file);

  return withTransaction(async (conn) => {
    const [eventRows] = await conn.execute(
      'SELECT id, event_type, parent_initial_event_id, county_id, school_category_id, status FROM training_events WHERE id = ? LIMIT 1 FOR UPDATE',
      [eventId]
    );
    const event = eventRows[0];
    if (!event) {
      throw new AppError(404, 'EVENT_NOT_FOUND', 'Training event not found.');
    }
    assertEventScope(user, event);
    assertCountyScopeForWrite(user, event.county_id);

    if (event.status === 'closed' || event.status === 'cancelled') {
      throw new AppError(409, 'EVENT_NOT_OPEN', `Cannot import invited teachers for a ${event.status} event.`);
    }

    const [countyRows] = await conn.execute('SELECT id, code, name, is_active FROM counties');
    const countyByCode = new Map();
    const countyByName = new Map();
    const countyById = new Map();
    for (const c of countyRows) {
      countyById.set(Number(c.id), c);
      countyByCode.set(c.code.toUpperCase(), c);
      countyByName.set(c.name.trim().toLowerCase(), c);
    }
    const eventCounty = countyById.get(Number(event.county_id));

    const [catRows] = await conn.execute('SELECT id, code, name, is_active FROM school_categories WHERE is_active = 1');
    const categoryByCode = new Map();
    const categoryByName = new Map();
    for (const sc of catRows) {
      categoryByCode.set(sc.code.toLowerCase(), sc);
      categoryByName.set(sc.name.trim().toLowerCase(), sc);
    }

    const [schoolRows] = await conn.execute(
      `SELECT id, county_id, school_category_id, institution_code, name, normalized_name,
              sub_county, school_phase, is_special_school, special_school_type, is_active
       FROM schools`
    );
    const schoolByCode = new Map();
    const schoolByCountyNormName = new Map();
    for (const s of schoolRows) {
      if (s.institution_code) {
        schoolByCode.set(s.institution_code.toUpperCase(), s);
      }
      schoolByCountyNormName.set(`${s.county_id}:${s.normalized_name}`, s);
    }

    const [teacherRows] = await conn.execute(
      `SELECT t.id, t.tsc_number, t.full_name, t.normalized_name, t.phone, t.email,
              t.school_id, t.school_category_id, t.is_active,
              s.county_id, s.is_active AS school_active
       FROM teachers t
       INNER JOIN schools s ON s.id = t.school_id`
    );
    const teacherByTsc = new Map();
    const teacherByEmail = new Map();
    const teacherByPhoneInCounty = new Map();
    const teacherBySchoolAndName = new Map();

    for (const t of teacherRows) {
      if (t.tsc_number) teacherByTsc.set(t.tsc_number.toUpperCase(), t);
      if (t.email) teacherByEmail.set(t.email.toLowerCase(), t);
      if (t.phone) teacherByPhoneInCounty.set(`${t.county_id}:${t.phone}`, t);
      teacherBySchoolAndName.set(`${t.school_id}:${t.normalized_name}`, t);
    }

    const [existingInvRows] = await conn.execute(
      'SELECT teacher_id, invitation_status FROM training_invitations WHERE event_id = ?',
      [eventId]
    );
    const existingInvitedIds = new Set(existingInvRows.map((r) => Number(r.teacher_id)));

    let eligibleTeacherIds = null;
    if (event.event_type === 'review' && event.parent_initial_event_id) {
      await recomputeEligibilityForInitialEvent(event.parent_initial_event_id, { conn });
      const [eligRows] = await conn.execute(
        'SELECT teacher_id FROM review_eligibility WHERE initial_event_id = ? AND is_eligible = 1',
        [event.parent_initial_event_id]
      );
      eligibleTeacherIds = new Set(eligRows.map((r) => Number(r.teacher_id)));
    }

    let invited = 0;
    let alreadyInvited = 0;
    let createdTeachers = 0;
    let createdSchools = 0;
    const errors = [];
    const rowResults = [];
    const seenKeysInFile = new Set();

    for (const row of parsed.rows) {
      const { rowNumber, values } = row;
      try {
        const fullNameRaw = pickSpreadsheetField(values, ['full_name', 'teacher_name', 'name']);
        const tscRaw = pickSpreadsheetField(values, ['tsc_no', 'tsc_number', 'tsc']);
        const phoneRaw = pickSpreadsheetField(values, ['telephone_no', 'phone', 'phone_number', 'mobile', 'tel_no']);
        const emailRaw = pickSpreadsheetField(values, ['email_address', 'email']);
        const schoolNameRaw = pickSpreadsheetField(values, ['school_name', 'school']);
        const countyRaw = pickSpreadsheetField(values, ['county', 'county_name', 'county_code', 'school_county']);
        const subCountyRaw = pickSpreadsheetField(values, ['school_sub_county', 'sub_county', 'subcounty']);
        const schoolCodeRaw = pickSpreadsheetField(values, [
          'school_code',
          'school_institution_code',
          'institution_code',
          'nemis_code'
        ]);
        const phaseRaw = pickSpreadsheetField(values, [
          'school_phase_primary_junior',
          'school_phase',
          'phase',
          'school_category_code',
          'school_category',
          'category',
          'category_code'
        ]);
        const specialSchoolRaw = pickSpreadsheetField(values, ['special_school_yes_no', 'special_school', 'is_special_school']);
        const subjectsRaw = pickSpreadsheetField(values, [
          'subjects_subjects_taught_by_the_teacher',
          'subjects',
          'subject_area',
          'subject'
        ]);
        const specialTypeRaw = pickSpreadsheetField(values, [
          'type_of_special_school_e_g_visually_impaired',
          'type_of_special_school',
          'special_school_type'
        ]);
        const gradesRaw = pickSpreadsheetField(values, ['teaching_grades', 'grades']);
        const notesRaw = pickSpreadsheetField(values, ['notes', 'remark', 'remarks']);

        if (countyRaw) {
          const rowCounty = resolveRowCounty(countyRaw, { countyByCode, countyByName });
          if (!rowCounty || Number(rowCounty.id) !== Number(event.county_id)) {
            throw new Error(
              `County "${countyRaw}" does not match this event's county ("${eventCounty?.name || event.county_id}").`
            );
          }
        }

        const fullName = normalizeOptionalText(fullNameRaw, { maxLength: 150, fieldName: 'Name' });
        const normalizedName = normalizeName(fullName);
        const tscNumber = normalizeOptionalCode(tscRaw, { maxLength: 64, fieldName: 'Tsc No' });
        const schoolName = normalizeOptionalText(schoolNameRaw, { maxLength: 180, fieldName: 'School Name' });
        const normSchoolName = normalizeName(schoolName);
        const schoolCode = normalizeOptionalCode(schoolCodeRaw, { maxLength: 64, fieldName: 'School Code' });
        const subCounty = normalizeOptionalText(subCountyRaw, { maxLength: 120, fieldName: 'School Sub County' });
        const phone = normalizeOptionalPhone(phoneRaw, 'Telephone No.');
        const email = normalizeOptionalEmail(emailRaw, 'Email Address');
        const isSpecialSchool = parseYesNoValue(specialSchoolRaw, 'Special School (Yes/No)');
        const specialSchoolType = normalizeSpecialSchoolType(specialTypeRaw);
        const { category: phaseCategory, schoolPhase } = resolveSchoolPhaseAndCategory({
          phaseRaw,
          isSpecialSchool,
          categoryByCode,
          categoryByName
        });
        const teachingGrades = normalizeOptionalText(gradesRaw, { maxLength: 120, fieldName: 'teaching_grades' });
        const subjectArea = normalizeOptionalText(subjectsRaw, { maxLength: 120, fieldName: 'Subjects' });
        const rowNotes = normalizeOptionalText(notesRaw, { maxLength: 255, fieldName: 'notes' });

        // Resolve existing school in event county by School Code or (county + School Name)
        let matchedSchool = null;
        if (schoolCode) {
          matchedSchool = schoolByCode.get(schoolCode) || null;
          if (matchedSchool && Number(matchedSchool.county_id) !== Number(event.county_id)) {
            throw new Error(`School "${matchedSchool.name}" belongs to a different county than this event.`);
          }
        }
        if (!matchedSchool && normSchoolName) {
          matchedSchool = schoolByCountyNormName.get(`${event.county_id}:${normSchoolName}`) || null;
        }

        // Match existing teacher
        let teacher = null;
        if (tscNumber && teacherByTsc.has(tscNumber)) {
          teacher = teacherByTsc.get(tscNumber);
        } else if (email && teacherByEmail.has(email)) {
          teacher = teacherByEmail.get(email);
        } else if (matchedSchool && normalizedName && teacherBySchoolAndName.has(`${matchedSchool.id}:${normalizedName}`)) {
          teacher = teacherBySchoolAndName.get(`${matchedSchool.id}:${normalizedName}`);
        } else if (phone && teacherByPhoneInCounty.has(`${event.county_id}:${phone}`)) {
          teacher = teacherByPhoneInCounty.get(`${event.county_id}:${phone}`);
        }

        if (teacher) {
          if (!teacher.is_active || !teacher.school_active) {
            throw new Error(`Matched teacher "${teacher.full_name}" or their school is inactive.`);
          }
          if (Number(teacher.county_id) !== Number(event.county_id)) {
            throw new Error(`Matched teacher "${teacher.full_name}" belongs to another county outside this event.`);
          }
          if (event.school_category_id && Number(teacher.school_category_id) !== Number(event.school_category_id)) {
            throw new Error(`Matched teacher "${teacher.full_name}" does not match the event target category.`);
          }
        } else {
          if (!fullName || fullName.length < 2 || !normalizedName) {
            throw new Error('Teacher Name (min 2 chars) or existing Tsc No / Email is required.');
          }

          if (!matchedSchool) {
            if (!schoolName || schoolName.length < 2 || !normSchoolName || !phaseCategory) {
              throw new Error(
                `Could not find an active school in this event's county matching "${schoolNameRaw || schoolCodeRaw || '(blank)'}". Include both School Name and School Phase (Primary/Junior) to register a new school.`
              );
            }
            if (event.school_category_id && Number(phaseCategory.id) !== Number(event.school_category_id)) {
              throw new Error(`School "${schoolName}" phase (${phaseCategory.name}) does not match this event's category.`);
            }

            if (normalizedMode === 'commit') {
              const [sRes] = await conn.execute(
                `INSERT INTO schools
                 (county_id, school_category_id, institution_code, name, normalized_name,
                  sub_county, school_phase, is_special_school, special_school_type, is_active, created_by)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
                [
                  event.county_id,
                  phaseCategory.id,
                  schoolCode,
                  schoolName,
                  normSchoolName,
                  subCounty,
                  schoolPhase,
                  isSpecialSchool,
                  specialSchoolType,
                  user.id
                ]
              );
              matchedSchool = {
                id: sRes.insertId,
                county_id: event.county_id,
                school_category_id: phaseCategory.id,
                institution_code: schoolCode,
                name: schoolName,
                normalized_name: normSchoolName,
                sub_county: subCounty,
                school_phase: schoolPhase,
                is_special_school: isSpecialSchool,
                special_school_type: specialSchoolType,
                is_active: 1
              };
            } else {
              matchedSchool = {
                id: `sim:${schoolByCountyNormName.size + 1}`,
                county_id: event.county_id,
                school_category_id: phaseCategory.id,
                institution_code: schoolCode,
                name: schoolName,
                normalized_name: normSchoolName,
                is_active: 1
              };
            }
            if (schoolCode) schoolByCode.set(schoolCode, matchedSchool);
            schoolByCountyNormName.set(`${event.county_id}:${normSchoolName}`, matchedSchool);
            createdSchools += 1;
          } else {
            if (!matchedSchool.is_active) {
              throw new Error(`Matched school "${matchedSchool.name}" is inactive.`);
            }
            if (
              event.school_category_id &&
              Number(matchedSchool.school_category_id) !== Number(event.school_category_id)
            ) {
              throw new Error(`School "${matchedSchool.name}" belongs to a different category than this event.`);
            }
            if (normalizedMode === 'commit' && (subCounty || schoolPhase || isSpecialSchool || specialSchoolType)) {
              await conn.execute(
                `UPDATE schools
                 SET sub_county = COALESCE(sub_county, ?),
                     school_phase = COALESCE(school_phase, ?),
                     is_special_school = CASE WHEN ? = 1 THEN 1 ELSE is_special_school END,
                     special_school_type = COALESCE(special_school_type, ?)
                 WHERE id = ?`,
                [subCounty, schoolPhase, isSpecialSchool, specialSchoolType, matchedSchool.id]
              );
            }
          }

          if (normalizedMode === 'dry_run') {
            const simKey = tscNumber || email || `${matchedSchool.id}:${normalizedName}`;
            if (seenKeysInFile.has(simKey)) {
              alreadyInvited += 1;
              rowResults.push({ rowNumber, action: 'already_invited', teacher_name: fullName, message: 'Duplicate row in spreadsheet.' });
              continue;
            }
            seenKeysInFile.add(simKey);
            if (eligibleTeacherIds) {
              throw new Error(`New teacher "${fullName}" is not eligible for review training without parent event history.`);
            }
            createdTeachers += 1;
            invited += 1;
            rowResults.push({ rowNumber, action: 'would_create_and_invite', teacher_name: fullName, message: `Will register under ${matchedSchool.name} & invite.` });
            continue;
          }

          const [tRes] = await conn.execute(
            `INSERT INTO teachers
             (tsc_number, full_name, normalized_name, phone, email, school_id, school_category_id,
              teaching_grades, subject_area, is_active, created_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
            [
              tscNumber,
              fullName,
              normalizedName,
              phone,
              email,
              matchedSchool.id,
              matchedSchool.school_category_id,
              teachingGrades,
              subjectArea,
              user.id
            ]
          );

          teacher = {
            id: tRes.insertId,
            tsc_number: tscNumber,
            full_name: fullName,
            normalized_name: normalizedName,
            phone,
            email,
            school_id: matchedSchool.id,
            school_category_id: matchedSchool.school_category_id,
            county_id: matchedSchool.county_id,
            is_active: 1,
            school_active: 1
          };
          if (tscNumber) teacherByTsc.set(tscNumber, teacher);
          if (email) teacherByEmail.set(email, teacher);
          if (phone) teacherByPhoneInCounty.set(`${matchedSchool.county_id}:${phone}`, teacher);
          teacherBySchoolAndName.set(`${matchedSchool.id}:${normalizedName}`, teacher);
          createdTeachers += 1;
        }

        const dedupKey = `tid:${teacher.id}`;
        if (seenKeysInFile.has(dedupKey)) {
          alreadyInvited += 1;
          rowResults.push({ rowNumber, action: 'already_invited', teacher_name: teacher.full_name, message: 'Duplicate teacher row in spreadsheet.' });
          continue;
        }
        seenKeysInFile.add(dedupKey);

        if (eligibleTeacherIds && !eligibleTeacherIds.has(Number(teacher.id))) {
          throw new Error(`Teacher "${teacher.full_name}" is not eligible for review training based on parent initial event attendance or exception.`);
        }

        if (existingInvitedIds.has(Number(teacher.id))) {
          alreadyInvited += 1;
          rowResults.push({ rowNumber, action: 'already_invited', teacher_name: teacher.full_name, message: 'Already on invitation list.' });
          continue;
        }

        if (normalizedMode === 'commit') {
          await conn.execute(
            `INSERT INTO training_invitations
             (event_id, teacher_id, school_id_snapshot, school_category_id_snapshot, invitation_status, notes, invited_by)
             VALUES (?, ?, ?, ?, 'invited', ?, ?)`,
            [eventId, teacher.id, teacher.school_id, teacher.school_category_id, rowNotes, user.id]
          );
          existingInvitedIds.add(Number(teacher.id));
          invited += 1;
          rowResults.push({ rowNumber, action: 'invited', teacher_name: teacher.full_name, message: 'Invited.' });
        } else {
          invited += 1;
          rowResults.push({ rowNumber, action: 'would_invite', teacher_name: teacher.full_name, message: 'Ready to invite.' });
        }
      } catch (err) {
        const msg = err?.message || 'Row validation failed.';
        const displayName =
          pickSpreadsheetField(values, ['full_name', 'teacher_name', 'name', 'tsc_no', 'tsc_number']) || `Row ${rowNumber}`;
        errors.push({ rowNumber, message: msg, values });
        rowResults.push({ rowNumber, action: 'error', teacher_name: displayName, message: msg });
      }
    }

    if (normalizedMode === 'commit' && (invited > 0 || createdTeachers > 0 || createdSchools > 0)) {
      await recordAudit({
        actorUserId: user.id,
        action: 'training_invitations.imported',
        entityType: 'training_event',
        entityId: eventId,
        summary: {
          filename: file.originalName || file.originalname || null,
          total_rows: parsed.rows.length,
          invited,
          already_invited: alreadyInvited,
          created_teachers: createdTeachers,
          created_schools: createdSchools,
          error_count: errors.length
        },
        ipAddress,
        conn
      });
    }

    return {
      mode: normalizedMode,
      event_id: Number(eventId),
      total_rows: parsed.rows.length,
      invited,
      already_invited: alreadyInvited,
      created_teachers: createdTeachers,
      created_schools: createdSchools,
      error_count: errors.length,
      errors: errors.slice(0, 50),
      rows: rowResults.slice(0, 100)
    };
  });
}

module.exports = {
  DEFAULT_EVENT_ROOMS,
  computeDateRangeDays,
  listTrainingEvents,
  getTrainingEventById,
  listEligibleTeachersForInvitation,
  createTrainingEvent,
  updateTrainingEvent,
  addInvitations,
  updateInvitation,
  getInvitationImportTemplate,
  importEventInvitations
};
