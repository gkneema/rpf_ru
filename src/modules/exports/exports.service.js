const { query } = require('../../config/db');
const { AppError } = require('../../utils/apiResponse');
const { parsePositiveInt } = require('../../middleware/validate');
const { formatNairobi } = require('../../utils/dates');
const { buildCsvBuffer, buildMultiSheetXlsxBuffer, buildXlsxBuffer } = require('../../utils/spreadsheet');
const { buildReportPdfBuffer } = require('../../utils/pdf');
const dashboardService = require('../dashboard/dashboard.service');
const { recordAudit } = require('../audit/audit.service');

const MAX_EXPORT_ROWS = 10000;

const FORMAT_MIME = {
  csv: 'text/csv; charset=utf-8',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf'
};

const DATASET_PERMISSIONS = {
  schools: ['schools:view', 'schools:write'],
  teachers: ['teachers:view', 'teachers:write'],
  'training-events': ['training:view', 'training:write'],
  attendance: ['training:view', 'attendance:write', 'logistics:manage'],
  visits: ['visits:view', 'visits:write'],
  cascading: ['cascading:view', 'cascading:write'],
  reports: ['reports:view', 'reports:submit', 'reports:approve']
};

function parseFormat(raw) {
  const fmt = String(raw || 'csv').trim().toLowerCase();
  if (!FORMAT_MIME[fmt]) {
    throw new AppError(422, 'INVALID_FORMAT', 'format must be one of: csv, xlsx, pdf.');
  }
  return fmt;
}

function assertAnyPermission(user, allowedCodes) {
  const ok = allowedCodes.some((code) => user.permissions.has(code));
  if (!ok) {
    throw new AppError(403, 'FORBIDDEN', 'You do not have permission to export this dataset.');
  }
}

function assertCountyScope(allowedCountyIds, countyId) {
  if (Array.isArray(allowedCountyIds) && !allowedCountyIds.includes(Number(countyId))) {
    throw new AppError(403, 'SCOPE_FORBIDDEN', 'Access denied for the requested county.');
  }
}

function buildCountyClause(columnExpr, requestedCountyId, allowedCountyIds, params) {
  if (requestedCountyId !== null) {
    assertCountyScope(allowedCountyIds, requestedCountyId);
    params.push(requestedCountyId);
    return `${columnExpr} = ?`;
  }
  if (Array.isArray(allowedCountyIds)) {
    if (allowedCountyIds.length === 0) return '1 = 0';
    const ph = allowedCountyIds.map(() => '?').join(',');
    params.push(...allowedCountyIds);
    return `${columnExpr} IN (${ph})`;
  }
  return '1 = 1';
}

function todayFileStamp() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Exports Grant M&E Dashboard metrics (Official Approved or Provisional) to CSV, multi-sheet XLSX, or PDF.
 */
