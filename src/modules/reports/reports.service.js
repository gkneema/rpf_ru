const { query, withTransaction } = require('../../config/db');
const { AppError } = require('../../utils/apiResponse');
const { parsePagination, toMysqlUtcDatetime } = require('../../utils/dates');
const { parsePositiveInt } = require('../../middleware/validate');
const { normalizeOptionalText } = require('../../utils/normalize');
const settingsService = require('../settings/settings.service');
const { recordAudit } = require('../audit/audit.service');
const { createNotification, notifyUsersWithPermission } = require('../notifications/notifications.service');

const VALID_REPORT_TYPES = new Set(['initial_training', 'review_training', 'school_visit', 'cascading']);
const VALID_REPORT_STATUSES = new Set([
  'Draft',
  'Submitted - Pending Approval',
  'Correction Required',
  'Resubmitted',
  'Approved'
]);
const EDITABLE_STATUSES = new Set(['Draft', 'Correction Required']);
const REVIEWABLE_STATUSES = new Set(['Submitted - Pending Approval', 'Resubmitted']);

const REPORT_TYPE_LABELS = {
  initial_training: 'Initial Training Report',
  review_training: 'Review Training Report',
  school_visit: 'School Visits Report',
  cascading: 'Curriculum Cascading Report'
};

function entityTypeForReportType(reportType) {
  if (reportType === 'initial_training' || reportType === 'review_training') return 'training_event';
  if (reportType === 'school_visit') return 'school_visit';
  if (reportType === 'cascading') return 'cascading_session';
  throw new AppError(422, 'INVALID_REPORT_TYPE', 'Invalid report_type.');
}

function assertCountyAllowed(allowedCountyIds, countyId) {
  if (Array.isArray(allowedCountyIds) && !allowedCountyIds.includes(Number(countyId))) {
    throw new AppError(403, 'SCOPE_FORBIDDEN', 'Access denied for the requested county.');
  }
}

async function validateAndLinkItemsTx({ conn, reportId, reportType, countyId, itemIds }) {
  const entityType = entityTypeForReportType(reportType);
  const uniqueIds = [...new Set((itemIds || []).map((id) => parsePositiveInt(id, 'item_id')))];

  await conn.execute('DELETE FROM report_items WHERE report_id = ?', [reportId]);
  if (uniqueIds.length === 0) return [];

  const ph = uniqueIds.map(() => '?').join(',');

  // Check if any item is already linked to a different report
  const [conflicts] = await conn.execute(
    `SELECT entity_id, report_id FROM report_items
     WHERE entity_type = ? AND entity_id IN (${ph}) AND report_id <> ?`,
    [entityType, ...uniqueIds, reportId]
  );
  if (conflicts.length > 0) {
    throw new AppError(
      409,
      'ITEM_ALREADY_LINKED',
      `Operational record #${conflicts[0].entity_id} is already linked to report #${conflicts[0].report_id}.`
    );
  }

  // Validate each item exists, matches report_type, county, and active status
  let validRows = [];
  if (entityType === 'training_event') {
    const expectedEventType = reportType === 'initial_training' ? 'initial' : 'review';
    const [rows] = await conn.execute(
      `SELECT id FROM training_events
       WHERE id IN (${ph}) AND event_type = ? AND county_id = ? AND status <> 'cancelled'`,
      [...uniqueIds, expectedEventType, countyId]
    );
    validRows = rows;
  } else if (entityType === 'school_visit') {
    const [rows] = await conn.execute(
      `SELECT id FROM school_visits
       WHERE id IN (${ph}) AND county_id = ? AND status = 'active'`,
      [...uniqueIds, countyId]
    );
    validRows = rows;
  } else if (entityType === 'cascading_session') {
    const [rows] = await conn.execute(
      `SELECT id FROM cascading_sessions
       WHERE id IN (${ph}) AND county_id = ? AND status = 'active'`,
      [...uniqueIds, countyId]
    );
    validRows = rows;
  }

  if (validRows.length !== uniqueIds.length) {
    throw new AppError(
      422,
      'INVALID_REPORT_ITEMS',
      'One or more selected operational records do not exist, are cancelled, or do not match this report type and county.'
    );
  }

  for (const eid of uniqueIds) {
    await conn.execute(
      'INSERT INTO report_items (report_id, entity_type, entity_id) VALUES (?, ?, ?)',
      [reportId, entityType, eid]
    );
  }

  return uniqueIds;
}

