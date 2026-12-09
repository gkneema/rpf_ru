const { query } = require('../../config/db');
const { AppError } = require('../../utils/apiResponse');
const { parsePositiveInt } = require('../../middleware/validate');
const settingsService = require('../settings/settings.service');

const INDICATOR_META = [
  { code: 'teachers_initial_trained', label: 'Teachers Trained (Initial)' },
  { code: 'teachers_review_trained', label: 'Teachers Trained (Review)' },
  { code: 'schools_visited', label: 'Unique Schools Visited' },
  { code: 'teachers_cascaded', label: 'Unique Teachers Cascaded' }
];

function assertCountyScope(allowedCountyIds, countyId) {
  if (Array.isArray(allowedCountyIds) && !allowedCountyIds.includes(Number(countyId))) {
    throw new AppError(403, 'SCOPE_FORBIDDEN', 'Access denied for analytics in the requested county.');
  }
}

function buildCountyFilter(columnExpr, requestedCountyId, allowedCountyIds, params) {
  if (requestedCountyId !== null) {
    params.push(requestedCountyId);
    return `${columnExpr} = ?`;
  }
  if (Array.isArray(allowedCountyIds)) {
    if (allowedCountyIds.length === 0) return '1=0';
    const ph = allowedCountyIds.map(() => '?').join(',');
    params.push(...allowedCountyIds);
    return `${columnExpr} IN (${ph})`;
  }
  return '1=1';
}

function buildAttainment(actual, targetValue) {
  const numericTarget =
    targetValue !== null && targetValue !== undefined && Number(targetValue) > 0 ? Number(targetValue) : null;
  if (numericTarget === null) {
    return {
      actual: Number(actual || 0),
      target_value: null,
      attainment_pct: null,
      attainment_label: 'N/A'
    };
  }
  const pct = Math.round((Number(actual || 0) / numericTarget) * 1000) / 10;
  return {
    actual: Number(actual || 0),
    target_value: numericTarget,
    attainment_pct: pct,
    attainment_label: `${pct}%`
  };
}

/**
 * Computes the 4 core grant indicators under either:
 * - approvedOnly = true  (Official Approved metrics: ONLY records linked to Approved reports per FR-064)
 * - approvedOnly = false (Provisional metrics: all active operational records)
 */