async function exportDashboard({ queryParams = {}, user, allowedCountyIds = null, ipAddress = null }) {
  const format = parseFormat(queryParams.format);
  const summary = await dashboardService.getDashboardSummary({
    queryParams,
    user,
    allowedCountyIds
  });

  const generatedEat = formatNairobi(new Date());
  const modeLabel =
    summary.mode === 'official'
      ? 'Official Approved Metrics Only (FR-064)'
      : 'Provisional Operational Metrics';

  const indicatorHeaders = ['indicator_code', 'indicator', 'actual', 'target_value', 'attainment'];
  const indicatorRows = summary.indicators.map((ind) => ({
    indicator_code: ind.code,
    indicator: ind.label,
    actual: ind.actual,
    target_value: ind.target_value !== null ? ind.target_value : 'Unconfirmed',
    attainment: ind.attainment_label
  }));

  const countyHeaders = [
    'county_code',
    'county_name',
    'teachers_initial_trained',
    'teachers_review_trained',
    'schools_visited',
    'teachers_cascaded'
  ];
  const countyRows = summary.by_county.map((c) => ({
    county_code: c.county_code,
    county_name: c.county_name,
    teachers_initial_trained: c.teachers_initial_trained,
    teachers_review_trained: c.teachers_review_trained,
    schools_visited: c.schools_visited,
    teachers_cascaded: c.teachers_cascaded
  }));

  const categoryHeaders = [
    'category_code',
    'category_name',
    'teachers_initial_trained',
    'teachers_review_trained',
    'teachers_cascaded'
  ];
  const categoryRows = summary.by_category.map((cat) => ({
    category_code: cat.category_code,
    category_name: cat.category_name,
    teachers_initial_trained: cat.teachers_initial_trained,
    teachers_review_trained: cat.teachers_review_trained,
    teachers_cascaded: cat.teachers_cascaded
  }));

  const pipelineHeaders = ['report_status', 'count'];
  const pipelineRows = Object.entries(summary.report_pipeline).map(([status, count]) => ({
    report_status: status,
    count
  }));

  let buffer;
  if (format === 'csv') {
    const csvRows = indicatorRows.map((r) => ({
      mode: summary.mode,
      generated_at_eat: generatedEat,
      ...r
    }));
    buffer = buildCsvBuffer(['mode', 'generated_at_eat', ...indicatorHeaders], csvRows, { sanitize: true });
  } else if (format === 'xlsx') {
    buffer = buildMultiSheetXlsxBuffer(
      [
        { name: 'Indicators', headers: indicatorHeaders, rows: indicatorRows },
        { name: 'By County', headers: countyHeaders, rows: countyRows },
        { name: 'By School Category', headers: categoryHeaders, rows: categoryRows },
        { name: 'Report Pipeline', headers: pipelineHeaders, rows: pipelineRows }
      ],
      { sanitize: true }
    );
  } else {
    buffer = buildReportPdfBuffer({
      title: 'Grant M&E Implementation Dashboard Summary',
      subtitle: modeLabel,
      metadata: [
        { label: 'Generated (EAT)', value: generatedEat },
        { label: 'Exported By', value: `${user.fullName} (${user.email})` },
        {
          label: 'Scope',
          value: summary.filters.county_id
            ? `County ID #${summary.filters.county_id}`
            : user.isGlobalScope
              ? 'All Counties (Global)'
              : 'Assigned County/Event Scope'
        }
      ],
      sections: [
        {
          heading: '1. Core Indicator Attainment vs. Targets',
          columns: [
            { key: 'indicator', label: 'Indicator', width: 4.2 },
            { key: 'actual', label: 'Actual', width: 1.2 },
            { key: 'target_value', label: 'Target', width: 1.5 },
            { key: 'attainment', label: 'Attainment', width: 1.3 }
          ],
          rows: indicatorRows
        },
        {
          heading: '2. County Implementation Comparison',
          columns: [
            { key: 'county_code', label: 'Code', width: 1.0 },
            { key: 'county_name', label: 'County', width: 2.3 },
            { key: 'teachers_initial_trained', label: 'Initial', width: 1.1 },
            { key: 'teachers_review_trained', label: 'Review', width: 1.1 },
            { key: 'schools_visited', label: 'Schools Visited', width: 1.3 },
            { key: 'teachers_cascaded', label: 'Cascaded', width: 1.2 }
          ],
          rows: countyRows
        },
        {
          heading: '3. Reach by Historical School Category',
          columns: [
            { key: 'category_name', label: 'School Category', width: 3.2 },
            { key: 'teachers_initial_trained', label: 'Initial Trained', width: 1.5 },
            { key: 'teachers_review_trained', label: 'Review Trained', width: 1.5 },
            { key: 'teachers_cascaded', label: 'Cascaded', width: 1.5 }
          ],
          rows: categoryRows
        },
        {
          heading: '4. Report Approval Pipeline',
          columns: [
            { key: 'report_status', label: 'Workflow Status', width: 5.0 },
            { key: 'count', label: 'Reports', width: 1.5 }
          ],
          rows: pipelineRows
        }
      ]
    });
  }

  await recordAudit({
    actorUserId: user.id,
    action: 'export.generated',
    entityType: 'export',
    entityId: 'dashboard',
    summary: {
      dataset: 'dashboard',
      format,
      mode: summary.mode,
      filters: summary.filters,
      indicator_count: indicatorRows.length,
      county_count: countyRows.length
    },
    ipAddress
  });

  return {
    buffer,
    mimeType: FORMAT_MIME[format],
    filename: `grant-me-dashboard-${summary.mode}-${todayFileStamp()}.${format}`
  };
}