async function fetchLinkedItemsWithMetrics({ reportId, reportType, conn = null }) {
  const exec = conn ? async (sql, p) => (await conn.execute(sql, p))[0] : query;
  const entityType = entityTypeForReportType(reportType);

  if (entityType === 'training_event') {
    const items = await exec(
      `SELECT ri.entity_id AS id, te.title AS label, te.venue,
              DATE_FORMAT(te.start_date, '%Y-%m-%d') AS item_date,
              te.status, te.duration_days,
              (SELECT COUNT(*) FROM training_participants tp WHERE tp.event_id = te.id) AS participant_count,
              (SELECT COUNT(DISTINCT ta.participant_id) FROM training_attendance ta WHERE ta.event_id = te.id AND ta.status = 'Present') AS present_participants
       FROM report_items ri
       INNER JOIN training_events te ON te.id = ri.entity_id
       WHERE ri.report_id = ? AND ri.entity_type = 'training_event'
       ORDER BY te.start_date ASC, te.id ASC`,
      [reportId]
    );
    return {
      entity_type: entityType,
      items,
      metrics: {
        events_count: items.length,
        total_participants: items.reduce((sum, r) => sum + Number(r.participant_count || 0), 0),
        total_present_participants: items.reduce((sum, r) => sum + Number(r.present_participants || 0), 0)
      }
    };
  }

  if (entityType === 'school_visit') {
    const items = await exec(
      `SELECT ri.entity_id AS id, CONCAT(s.name, ' (Visit #', sv.visit_sequence, ')') AS label,
              sv.purpose, DATE_FORMAT(sv.visit_date, '%Y-%m-%d') AS item_date,
              sv.implementation_status AS status, sv.is_exception,
              (SELECT COUNT(*) FROM visit_follow_up_actions fa WHERE fa.visit_id = sv.id) AS follow_ups_count
       FROM report_items ri
       INNER JOIN school_visits sv ON sv.id = ri.entity_id
       INNER JOIN schools s ON s.id = sv.school_id
       WHERE ri.report_id = ? AND ri.entity_type = 'school_visit'
       ORDER BY sv.visit_date ASC, sv.id ASC`,
      [reportId]
    );
    return {
      entity_type: entityType,
      items,
      metrics: {
        visits_count: items.length,
        exception_visits_count: items.filter((r) => r.is_exception).length,
        total_follow_ups: items.reduce((sum, r) => sum + Number(r.follow_ups_count || 0), 0)
      }
    };
  }

  const items = await exec(
    `SELECT ri.entity_id AS id, CONCAT(ct.full_name, ' — ', s.name) AS label,
            cs.topics_covered, DATE_FORMAT(cs.session_date, '%Y-%m-%d') AS item_date,
            cs.status, cs.reported_participant_count, cs.duplicate_flag_reason,
            (SELECT COUNT(*) FROM cascading_participants cp WHERE cp.session_id = cs.id) AS named_recipients_count
     FROM report_items ri
     INNER JOIN cascading_sessions cs ON cs.id = ri.entity_id
     INNER JOIN teachers ct ON ct.id = cs.conducting_teacher_id
     INNER JOIN schools s ON s.id = cs.school_id_snapshot
     WHERE ri.report_id = ? AND ri.entity_type = 'cascading_session'
     ORDER BY cs.session_date ASC, cs.id ASC`,
    [reportId]
  );
  return {
    entity_type: entityType,
    items,
    metrics: {
      sessions_count: items.length,
      total_named_recipients: items.reduce((sum, r) => sum + Number(r.named_recipients_count || 0), 0),
      total_reported_participants: items.reduce((sum, r) => sum + Number(r.reported_participant_count || 0), 0)
    }
  };
}