async function computeCoreMetrics({
  approvedOnly,
  requestedCountyId = null,
  requestedCategoryId = null,
  allowedCountyIds = null,
  latePartialQualifies = false
}) {
  const qualifyingStatuses = latePartialQualifies ? "('Present', 'Late/Partial')" : "('Present')";

  const trainingApprovalJoin = approvedOnly
    ? "INNER JOIN report_items ri ON ri.entity_type = 'training_event' AND ri.entity_id = te.id INNER JOIN reports r ON r.id = ri.report_id AND r.status = 'Approved'"
    : '';
  const visitApprovalJoin = approvedOnly
    ? "INNER JOIN report_items ri ON ri.entity_type = 'school_visit' AND ri.entity_id = sv.id INNER JOIN reports r ON r.id = ri.report_id AND r.status = 'Approved'"
    : '';
  const cascadingApprovalJoin = approvedOnly
    ? "INNER JOIN report_items ri ON ri.entity_type = 'cascading_session' AND ri.entity_id = cs.id INNER JOIN reports r ON r.id = ri.report_id AND r.status = 'Approved'"
    : '';

  // 1. Initial & Review qualified distinct teachers (grouped by county and historical school_category_id_snapshot)
  const trnParams = [];
  const trnCountyWhere = buildCountyFilter('te.county_id', requestedCountyId, allowedCountyIds, trnParams);
  const trnCatWhere = requestedCategoryId !== null ? 'tp.school_category_id_snapshot = ?' : '1=1';
  if (requestedCategoryId !== null) trnParams.push(requestedCategoryId);

  const trainedRows = await query(
    `SELECT sub.event_type, sub.county_id, sub.school_category_id_snapshot,
            COUNT(DISTINCT sub.teacher_id) AS qualified_teachers
     FROM (
       SELECT te.event_type, te.county_id, tp.school_category_id_snapshot, tp.teacher_id,
              te.qualifying_days_required, COUNT(DISTINCT ta.training_day_id) AS qualifying_days
       FROM training_participants tp
       INNER JOIN training_events te ON te.id = tp.event_id AND te.status <> 'cancelled'
       ${trainingApprovalJoin}
       INNER JOIN training_attendance ta
         ON ta.participant_id = tp.id
        AND ta.event_id = te.id
        AND ta.status IN ${qualifyingStatuses}
       WHERE ${trnCountyWhere} AND ${trnCatWhere}
       GROUP BY te.id, te.event_type, te.county_id, tp.school_category_id_snapshot, tp.teacher_id, te.qualifying_days_required
       HAVING qualifying_days >= te.qualifying_days_required
     ) AS sub
     GROUP BY sub.event_type, sub.county_id, sub.school_category_id_snapshot`,
    trnParams
  );

  // Also compute global distinct teachers per event_type across counties/categories so totals don't double count transfers
  const trnTotalParams = [];
  const trnTotalCountyWhere = buildCountyFilter('te.county_id', requestedCountyId, allowedCountyIds, trnTotalParams);
  const trnTotalCatWhere = requestedCategoryId !== null ? 'tp.school_category_id_snapshot = ?' : '1=1';
  if (requestedCategoryId !== null) trnTotalParams.push(requestedCategoryId);

  const trainedTotals = await query(
    `SELECT sub.event_type, COUNT(DISTINCT sub.teacher_id) AS total_distinct
     FROM (
       SELECT te.event_type, tp.teacher_id, te.qualifying_days_required,
              COUNT(DISTINCT ta.training_day_id) AS qualifying_days
       FROM training_participants tp
       INNER JOIN training_events te ON te.id = tp.event_id AND te.status <> 'cancelled'
       ${trainingApprovalJoin}
       INNER JOIN training_attendance ta
         ON ta.participant_id = tp.id
        AND ta.event_id = te.id
        AND ta.status IN ${qualifyingStatuses}
       WHERE ${trnTotalCountyWhere} AND ${trnTotalCatWhere}
       GROUP BY te.id, te.event_type, tp.teacher_id, te.qualifying_days_required
       HAVING qualifying_days >= te.qualifying_days_required
     ) AS sub
     GROUP BY sub.event_type`,
    trnTotalParams
  );

  // 2. School Visits (unique schools visited + total visits)
  const visParams = [];
  const visCountyWhere = buildCountyFilter('sv.county_id', requestedCountyId, allowedCountyIds, visParams);
  const visCatWhere = requestedCategoryId !== null ? 's.school_category_id = ?' : '1=1';
  if (requestedCategoryId !== null) visParams.push(requestedCategoryId);

  const visitByCountyRows = await query(
    `SELECT sv.county_id, COUNT(DISTINCT sv.school_id) AS unique_schools, COUNT(sv.id) AS total_visits
     FROM school_visits sv
     INNER JOIN schools s ON s.id = sv.school_id
     ${visitApprovalJoin}
     WHERE sv.status = 'active' AND ${visCountyWhere} AND ${visCatWhere}
     GROUP BY sv.county_id`,
    visParams
  );

  const visTotalParams = [];
  const visTotalCountyWhere = buildCountyFilter('sv.county_id', requestedCountyId, allowedCountyIds, visTotalParams);
  const visTotalCatWhere = requestedCategoryId !== null ? 's.school_category_id = ?' : '1=1';
  if (requestedCategoryId !== null) visTotalParams.push(requestedCategoryId);

  const visitTotalRow = (
    await query(
      `SELECT COUNT(DISTINCT sv.school_id) AS unique_schools, COUNT(sv.id) AS total_visits
       FROM school_visits sv
       INNER JOIN schools s ON s.id = sv.school_id
       ${visitApprovalJoin}
       WHERE sv.status = 'active' AND ${visTotalCountyWhere} AND ${visTotalCatWhere}`,
      visTotalParams
    )
  )[0] || { unique_schools: 0, total_visits: 0 };

  // 3. Cascading unique named recipients (anti-double-counted + historical category snapshot)
  const cascParams = [];
  const cascCountyWhere = buildCountyFilter('cs.county_id', requestedCountyId, allowedCountyIds, cascParams);
  const cascCatWhere = requestedCategoryId !== null ? 'cp.school_category_id_snapshot = ?' : '1=1';
  if (requestedCategoryId !== null) cascParams.push(requestedCategoryId);

  const cascadingByCountyCat = await query(
    `SELECT cs.county_id, cp.school_category_id_snapshot,
            COUNT(DISTINCT cp.recipient_teacher_id) AS unique_recipients
     FROM cascading_participants cp
     INNER JOIN cascading_sessions cs ON cs.id = cp.session_id AND cs.status = 'active'
     ${cascadingApprovalJoin}
     WHERE ${cascCountyWhere} AND ${cascCatWhere}
     GROUP BY cs.county_id, cp.school_category_id_snapshot`,
    cascParams
  );

  const cascTotalParams = [];
  const cascTotalCountyWhere = buildCountyFilter('cs.county_id', requestedCountyId, allowedCountyIds, cascTotalParams);
  const cascTotalCatWhere = requestedCategoryId !== null ? 'cp.school_category_id_snapshot = ?' : '1=1';
  if (requestedCategoryId !== null) cascTotalParams.push(requestedCategoryId);

  const cascTotalRow = (
    await query(
      `SELECT COUNT(DISTINCT cp.recipient_teacher_id) AS unique_recipients
       FROM cascading_participants cp
       INNER JOIN cascading_sessions cs ON cs.id = cp.session_id AND cs.status = 'active'
       ${cascadingApprovalJoin}
       WHERE ${cascTotalCountyWhere} AND ${cascTotalCatWhere}`,
      cascTotalParams
    )
  )[0] || { unique_recipients: 0 };

  const totals = {
    teachers_initial_trained: 0,
    teachers_review_trained: 0,
    schools_visited: Number(visitTotalRow.unique_schools || 0),
    total_school_visits: Number(visitTotalRow.total_visits || 0),
    teachers_cascaded: Number(cascTotalRow.unique_recipients || 0)
  };
  for (const row of trainedTotals) {
    if (row.event_type === 'initial') totals.teachers_initial_trained = Number(row.total_distinct || 0);
    if (row.event_type === 'review') totals.teachers_review_trained = Number(row.total_distinct || 0);
  }

  return {
    totals,
    trainedRows,
    visitByCountyRows,
    cascadingByCountyCat
  };
}

