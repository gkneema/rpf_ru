const { query, withTransaction } = require('../../config/db');
const { AppError } = require('../../utils/apiResponse');
const { parsePagination } = require('../../utils/dates');
const { parsePositiveInt, parseIsoDateOnly } = require('../../middleware/validate');
const { normalizeOptionalText } = require('../../utils/normalize');
const { recordAudit } = require('../audit/audit.service');
const { recomputeEligibilityForInitialEvent } = require('../eligibility/eligibility.service');

const VALID_EVENT_TYPES = new Set(['initial', 'review']);
const VALID_EVENT_STATUSES = new Set(['planned', 'active', 'closed', 'cancelled']);
const VALID_INVITATION_STATUSES = new Set(['invited', 'confirmed', 'replaced', 'cancelled']);
const MAX_EVENT_DURATION_DAYS = 30;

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
            (SELECT COUNT(*) FROM training_invitations ti WHERE ti.event_id = te.id AND ti.invitation_status <> 'cancelled') AS invitation_count,
            (SELECT COUNT(*) FROM training_invitations ti WHERE ti.event_id = te.id AND ti.invitation_status = 'confirmed') AS confirmed_count
     FROM training_events te
     INNER JOIN counties c ON c.id = te.county_id
     LEFT JOIN school_categories sc ON sc.id = te.school_category_id
     LEFT JOIN training_events pe ON pe.id = te.parent_initial_event_id
     LEFT JOIN users u ON u.id = te.created_by
     WHERE ${whereSql}
     ORDER BY te.start_date DESC, te.id DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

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

  const [days, invitations] = await Promise.all([
    query(
      `SELECT id, event_id, day_number, DATE_FORMAT(session_date, '%Y-%m-%d') AS session_date
       FROM training_days
       WHERE event_id = ?
       ORDER BY day_number ASC`,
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

  return { ...event, days, invitations };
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

  return withTransaction(async (conn) => {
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

    if (parentInitialEventId !== null) {
      const [parentRows] = await conn.execute(
        'SELECT id, event_type, county_id FROM training_events WHERE id = ? LIMIT 1',
        [parentInitialEventId]
      );
      const parent = parentRows[0];
      if (!parent || parent.event_type !== 'initial' || Number(parent.county_id) !== countyId) {
        throw new AppError(
          422,
          'INVALID_PARENT_EVENT',
          'parent_initial_event_id must reference an initial training event in the same county.'
        );
      }
    }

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
        start_date: startDate,
        end_date: endDate,
        duration_days: durationDays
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
      days: insertedDays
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

    await conn.execute(
      `UPDATE training_events
       SET title = ?, venue = ?, start_date = ?, end_date = ?,
           duration_days = ?, qualifying_days_required = ?, status = ?, notes = ?
       WHERE id = ?`,
      [nextTitle, nextVenue, nextStart, nextEnd, nextDuration, nextQualifying, nextStatus, nextNotes, eventId]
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
        before: { status: current.status, start_date: current.start_date, end_date: current.end_date, venue: current.venue },
        after: { status: nextStatus, start_date: nextStart, end_date: nextEnd, venue: nextVenue }
      },
      ipAddress,
      conn
    });

    return {
      id: Number(eventId),
      event_type: current.event_type,
      county_id: current.county_id,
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

module.exports = {
  computeDateRangeDays,
  listTrainingEvents,
  getTrainingEventById,
  listEligibleTeachersForInvitation,
  createTrainingEvent,
  updateTrainingEvent,
  addInvitations,
  updateInvitation
};