async function listAvailableItemsForReport(report) {
  const entityType = entityTypeForReportType(report.report_type);
  if (entityType === 'training_event') {
    const expectedEventType = report.report_type === 'initial_training' ? 'initial' : 'review';
    return query(
      `SELECT te.id, te.title AS label, DATE_FORMAT(te.start_date, '%Y-%m-%d') AS item_date, te.venue AS extra
       FROM training_events te
       WHERE te.county_id = ? AND te.event_type = ? AND te.status <> 'cancelled'
         AND NOT EXISTS (
           SELECT 1 FROM report_items ri
           WHERE ri.entity_type = 'training_event' AND ri.entity_id = te.id AND ri.report_id <> ?
         )
       ORDER BY te.start_date DESC, te.id DESC
       LIMIT 100`,
      [report.county_id, expectedEventType, report.id]
    );
  }
  if (entityType === 'school_visit') {
    return query(
      `SELECT sv.id, CONCAT(s.name, ' — Visit #', sv.visit_sequence) AS label,
              DATE_FORMAT(sv.visit_date, '%Y-%m-%d') AS item_date, sv.purpose AS extra
       FROM school_visits sv
       INNER JOIN schools s ON s.id = sv.school_id
       WHERE sv.county_id = ? AND sv.status = 'active'
         AND NOT EXISTS (
           SELECT 1 FROM report_items ri
           WHERE ri.entity_type = 'school_visit' AND ri.entity_id = sv.id AND ri.report_id <> ?
         )
       ORDER BY sv.visit_date DESC, sv.id DESC
       LIMIT 100`,
      [report.county_id, report.id]
    );
  }
  return query(
    `SELECT cs.id, CONCAT(ct.full_name, ' (', s.name, ')') AS label,
            DATE_FORMAT(cs.session_date, '%Y-%m-%d') AS item_date, cs.topics_covered AS extra
     FROM cascading_sessions cs
     INNER JOIN teachers ct ON ct.id = cs.conducting_teacher_id
     INNER JOIN schools s ON s.id = cs.school_id_snapshot
     WHERE cs.county_id = ? AND cs.status = 'active'
       AND NOT EXISTS (
         SELECT 1 FROM report_items ri
         WHERE ri.entity_type = 'cascading_session' AND ri.entity_id = cs.id AND ri.report_id <> ?
       )
     ORDER BY cs.session_date DESC, cs.id DESC
     LIMIT 100`,
    [report.county_id, report.id]
  );
}