async function resolveActiveTargets({ requestedCountyId = null, requestedCategoryId = null }) {
  const targets = await query(
    `SELECT indicator_code, county_id, school_category_id, target_value, effective_date
     FROM project_targets
     WHERE is_active = 1
     ORDER BY effective_date DESC, id DESC`
  );

  const targetMap = new Map();
  for (const meta of INDICATOR_META) {
    // Prefer exact (county + category) match, then county-only, then category-only, then global baseline
    const candidates = targets.filter((t) => t.indicator_code === meta.code);
    const chosen =
      candidates.find(
        (t) =>
          (requestedCountyId === null ? t.county_id === null : Number(t.county_id) === requestedCountyId) &&
          (requestedCategoryId === null ? t.school_category_id === null : Number(t.school_category_id) === requestedCategoryId)
      ) ||
      (requestedCountyId !== null
        ? candidates.find((t) => Number(t.county_id) === requestedCountyId && t.school_category_id === null)
        : null) ||
      candidates.find((t) => t.county_id === null && t.school_category_id === null) ||
      null;

    targetMap.set(meta.code, chosen ? chosen.target_value : null);
  }

  return targetMap;
}

async function getDashboardSummary({ queryParams = {}, user, allowedCountyIds = null } = {}) {
  const canOfficial = user.permissions.has('dashboard:view');
  const canProvisional = user.permissions.has('dashboard:view_provisional');

  let mode = queryParams.mode ? String(queryParams.mode).trim().toLowerCase() : canOfficial ? 'official' : 'provisional';
  if (mode !== 'official' && mode !== 'provisional') {
    throw new AppError(422, 'INVALID_MODE', 'mode must be official or provisional.');
  }
  if (mode === 'official' && !canOfficial) {
    throw new AppError(403, 'FORBIDDEN', 'You do not have permission to view official dashboards.');
  }
  if (mode === 'provisional' && !canProvisional) {
    throw new AppError(403, 'FORBIDDEN', 'Provisional operational metrics are not available for your role.');
  }

  const requestedCountyId =
    queryParams.county_id !== undefined && queryParams.county_id !== ''
      ? parsePositiveInt(queryParams.county_id, 'county_id')
      : null;
  if (requestedCountyId !== null) {
    assertCountyScope(allowedCountyIds, requestedCountyId);
  }

  const requestedCategoryId =
    queryParams.school_category_id !== undefined && queryParams.school_category_id !== ''
      ? parsePositiveInt(queryParams.school_category_id, 'school_category_id')
      : null;

  const lateSetting = await settingsService.getSetting('late_partial_qualifies');
  const latePartialQualifies = Boolean(lateSetting?.parsed_value === true);

  const approvedOnly = mode === 'official';

  const countyListParams = [];
  const countyListWhere = buildCountyFilter('id', requestedCountyId, allowedCountyIds, countyListParams);
  const reportParams = [];
  const reportCountyWhere = buildCountyFilter('county_id', requestedCountyId, allowedCountyIds, reportParams);

  const [metrics, targetMap, counties, categories, reportStatusRows] = await Promise.all([
    computeCoreMetrics({
      approvedOnly,
      requestedCountyId,
      requestedCategoryId,
      allowedCountyIds,
      latePartialQualifies
    }),
    resolveActiveTargets({ requestedCountyId, requestedCategoryId }),
    query(`SELECT id, code, name FROM counties WHERE is_active = 1 AND ${countyListWhere} ORDER BY code ASC`, countyListParams),
    query('SELECT id, code, name FROM school_categories WHERE is_active = 1 ORDER BY id ASC'),
    query(
      `SELECT status, COUNT(*) AS cnt
       FROM reports
       WHERE ${reportCountyWhere}
       GROUP BY status`,
      reportParams
    )
  ]);

  const indicators = INDICATOR_META.map((meta) => ({
    code: meta.code,
    label: meta.label,
    ...buildAttainment(metrics.totals[meta.code], targetMap.get(meta.code))
  }));

  // County breakdown array
  const countyMap = new Map(
    counties.map((c) => [
      Number(c.id),
      {
        county_id: Number(c.id),
        county_code: c.code,
        county_name: c.name,
        teachers_initial_trained: 0,
        teachers_review_trained: 0,
        schools_visited: 0,
        teachers_cascaded: 0
      }
    ])
  );

  for (const r of metrics.trainedRows) {
    const entry = countyMap.get(Number(r.county_id));
    if (!entry) continue;
    if (r.event_type === 'initial') entry.teachers_initial_trained += Number(r.qualified_teachers || 0);
    if (r.event_type === 'review') entry.teachers_review_trained += Number(r.qualified_teachers || 0);
  }
  for (const r of metrics.visitByCountyRows) {
    const entry = countyMap.get(Number(r.county_id));
    if (entry) entry.schools_visited = Number(r.unique_schools || 0);
  }
  for (const r of metrics.cascadingByCountyCat) {
    const entry = countyMap.get(Number(r.county_id));
    if (entry) entry.teachers_cascaded += Number(r.unique_recipients || 0);
  }

  // Category breakdown (historical snapshots)
  const catMap = new Map(
    categories.map((cat) => [
      Number(cat.id),
      {
        category_id: Number(cat.id),
        category_code: cat.code,
        category_name: cat.name,
        teachers_initial_trained: 0,
        teachers_review_trained: 0,
        teachers_cascaded: 0
      }
    ])
  );
  for (const r of metrics.trainedRows) {
    const entry = catMap.get(Number(r.school_category_id_snapshot));
    if (!entry) continue;
    if (r.event_type === 'initial') entry.teachers_initial_trained += Number(r.qualified_teachers || 0);
    if (r.event_type === 'review') entry.teachers_review_trained += Number(r.qualified_teachers || 0);
  }
  for (const r of metrics.cascadingByCountyCat) {
    const entry = catMap.get(Number(r.school_category_id_snapshot));
    if (entry) entry.teachers_cascaded += Number(r.unique_recipients || 0);
  }

  const reportPipeline = {
    Draft: 0,
    'Submitted - Pending Approval': 0,
    'Correction Required': 0,
    Resubmitted: 0,
    Approved: 0
  };
  for (const r of reportStatusRows) {
    if (reportPipeline[r.status] !== undefined) {
      reportPipeline[r.status] = Number(r.cnt || 0);
    }
  }

  return {
    mode,
    approved_only: approvedOnly,
    filters: {
      county_id: requestedCountyId,
      school_category_id: requestedCategoryId
    },
    indicators,
    total_school_visits: metrics.totals.total_school_visits,
    by_county: [...countyMap.values()],
    by_category: [...catMap.values()],
    report_pipeline: reportPipeline
  };
}

module.exports = {
  INDICATOR_META,
  buildAttainment,
  getDashboardSummary
};