/**
 * Fetches register rows, column specs, and title for the requested dataset with strict RBAC & scoping.
 */
async function loadRegisterDataset({ dataset, queryParams, user, allowedCountyIds }) {
  const reqCountyId =
    queryParams.county_id !== undefined && queryParams.county_id !== ''
      ? parsePositiveInt(queryParams.county_id, 'county_id')
      : null;

  if (dataset === 'schools') {
    const params = [];
    const where = [buildCountyClause('s.county_id', reqCountyId, allowedCountyIds, params)];
    if (queryParams.includeInactive !== 'true' && queryParams.includeInactive !== '1') {
      where.push('s.is_active = 1');
    }
    if (queryParams.school_category_id !== undefined && queryParams.school_category_id !== '') {
      where.push('s.school_category_id = ?');
      params.push(parsePositiveInt(queryParams.school_category_id, 'school_category_id'));
    }
    if (queryParams.search && String(queryParams.search).trim()) {
      const term = `%${String(queryParams.search).trim()}%`;
      where.push('(s.name LIKE ? OR s.institution_code LIKE ? OR s.sub_county LIKE ?)');
      params.push(term, term, term);
    }

    const rows = await query(
      `SELECT s.id, c.code AS county_code, c.name AS county_name,
              sc.name AS school_category, s.institution_code, s.name AS school_name,
              s.sub_county, s.contact_name, s.contact_phone, s.contact_email,
              s.is_active, s.created_at
       FROM schools s
       INNER JOIN counties c ON c.id = s.county_id
       INNER JOIN school_categories sc ON sc.id = s.school_category_id
       WHERE ${where.join(' AND ')}
       ORDER BY c.code ASC, s.name ASC
       LIMIT ?`,
      [...params, MAX_EXPORT_ROWS]
    );

    const formatted = rows.map((r) => ({
      id: r.id,
      county_code: r.county_code,
      county_name: r.county_name,
      school_category: r.school_category,
      institution_code: r.institution_code || '',
      school_name: r.school_name,
      sub_county: r.sub_county || '',
      contact_name: r.contact_name || '',
      contact_phone: r.contact_phone || '',
      contact_email: r.contact_email || '',
      status: r.is_active ? 'Active' : 'Inactive',
      created_at_eat: formatNairobi(r.created_at)
    }));

    return {
      title: 'Central School Register',
      sheetName: 'Schools',
      headers: [
        'id',
        'county_code',
        'county_name',
        'school_category',
        'institution_code',
        'school_name',
        'sub_county',
        'contact_name',
        'contact_phone',
        'contact_email',
        'status',
        'created_at_eat'
      ],
      pdfColumns: [
        { key: 'county_code', label: 'County', width: 1.0 },
        { key: 'institution_code', label: 'Code', width: 1.2 },
        { key: 'school_name', label: 'School Name', width: 2.8 },
        { key: 'school_category', label: 'Category', width: 1.6 },
        { key: 'sub_county', label: 'Sub-County', width: 1.4 },
        { key: 'status', label: 'Status', width: 0.9 }
      ],
      rows: formatted
    };
  }

  if (dataset === 'teachers') {
    const params = [];
    const where = [buildCountyClause('s.county_id', reqCountyId, allowedCountyIds, params)];
    if (queryParams.includeInactive !== 'true' && queryParams.includeInactive !== '1') {
      where.push('t.is_active = 1');
    }
    if (queryParams.school_id !== undefined && queryParams.school_id !== '') {
      where.push('t.school_id = ?');
      params.push(parsePositiveInt(queryParams.school_id, 'school_id'));
    }
    if (queryParams.school_category_id !== undefined && queryParams.school_category_id !== '') {
      where.push('t.school_category_id = ?');
      params.push(parsePositiveInt(queryParams.school_category_id, 'school_category_id'));
    }
    if (queryParams.search && String(queryParams.search).trim()) {
      const term = `%${String(queryParams.search).trim()}%`;
      where.push('(t.full_name LIKE ? OR t.tsc_number LIKE ? OR t.email LIKE ? OR t.phone LIKE ? OR s.name LIKE ?)');
      params.push(term, term, term, term, term);
    }

    const rows = await query(
      `SELECT t.id, t.tsc_number, t.full_name, t.phone, t.email,
              c.code AS county_code, c.name AS county_name,
              s.name AS school_name, sc.name AS school_category,
              t.teaching_grades, t.subject_area, t.is_active, t.created_at
       FROM teachers t
       INNER JOIN schools s ON s.id = t.school_id
       INNER JOIN counties c ON c.id = s.county_id
       INNER JOIN school_categories sc ON sc.id = t.school_category_id
       WHERE ${where.join(' AND ')}
       ORDER BY c.code ASC, s.name ASC, t.full_name ASC
       LIMIT ?`,
      [...params, MAX_EXPORT_ROWS]
    );

    const formatted = rows.map((r) => ({
      id: r.id,
      tsc_number: r.tsc_number || '',
      full_name: r.full_name,
      phone: r.phone || '',
      email: r.email || '',
      county_code: r.county_code,
      county_name: r.county_name,
      school_name: r.school_name,
      school_category: r.school_category,
      teaching_grades: r.teaching_grades || '',
      subject_area: r.subject_area || '',
      status: r.is_active ? 'Active' : 'Inactive',
      created_at_eat: formatNairobi(r.created_at)
    }));

    return {
      title: 'Central Teacher Register',
      sheetName: 'Teachers',
      headers: [
        'id',
        'tsc_number',
        'full_name',
        'phone',
        'email',
        'county_code',
        'county_name',
        'school_name',
        'school_category',
        'teaching_grades',
        'subject_area',
        'status',
        'created_at_eat'
      ],
      pdfColumns: [
        { key: 'tsc_number', label: 'TSC No.', width: 1.2 },
        { key: 'full_name', label: 'Teacher Name', width: 2.3 },
        { key: 'county_code', label: 'County', width: 0.9 },
        { key: 'school_name', label: 'School', width: 2.4 },
        { key: 'school_category', label: 'Category', width: 1.4 },
        { key: 'status', label: 'Status', width: 0.8 }
      ],
      rows: formatted
    };
  }

  if (dataset === 'training-events') {
    const params = [];
    const where = [buildCountyClause('te.county_id', reqCountyId, allowedCountyIds, params)];
    if (queryParams.event_type === 'initial' || queryParams.event_type === 'review') {
      where.push('te.event_type = ?');
      params.push(queryParams.event_type);
    }
    if (['planned', 'active', 'closed', 'cancelled'].includes(queryParams.status)) {
      where.push('te.status = ?');
      params.push(queryParams.status);
    }

    const rows = await query(
      `SELECT te.id, te.event_type, te.title, c.code AS county_code, c.name AS county_name,
              te.venue, DATE_FORMAT(te.start_date, '%Y-%m-%d') AS start_date,
              DATE_FORMAT(te.end_date, '%Y-%m-%d') AS end_date, te.duration_days, te.status,
              (SELECT COUNT(*) FROM training_invitations ti WHERE ti.event_id = te.id AND ti.invitation_status <> 'cancelled') AS invited_count,
              (SELECT COUNT(*) FROM training_participants tp WHERE tp.event_id = te.id) AS checked_in_count
       FROM training_events te
       INNER JOIN counties c ON c.id = te.county_id
       WHERE ${where.join(' AND ')}
       ORDER BY te.start_date DESC, te.id DESC
       LIMIT ?`,
      [...params, MAX_EXPORT_ROWS]
    );

    return {
      title: 'Training Events Register',
      sheetName: 'Training Events',
      headers: [
        'id',
        'event_type',
        'title',
        'county_code',
        'county_name',
        'venue',
        'start_date',
        'end_date',
        'duration_days',
        'status',
        'invited_count',
        'checked_in_count'
      ],
      pdfColumns: [
        { key: 'id', label: 'ID', width: 0.6 },
        { key: 'event_type', label: 'Type', width: 1.0 },
        { key: 'title', label: 'Event Title', width: 2.8 },
        { key: 'county_code', label: 'County', width: 0.9 },
        { key: 'start_date', label: 'Start', width: 1.2 },
        { key: 'status', label: 'Status', width: 1.0 },
        { key: 'checked_in_count', label: 'Checked In', width: 1.0 }
      ],
      rows
    };
  }

  if (dataset === 'attendance') {
    const params = [];
    const where = [];
    const reqEventId =
      queryParams.event_id !== undefined && queryParams.event_id !== ''
        ? parsePositiveInt(queryParams.event_id, 'event_id')
        : null;

    if (reqEventId !== null) {
      // Verify event exists and user has scope access (county or explicit event assignment)
      const evRows = await query('SELECT id, county_id FROM training_events WHERE id = ? LIMIT 1', [reqEventId]);
      if (!evRows[0]) {
        throw new AppError(404, 'EVENT_NOT_FOUND', 'Training event not found.');
      }
      if (!user.isGlobalScope) {
        const hasEvent = user.eventIds.includes(reqEventId);
        const hasCounty = Array.isArray(allowedCountyIds) && allowedCountyIds.includes(Number(evRows[0].county_id));
        if (!hasEvent && !hasCounty) {
          throw new AppError(403, 'SCOPE_FORBIDDEN', 'Access denied for the requested training event.');
        }
      }
      where.push('ta.event_id = ?');
      params.push(reqEventId);
    } else if (!user.isGlobalScope && user.scopeType === 'event') {
      if (user.eventIds.length === 0) {
        where.push('1 = 0');
      } else {
        const ph = user.eventIds.map(() => '?').join(',');
        where.push(`ta.event_id IN (${ph})`);
        params.push(...user.eventIds);
      }
    } else {
      where.push(buildCountyClause('te.county_id', reqCountyId, allowedCountyIds, params));
    }

    const rows = await query(
      `SELECT ta.id, te.id AS event_id, te.title AS event_title, te.event_type,
              c.code AS county_code, td.day_number, DATE_FORMAT(td.session_date, '%Y-%m-%d') AS session_date,
              t.tsc_number, t.full_name AS teacher_name, s.name AS school_name,
              sc.name AS school_category, tp.participation_type,
              ta.status, ta.correction_reason, ta.recorded_at
       FROM training_attendance ta
       INNER JOIN training_events te ON te.id = ta.event_id
       INNER JOIN counties c ON c.id = te.county_id
       INNER JOIN training_days td ON td.id = ta.training_day_id
       INNER JOIN training_participants tp ON tp.id = ta.participant_id
       INNER JOIN teachers t ON t.id = tp.teacher_id
       INNER JOIN schools s ON s.id = tp.school_id_snapshot
       INNER JOIN school_categories sc ON sc.id = tp.school_category_id_snapshot
       WHERE ${where.join(' AND ')}
       ORDER BY te.id DESC, td.day_number ASC, t.full_name ASC
       LIMIT ?`,
      [...params, MAX_EXPORT_ROWS]
    );

    const formatted = rows.map((r) => ({
      event_id: r.event_id,
      event_title: r.event_title,
      event_type: r.event_type,
      county_code: r.county_code,
      day_number: r.day_number,
      session_date: r.session_date,
      tsc_number: r.tsc_number || '',
      teacher_name: r.teacher_name,
      school_name: r.school_name,
      school_category: r.school_category,
      participation_type: r.participation_type,
      status: r.status,
      correction_reason: r.correction_reason || '',
      recorded_at_eat: formatNairobi(r.recorded_at)
    }));

    return {
      title: 'Training Daily Attendance Register',
      sheetName: 'Attendance',
      headers: [
        'event_id',
        'event_title',
        'event_type',
        'county_code',
        'day_number',
        'session_date',
        'tsc_number',
        'teacher_name',
        'school_name',
        'school_category',
        'participation_type',
        'status',
        'correction_reason',
        'recorded_at_eat'
      ],
      pdfColumns: [
        { key: 'session_date', label: 'Date', width: 1.2 },
        { key: 'day_number', label: 'Day', width: 0.6 },
        { key: 'teacher_name', label: 'Teacher', width: 2.2 },
        { key: 'school_name', label: 'School', width: 2.2 },
        { key: 'participation_type', label: 'Role', width: 1.1 },
        { key: 'status', label: 'Status', width: 1.2 }
      ],
      rows: formatted
    };
  }

  if (dataset === 'visits') {
    const params = [];
    const where = [buildCountyClause('sv.county_id', reqCountyId, allowedCountyIds, params)];
    if (queryParams.includeCancelled !== 'true' && queryParams.includeCancelled !== '1') {
      where.push("sv.status = 'active'");
    }
    if (queryParams.school_id !== undefined && queryParams.school_id !== '') {
      where.push('sv.school_id = ?');
      params.push(parsePositiveInt(queryParams.school_id, 'school_id'));
    }

    const rows = await query(
      `SELECT sv.id, c.code AS county_code, c.name AS county_name,
              s.name AS school_name, sv.visit_sequence,
              DATE_FORMAT(sv.visit_date, '%Y-%m-%d') AS visit_date,
              u.full_name AS master_trainer_name, sv.purpose,
              sv.implementation_status, sv.is_exception, sv.status, sv.created_at
       FROM school_visits sv
       INNER JOIN counties c ON c.id = sv.county_id
       INNER JOIN schools s ON s.id = sv.school_id
       INNER JOIN users u ON u.id = sv.master_trainer_id
       WHERE ${where.join(' AND ')}
       ORDER BY sv.visit_date DESC, sv.id DESC
       LIMIT ?`,
      [...params, MAX_EXPORT_ROWS]
    );

    const formatted = rows.map((r) => ({
      id: r.id,
      county_code: r.county_code,
      county_name: r.county_name,
      school_name: r.school_name,
      visit_sequence: r.visit_sequence,
      visit_date: r.visit_date,
      master_trainer_name: r.master_trainer_name,
      purpose: r.purpose,
      implementation_status: r.implementation_status,
      exception_visit: r.is_exception ? 'Yes' : 'No',
      status: r.status,
      recorded_at_eat: formatNairobi(r.created_at)
    }));

    return {
      title: 'School Visits & Mentoring Register',
      sheetName: 'School Visits',
      headers: [
        'id',
        'county_code',
        'county_name',
        'school_name',
        'visit_sequence',
        'visit_date',
        'master_trainer_name',
        'purpose',
        'implementation_status',
        'exception_visit',
        'status',
        'recorded_at_eat'
      ],
      pdfColumns: [
        { key: 'visit_date', label: 'Date', width: 1.2 },
        { key: 'county_code', label: 'County', width: 0.9 },
        { key: 'school_name', label: 'School', width: 2.4 },
        { key: 'visit_sequence', label: 'Visit #', width: 0.8 },
        { key: 'implementation_status', label: 'Progress', width: 1.4 },
        { key: 'exception_visit', label: 'Exception', width: 0.9 }
      ],
      rows: formatted
    };
  }

  if (dataset === 'cascading') {
    const params = [];
    const where = [buildCountyClause('cs.county_id', reqCountyId, allowedCountyIds, params)];
    if (queryParams.includeCancelled !== 'true' && queryParams.includeCancelled !== '1') {
      where.push("cs.status = 'active'");
    }

    const rows = await query(
      `SELECT cs.id, c.code AS county_code, c.name AS county_name,
              s.name AS school_name, sc.name AS school_category,
              ct.full_name AS conducting_teacher,
              DATE_FORMAT(cs.session_date, '%Y-%m-%d') AS session_date,
              cs.topics_covered, cs.reported_participant_count,
              (SELECT COUNT(*) FROM cascading_participants cp WHERE cp.session_id = cs.id) AS linked_recipients,
              cs.duplicate_flag_reason, cs.status
       FROM cascading_sessions cs
       INNER JOIN counties c ON c.id = cs.county_id
       INNER JOIN schools s ON s.id = cs.school_id_snapshot
       INNER JOIN school_categories sc ON sc.id = cs.school_category_id_snapshot
       INNER JOIN teachers ct ON ct.id = cs.conducting_teacher_id
       WHERE ${where.join(' AND ')}
       ORDER BY cs.session_date DESC, cs.id DESC
       LIMIT ?`,
      [...params, MAX_EXPORT_ROWS]
    );

    const formatted = rows.map((r) => ({
      id: r.id,
      county_code: r.county_code,
      county_name: r.county_name,
      school_name: r.school_name,
      school_category: r.school_category,
      conducting_teacher: r.conducting_teacher,
      session_date: r.session_date,
      topics_covered: r.topics_covered,
      reported_participant_count: r.reported_participant_count,
      linked_recipients: Number(r.linked_recipients || 0),
      duplicate_flag: r.duplicate_flag_reason || '',
      status: r.status
    }));

    return {
      title: 'Curriculum Cascading Sessions Register',
      sheetName: 'Cascading',
      headers: [
        'id',
        'county_code',
        'county_name',
        'school_name',
        'school_category',
        'conducting_teacher',
        'session_date',
        'topics_covered',
        'reported_participant_count',
        'linked_recipients',
        'duplicate_flag',
        'status'
      ],
      pdfColumns: [
        { key: 'session_date', label: 'Date', width: 1.2 },
        { key: 'county_code', label: 'County', width: 0.9 },
        { key: 'school_name', label: 'School', width: 2.3 },
        { key: 'conducting_teacher', label: 'Facilitator', width: 2.0 },
        { key: 'linked_recipients', label: 'Recipients', width: 1.0 },
        { key: 'status', label: 'Status', width: 0.9 }
      ],
      rows: formatted
    };
  }

  if (dataset === 'reports') {
    const params = [];
    const where = [buildCountyClause('r.county_id', reqCountyId, allowedCountyIds, params)];
    if (['initial_training', 'review_training', 'school_visit', 'cascading'].includes(queryParams.report_type)) {
      where.push('r.report_type = ?');
      params.push(queryParams.report_type);
    }
    if (queryParams.status && String(queryParams.status).trim()) {
      where.push('r.status = ?');
      params.push(String(queryParams.status).trim());
    }

    const rows = await query(
      `SELECT r.id, r.report_type, c.code AS county_code, c.name AS county_name,
              r.title, u.full_name AS owner_name, r.status, r.current_version,
              r.is_locked, r.approved_at, r.updated_at,
              (SELECT COUNT(*) FROM report_items ri WHERE ri.report_id = r.id) AS linked_items
       FROM reports r
       INNER JOIN counties c ON c.id = r.county_id
       INNER JOIN users u ON u.id = r.owner_user_id
       WHERE ${where.join(' AND ')}
       ORDER BY r.updated_at DESC, r.id DESC
       LIMIT ?`,
      [...params, MAX_EXPORT_ROWS]
    );

    const formatted = rows.map((r) => ({
      id: r.id,
      report_type: r.report_type,
      county_code: r.county_code,
      county_name: r.county_name,
      title: r.title,
      owner_name: r.owner_name,
      status: r.status,
      current_version: r.current_version,
      linked_items: Number(r.linked_items || 0),
      locked: r.is_locked ? 'Yes' : 'No',
      approved_at_eat: r.approved_at ? formatNairobi(r.approved_at) : '',
      updated_at_eat: formatNairobi(r.updated_at)
    }));

    return {
      title: 'Grant Implementation Reports Register',
      sheetName: 'Reports',
      headers: [
        'id',
        'report_type',
        'county_code',
        'county_name',
        'title',
        'owner_name',
        'status',
        'current_version',
        'linked_items',
        'locked',
        'approved_at_eat',
        'updated_at_eat'
      ],
      pdfColumns: [
        { key: 'id', label: 'ID', width: 0.6 },
        { key: 'county_code', label: 'County', width: 0.9 },
        { key: 'report_type', label: 'Type', width: 1.5 },
        { key: 'title', label: 'Report Title', width: 2.7 },
        { key: 'status', label: 'Status', width: 1.9 },
        { key: 'current_version', label: 'Ver', width: 0.6 }
      ],
      rows: formatted
    };
  }

  throw new AppError(404, 'EXPORT_DATASET_NOT_FOUND', `Unknown export dataset "${dataset}".`);
}