async function listReports({ queryParams = {}, allowedCountyIds = null } = {}) {
  const { page, limit, offset } = parsePagination(queryParams);
  const where = ['1=1'];
  const params = [];

  if (queryParams.county_id !== undefined && queryParams.county_id !== '') {
    const reqCountyId = parsePositiveInt(queryParams.county_id, 'county_id');
    assertCountyAllowed(allowedCountyIds, reqCountyId);
    where.push('r.county_id = ?');
    params.push(reqCountyId);
  } else if (Array.isArray(allowedCountyIds)) {
    if (allowedCountyIds.length === 0) {
      return {
        items: [],
        summary: { draft: 0, pending: 0, correction: 0, approved: 0 },
        meta: { page, limit, total: 0 }
      };
    }
    const ph = allowedCountyIds.map(() => '?').join(',');
    where.push(`r.county_id IN (${ph})`);
    params.push(...allowedCountyIds);
  }

  if (queryParams.report_type && VALID_REPORT_TYPES.has(queryParams.report_type)) {
    where.push('r.report_type = ?');
    params.push(queryParams.report_type);
  }
  if (queryParams.status && VALID_REPORT_STATUSES.has(queryParams.status)) {
    where.push('r.status = ?');
    params.push(queryParams.status);
  }
  if (queryParams.search && String(queryParams.search).trim()) {
    const term = `%${String(queryParams.search).trim()}%`;
    where.push('(r.title LIKE ? OR u.full_name LIKE ?)');
    params.push(term, term);
  }

  const whereSql = where.join(' AND ');
  const [countRows, summaryRows, items] = await Promise.all([
    query(
      `SELECT COUNT(*) AS total
       FROM reports r
       INNER JOIN users u ON u.id = r.owner_user_id
       WHERE ${whereSql}`,
      params
    ),
    query(
      `SELECT SUM(r.status = 'Draft') AS draft_cnt,
              SUM(r.status IN ('Submitted - Pending Approval', 'Resubmitted')) AS pending_cnt,
              SUM(r.status = 'Correction Required') AS correction_cnt,
              SUM(r.status = 'Approved') AS approved_cnt
       FROM reports r
       INNER JOIN users u ON u.id = r.owner_user_id
       WHERE ${whereSql}`,
      params
    ),
    query(
      `SELECT r.id, r.report_type, r.county_id, c.code AS county_code, c.name AS county_name,
              r.title, r.owner_user_id, u.full_name AS owner_name,
              r.status, r.current_version, r.is_locked,
              r.approved_at, r.approved_by, au.full_name AS approved_by_name,
              r.created_at, r.updated_at,
              (SELECT COUNT(*) FROM report_items ri WHERE ri.report_id = r.id) AS linked_item_count
       FROM reports r
       INNER JOIN counties c ON c.id = r.county_id
       INNER JOIN users u ON u.id = r.owner_user_id
       LEFT JOIN users au ON au.id = r.approved_by
       WHERE ${whereSql}
       ORDER BY r.updated_at DESC, r.id DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    )
  ]);

  return {
    items,
    summary: {
      draft: Number(summaryRows[0]?.draft_cnt || 0),
      pending: Number(summaryRows[0]?.pending_cnt || 0),
      correction: Number(summaryRows[0]?.correction_cnt || 0),
      approved: Number(summaryRows[0]?.approved_cnt || 0)
    },
    meta: { page, limit, total: Number(countRows[0]?.total || 0) }
  };
}

async function getReportById(reportId, { allowedCountyIds = null } = {}) {
  const rows = await query(
    `SELECT r.id, r.report_type, r.county_id, c.code AS county_code, c.name AS county_name,
            r.title, r.narrative_summary, r.owner_user_id, u.full_name AS owner_name,
            r.status, r.current_version, r.is_locked,
            r.approved_at, r.approved_by, au.full_name AS approved_by_name,
            r.created_at, r.updated_at
     FROM reports r
     INNER JOIN counties c ON c.id = r.county_id
     INNER JOIN users u ON u.id = r.owner_user_id
     LEFT JOIN users au ON au.id = r.approved_by
     WHERE r.id = ?
     LIMIT 1`,
    [reportId]
  );
  const report = rows[0];
  if (!report) {
    throw new AppError(404, 'REPORT_NOT_FOUND', 'Report not found.');
  }
  assertCountyAllowed(allowedCountyIds, report.county_id);

  const [linked, versions, reviews, availableItems] = await Promise.all([
    fetchLinkedItemsWithMetrics({ reportId: report.id, reportType: report.report_type }),
    query(
      `SELECT rv.id, rv.version_number, rv.payload_json, rv.submitted_by, u.full_name AS submitted_by_name, rv.submitted_at
       FROM report_versions rv
       INNER JOIN users u ON u.id = rv.submitted_by
       WHERE rv.report_id = ?
       ORDER BY rv.version_number DESC`,
      [reportId]
    ),
    query(
      `SELECT rr.id, rr.version_number, rr.reviewer_id, u.full_name AS reviewer_name,
              rr.action, rr.comments, rr.reviewed_at
       FROM report_reviews rr
       INNER JOIN users u ON u.id = rr.reviewer_id
       WHERE rr.report_id = ?
       ORDER BY rr.reviewed_at DESC, rr.id DESC`,
      [reportId]
    ),
    EDITABLE_STATUSES.has(report.status) && !report.is_locked
      ? listAvailableItemsForReport(report)
      : Promise.resolve([])
  ]);

  return {
    ...report,
    linked_items: linked.items,
    live_metrics: linked.metrics,
    available_items: availableItems,
    versions: versions.map((v) => ({
      ...v,
      payload: typeof v.payload_json === 'string' ? JSON.parse(v.payload_json) : v.payload_json
    })),
    reviews
  };
}

async function createReportDraft({ data, user, allowedCountyIds = null, ipAddress }) {
  const reportType = String(data.report_type || '').trim().toLowerCase();
  if (!VALID_REPORT_TYPES.has(reportType)) {
    throw new AppError(422, 'INVALID_REPORT_TYPE', 'report_type must be initial_training, review_training, school_visit, or cascading.');
  }
  const countyId = parsePositiveInt(data.county_id, 'county_id');
  assertCountyAllowed(allowedCountyIds, countyId);

  const title = normalizeOptionalText(data.title, { maxLength: 200, fieldName: 'title' });
  if (!title || title.length < 3) {
    throw new AppError(422, 'INVALID_TITLE', 'Report title must be at least 3 characters.');
  }
  const narrative = normalizeOptionalText(data.narrative_summary, { maxLength: 10000, fieldName: 'narrative_summary' });
  const itemIds = Array.isArray(data.item_ids) ? data.item_ids : [];

  return withTransaction(async (conn) => {
    const [countyRows] = await conn.execute('SELECT id, is_active FROM counties WHERE id = ? LIMIT 1', [countyId]);
    if (!countyRows[0] || !countyRows[0].is_active) {
      throw new AppError(422, 'INVALID_COUNTY', 'Specified county must exist and be active.');
    }

    const [res] = await conn.execute(
      `INSERT INTO reports (report_type, county_id, title, narrative_summary, owner_user_id, status, current_version, is_locked)
       VALUES (?, ?, ?, ?, ?, 'Draft', 0, 0)`,
      [reportType, countyId, title, narrative, user.id]
    );
    const reportId = res.insertId;

    const linkedIds = await validateAndLinkItemsTx({ conn, reportId, reportType, countyId, itemIds });

    await recordAudit({
      actorUserId: user.id,
      action: 'report.created',
      entityType: 'report',
      entityId: reportId,
      summary: { report_type: reportType, county_id: countyId, title, linked_count: linkedIds.length },
      ipAddress,
      conn
    });

    return {
      id: reportId,
      report_type: reportType,
      county_id: countyId,
      title,
      narrative_summary: narrative,
      owner_user_id: user.id,
      status: 'Draft',
      current_version: 0,
      is_locked: 0,
      linked_item_ids: linkedIds
    };
  });
}

async function updateReportDraft({ reportId, data, user, allowedCountyIds = null, ipAddress }) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      'SELECT id, report_type, county_id, title, narrative_summary, status, is_locked FROM reports WHERE id = ? LIMIT 1 FOR UPDATE',
      [reportId]
    );
    const current = rows[0];
    if (!current) {
      throw new AppError(404, 'REPORT_NOT_FOUND', 'Report not found.');
    }
    assertCountyAllowed(allowedCountyIds, current.county_id);

    if (current.is_locked || !EDITABLE_STATUSES.has(current.status)) {
      throw new AppError(
        409,
        'REPORT_LOCKED',
        `Report cannot be edited while in "${current.status}" status.`
      );
    }

    const nextTitle =
      data.title !== undefined ? normalizeOptionalText(data.title, { maxLength: 200, fieldName: 'title' }) : current.title;
    if (!nextTitle || nextTitle.length < 3) {
      throw new AppError(422, 'INVALID_TITLE', 'Report title must be at least 3 characters.');
    }
    const nextNarrative =
      data.narrative_summary !== undefined
        ? normalizeOptionalText(data.narrative_summary, { maxLength: 10000, fieldName: 'narrative_summary' })
        : current.narrative_summary;

    await conn.execute('UPDATE reports SET title = ?, narrative_summary = ? WHERE id = ?', [
      nextTitle,
      nextNarrative,
      reportId
    ]);

    let linkedIds = null;
    if (Array.isArray(data.item_ids)) {
      linkedIds = await validateAndLinkItemsTx({
        conn,
        reportId,
        reportType: current.report_type,
        countyId: current.county_id,
        itemIds: data.item_ids
      });
    }

    await recordAudit({
      actorUserId: user.id,
      action: 'report.updated',
      entityType: 'report',
      entityId: reportId,
      summary: { title: nextTitle, linked_count: linkedIds !== null ? linkedIds.length : undefined },
      ipAddress,
      conn
    });

    return {
      id: Number(reportId),
      title: nextTitle,
      narrative_summary: nextNarrative,
      status: current.status,
      linked_item_ids: linkedIds
    };
  });
}

async function submitReport({ reportId, user, allowedCountyIds = null, ipAddress }) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      'SELECT id, report_type, county_id, title, narrative_summary, status, current_version, is_locked FROM reports WHERE id = ? LIMIT 1 FOR UPDATE',
      [reportId]
    );
    const current = rows[0];
    if (!current) {
      throw new AppError(404, 'REPORT_NOT_FOUND', 'Report not found.');
    }
    assertCountyAllowed(allowedCountyIds, current.county_id);

    if (current.is_locked || !EDITABLE_STATUSES.has(current.status)) {
      throw new AppError(409, 'INVALID_STATUS_TRANSITION', `Cannot submit a report in "${current.status}" status.`);
    }
    if (!current.narrative_summary || current.narrative_summary.trim().length < 10) {
      throw new AppError(422, 'NARRATIVE_REQUIRED', 'A narrative_summary (min 10 characters) is required before submitting.');
    }

    const linked = await fetchLinkedItemsWithMetrics({
      reportId: current.id,
      reportType: current.report_type,
      conn
    });
    if (linked.items.length === 0) {
      throw new AppError(422, 'ITEMS_REQUIRED', 'Link at least one operational record before submitting this report.');
    }

    const nextVersion = Number(current.current_version || 0) + 1;
    const nextStatus = current.status === 'Correction Required' ? 'Resubmitted' : 'Submitted - Pending Approval';
    const nowUtc = toMysqlUtcDatetime();

    const snapshotPayload = {
      version_number: nextVersion,
      report_type: current.report_type,
      county_id: Number(current.county_id),
      title: current.title,
      narrative_summary: current.narrative_summary,
      metrics: linked.metrics,
      linked_items: linked.items,
      submitted_at_utc: new Date().toISOString()
    };

    await conn.execute(
      `INSERT INTO report_versions (report_id, version_number, payload_json, submitted_by, submitted_at)
       VALUES (?, ?, ?, ?, ?)`,
      [reportId, nextVersion, JSON.stringify(snapshotPayload), user.id, nowUtc]
    );

    await conn.execute('UPDATE reports SET status = ?, current_version = ?, updated_at = ? WHERE id = ?', [
      nextStatus,
      nextVersion,
      nowUtc,
      reportId
    ]);

    await recordAudit({
      actorUserId: user.id,
      action: nextStatus === 'Resubmitted' ? 'report.resubmitted' : 'report.submitted',
      entityType: 'report',
      entityId: reportId,
      summary: { version_number: nextVersion, status: nextStatus, metrics: linked.metrics },
      ipAddress,
      conn
    });

    await notifyUsersWithPermission({
      permissionCode: 'reports:approve',
      excludeUserId: user.id,
      notificationType: nextStatus === 'Resubmitted' ? 'report.resubmitted' : 'report.submitted',
      title: `Report ${nextStatus === 'Resubmitted' ? 'Resubmitted' : 'Submitted'}: ${current.title}`,
      message: `Report #${reportId} (v${nextVersion}) is ready for supervisor approval review.`,
      linkUrl: `/reports/${reportId}`,
      conn
    });

    return {
      id: Number(reportId),
      status: nextStatus,
      current_version: nextVersion,
      is_locked: 0,
      snapshot: snapshotPayload
    };
  });
}

async function approveReport({ reportId, data = {}, user, ipAddress }) {
  const comments = normalizeOptionalText(data.comments, { maxLength: 1000, fieldName: 'comments' });

  return withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      'SELECT id, title, owner_user_id, status, current_version FROM reports WHERE id = ? LIMIT 1 FOR UPDATE',
      [reportId]
    );
    const current = rows[0];
    if (!current) {
      throw new AppError(404, 'REPORT_NOT_FOUND', 'Report not found.');
    }
    if (!REVIEWABLE_STATUSES.has(current.status)) {
      throw new AppError(409, 'INVALID_STATUS_TRANSITION', `Cannot approve a report in "${current.status}" status.`);
    }

    const nowUtc = toMysqlUtcDatetime();
    await conn.execute(
      `UPDATE reports
       SET status = 'Approved', is_locked = 1, approved_at = ?, approved_by = ?, updated_at = ?
       WHERE id = ?`,
      [nowUtc, user.id, nowUtc, reportId]
    );

    await conn.execute(
      `INSERT INTO report_reviews (report_id, version_number, reviewer_id, action, comments, reviewed_at)
       VALUES (?, ?, ?, 'approved', ?, ?)`,
      [reportId, current.current_version, user.id, comments, nowUtc]
    );

    await recordAudit({
      actorUserId: user.id,
      action: 'report.approved',
      entityType: 'report',
      entityId: reportId,
      summary: { version_number: current.current_version, comments },
      ipAddress,
      conn
    });

    if (Number(current.owner_user_id) !== Number(user.id)) {
      await createNotification({
        userId: Number(current.owner_user_id),
        notificationType: 'report.approved',
        title: `Report Approved: ${current.title}`,
        message: comments ? `Approved & locked. Remarks: ${comments}` : `Report #${reportId} (v${current.current_version}) has been approved and locked.`,
        linkUrl: `/reports/${reportId}`,
        conn
      });
    }

    return {
      id: Number(reportId),
      status: 'Approved',
      current_version: Number(current.current_version),
      is_locked: 1,
      approved_by: user.id
    };
  });
}