async function exportRegister({ dataset, queryParams = {}, user, allowedCountyIds = null, ipAddress = null }) {
  const cleanDataset = String(dataset || '').trim().toLowerCase();
  const requiredPerms = DATASET_PERMISSIONS[cleanDataset];
  if (!requiredPerms) {
    throw new AppError(404, 'EXPORT_DATASET_NOT_FOUND', `Unknown export dataset "${cleanDataset}".`);
  }
  assertAnyPermission(user, requiredPerms);

  const format = parseFormat(queryParams.format);
  const spec = await loadRegisterDataset({
    dataset: cleanDataset,
    queryParams,
    user,
    allowedCountyIds
  });

  const generatedEat = formatNairobi(new Date());
  let buffer;
  if (format === 'csv') {
    buffer = buildCsvBuffer(spec.headers, spec.rows, { sanitize: true });
  } else if (format === 'xlsx') {
    buffer = buildXlsxBuffer(spec.headers, spec.rows, spec.sheetName, { sanitize: true });
  } else {
    buffer = buildReportPdfBuffer({
      title: spec.title,
      subtitle: `Grant M&E Operational Export (${spec.rows.length} record(s))`,
      metadata: [
        { label: 'Generated (EAT)', value: generatedEat },
        { label: 'Exported By', value: `${user.fullName} (${user.email})` },
        {
          label: 'Scope',
          value: user.isGlobalScope ? 'All Counties (Global)' : 'Assigned County/Event Scope'
        }
      ],
      sections: [
        {
          heading: spec.title,
          columns: spec.pdfColumns,
          rows: spec.rows
        }
      ]
    });
  }

  await recordAudit({
    actorUserId: user.id,
    action: 'export.generated',
    entityType: 'export',
    entityId: cleanDataset,
    summary: {
      dataset: cleanDataset,
      format,
      row_count: spec.rows.length
    },
    ipAddress
  });

  return {
    buffer,
    mimeType: FORMAT_MIME[format],
    filename: `grant-me-${cleanDataset}-${todayFileStamp()}.${format}`
  };
}

module.exports = {
  exportDashboard,
  exportRegister,
  DATASET_PERMISSIONS
};