async function returnReportForCorrection({ reportId, data = {}, user, ipAddress }) {
  const comments = normalizeOptionalText(data.comments, { maxLength: 1000, fieldName: 'comments' });
  if (!comments || comments.length < 5) {
    throw new AppError(422, 'COMMENTS_REQUIRED', 'Return comments (min 5 characters) are required when requesting corrections.');
  }

  return withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      'SELECT id, title, owner_user_id, status, current_version FROM reports WHERE id = ? LIMIT 1 FOR UPDATE',
      [reportId]
    );
    const current = rows[0];
    if (!current) {
      throw new AppError(404, 'REPORT_NOT_FOUND', 'Report not found.');
    }
    if (!REVIEWABLE_STATUSES.has(current.status)) {
      throw new AppError(409, 'INVALID_STATUS_TRANSITION', `Cannot return a report in "${current.status}" status.`);
    }

    const nowUtc = toMysqlUtcDatetime();
    await conn.execute(
      `UPDATE reports SET status = 'Correction Required', is_locked = 0, updated_at = ? WHERE id = ?`,
      [nowUtc, reportId]
    );

    await conn.execute(
      `INSERT INTO report_reviews (report_id, version_number, reviewer_id, action, comments, reviewed_at)
       VALUES (?, ?, ?, 'returned_for_correction', ?, ?)`,
      [reportId, current.current_version, user.id, comments, nowUtc]
    );

    await recordAudit({
      actorUserId: user.id,
      action: 'report.returned',
      entityType: 'report',
      entityId: reportId,
      summary: { version_number: current.current_version, comments },
      ipAddress,
      conn
    });

    if (Number(current.owner_user_id) !== Number(user.id)) {
      await createNotification({
        userId: Number(current.owner_user_id),
        notificationType: 'report.returned',
        title: `Correction Required: ${current.title}`,
        message: `Report #${reportId} was returned for correction: ${comments}`,
        linkUrl: `/reports/${reportId}`,
        conn
      });
    }

    return {
      id: Number(reportId),
      status: 'Correction Required',
      current_version: Number(current.current_version),
      is_locked: 0
    };
  });
}

async function reopenApprovedReport({ reportId, data = {}, user, ipAddress }) {
  const comments = normalizeOptionalText(data.comments, { maxLength: 1000, fieldName: 'comments' });
  if (!comments || comments.length < 5) {
    throw new AppError(422, 'COMMENTS_REQUIRED', 'An amendment reason (min 5 characters) is required to reopen an approved report.');
  }

  return withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      'SELECT id, title, owner_user_id, status, current_version FROM reports WHERE id = ? LIMIT 1 FOR UPDATE',
      [reportId]
    );
    const current = rows[0];
    if (!current) {
      throw new AppError(404, 'REPORT_NOT_FOUND', 'Report not found.');
    }
    if (current.status !== 'Approved') {
      throw new AppError(409, 'INVALID_STATUS_TRANSITION', 'Only Approved reports can be reopened.');
    }

    const nowUtc = toMysqlUtcDatetime();
    await conn.execute(
      `UPDATE reports
       SET status = 'Correction Required', is_locked = 0, approved_at = NULL, approved_by = NULL, updated_at = ?
       WHERE id = ?`,
      [nowUtc, reportId]
    );

    await conn.execute(
      `INSERT INTO report_reviews (report_id, version_number, reviewer_id, action, comments, reviewed_at)
       VALUES (?, ?, ?, 'reopened', ?, ?)`,
      [reportId, current.current_version, user.id, comments, nowUtc]
    );

    await recordAudit({
      actorUserId: user.id,
      action: 'report.reopened',
      entityType: 'report',
      entityId: reportId,
      summary: { version_number: current.current_version, amendment_reason: comments },
      ipAddress,
      conn
    });

    if (Number(current.owner_user_id) !== Number(user.id)) {
      await createNotification({
        userId: Number(current.owner_user_id),
        notificationType: 'report.reopened',
        title: `Report Reopened: ${current.title}`,
        message: `Approved report #${reportId} was reopened for amendment: ${comments}`,
        linkUrl: `/reports/${reportId}`,
        conn
      });
    }

    return {
      id: Number(reportId),
      status: 'Correction Required',
      current_version: Number(current.current_version),
      is_locked: 0
    };
  });
}

async function addPrereviewNote({ reportId, data = {}, user, allowedCountyIds = null, ipAddress }) {
  const preSetting = await settingsService.getSetting('allow_county_supervisor_prereview');
  if (preSetting && preSetting.parsed_value === false) {
    throw new AppError(403, 'PREREVIEW_DISABLED', 'County supervisor pre-review notes are disabled in project settings.');
  }
  const comments = normalizeOptionalText(data.comments, { maxLength: 1000, fieldName: 'comments' });
  if (!comments || comments.length < 5) {
    throw new AppError(422, 'COMMENTS_REQUIRED', 'Pre-review note (min 5 characters) is required.');
  }

  return withTransaction(async (conn) => {
    const [rows] = await conn.execute('SELECT id, county_id, current_version FROM reports WHERE id = ? LIMIT 1', [reportId]);
    const current = rows[0];
    if (!current) {
      throw new AppError(404, 'REPORT_NOT_FOUND', 'Report not found.');
    }
    assertCountyAllowed(allowedCountyIds, current.county_id);

    const nowUtc = toMysqlUtcDatetime();
    const [res] = await conn.execute(
      `INSERT INTO report_reviews (report_id, version_number, reviewer_id, action, comments, reviewed_at)
       VALUES (?, ?, ?, 'prereview_note', ?, ?)`,
      [reportId, current.current_version, user.id, comments, nowUtc]
    );

    await recordAudit({
      actorUserId: user.id,
      action: 'report.prereview_note_added',
      entityType: 'report',
      entityId: reportId,
      summary: { review_id: res.insertId, comments },
      ipAddress,
      conn
    });

    return { id: res.insertId, report_id: Number(reportId), action: 'prereview_note', comments };
  });
}

module.exports = {
  REPORT_TYPE_LABELS,
  listReports,
  getReportById,
  createReportDraft,
  updateReportDraft,
  submitReport,
  approveReport,
  returnReportForCorrection,
  reopenApprovedReport,
  addPrereviewNote
};
