const { query, withTransaction } = require('../../config/db');
const { AppError } = require('../../utils/apiResponse');
const { parsePagination } = require('../../utils/dates');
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

const VALID_IMPORT_TYPES = new Set(['schools', 'teachers']);

const TEMPLATES = {
  schools: {
    headers: [
      'county_code',
      'school_category_code',
      'name',
      'institution_code',
      'sub_county',
      'contact_name',
      'contact_phone',
      'contact_email'
    ],
    sampleRows: [
      {
        county_code: 'CTY-01',
        school_category_code: 'primary',
        name: 'Example Primary School',
        institution_code: 'SCH-00001',
        sub_county: 'Westlands',
        contact_name: 'Jane Doe',
        contact_phone: '+254700000001',
        contact_email: 'headteacher@example.org'
      }
    ]
  },
  teachers: {
    headers: [
      'county_code',
      'school_institution_code',
      'school_name',
      'full_name',
      'tsc_number',
      'phone',
      'email',
      'teaching_grades',
      'subject_area'
    ],
    sampleRows: [
      {
        county_code: 'CTY-01',
        school_institution_code: 'SCH-00001',
        school_name: 'Example Primary School',
        full_name: 'John Kamau',
        tsc_number: 'TSC-123456',
        phone: '+254700000002',
        email: 'jkamau@example.org',
        teaching_grades: 'Grade 7-9',
        subject_area: 'Computer Studies'
      }
    ]
  }
};

function getTemplate(importType, format = 'csv') {
  if (!VALID_IMPORT_TYPES.has(importType)) {
    throw new AppError(422, 'INVALID_IMPORT_TYPE', 'importType must be schools or teachers.');
  }
  const tpl = TEMPLATES[importType];
  const fmt = String(format || 'csv').toLowerCase();

  if (fmt === 'xlsx') {
    return {
      filename: `${importType}_import_template.xlsx`,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer: buildXlsxBuffer(tpl.headers, tpl.sampleRows, importType)
    };
  }
  return {
    filename: `${importType}_import_template.csv`,
    contentType: 'text/csv; charset=utf-8',
    buffer: buildCsvBuffer(tpl.headers, tpl.sampleRows)
  };
}

function pickField(values, aliases) {
  for (const key of aliases) {
    if (values[key] !== undefined && String(values[key]).trim() !== '') {
      return String(values[key]).trim();
    }
  }
  return '';
}

async function loadReferenceMaps(conn) {
  const [counties] = await conn.execute('SELECT id, code, name, is_active FROM counties');
  const [categories] = await conn.execute('SELECT id, code, name, is_active FROM school_categories');
  const [schools] = await conn.execute(
    'SELECT id, county_id, school_category_id, institution_code, name, normalized_name, is_active FROM schools'
  );

  const countyByCode = new Map();
  const countyByName = new Map();
  for (const c of counties) {
    countyByCode.set(c.code.toUpperCase(), c);
    countyByName.set(c.name.trim().toLowerCase(), c);
  }

  const categoryByCode = new Map();
  const categoryByName = new Map();
  for (const sc of categories) {
    categoryByCode.set(sc.code.toLowerCase(), sc);
    categoryByName.set(sc.name.trim().toLowerCase(), sc);
  }

  const schoolByCode = new Map();
  const schoolByCountyAndNormName = new Map();
  for (const s of schools) {
    if (s.institution_code) {
      schoolByCode.set(s.institution_code.toUpperCase(), s);
    }
    schoolByCountyAndNormName.set(`${s.county_id}:${s.normalized_name}`, s);
  }

  return {
    countyByCode,
    countyByName,
    categoryByCode,
    categoryByName,
    schoolByCode,
    schoolByCountyAndNormName
  };
}

function resolveCounty(rawValue, refs) {
  if (!rawValue) return null;
  const upper = rawValue.trim().toUpperCase();
  const lower = rawValue.trim().toLowerCase();
  return refs.countyByCode.get(upper) || refs.countyByName.get(lower) || null;
}

function resolveCategory(rawValue, refs) {
  if (!rawValue) return null;
  const lower = rawValue.trim().toLowerCase();
  const slug = lower.replace(/\s+/g, '_');
  return refs.categoryByCode.get(slug) || refs.categoryByName.get(lower) || null;
}

async function processSchoolsRows({ rows, mode, updateExisting, allowedCountyIds, actorUserId, conn }) {
  const refs = await loadReferenceMaps(conn);
  const results = [];
  const seenCodesInFile = new Set();
  const seenNamesInFile = new Set();

  for (const row of rows) {
    const { rowNumber, values } = row;
    try {
      const countyRaw = pickField(values, ['county_code', 'county', 'county_name']);
      const categoryRaw = pickField(values, ['school_category_code', 'school_category', 'category', 'category_code']);
      const nameRaw = pickField(values, ['name', 'school_name']);
      const codeRaw = pickField(values, ['institution_code', 'school_code', 'nemis_code']);
      const subCountyRaw = pickField(values, ['sub_county', 'subcounty']);
      const contactNameRaw = pickField(values, ['contact_name', 'headteacher']);
      const contactPhoneRaw = pickField(values, ['contact_phone', 'phone']);
      const contactEmailRaw = pickField(values, ['contact_email', 'email']);

      const county = resolveCounty(countyRaw, refs);
      if (!county || !county.is_active) {
        results.push({ rowNumber, values, action: 'error', errorMessage: `Unknown or inactive county "${countyRaw || '(blank)'}".`, entityId: null });
        continue;
      }
      if (Array.isArray(allowedCountyIds) && !allowedCountyIds.includes(Number(county.id))) {
        results.push({ rowNumber, values, action: 'error', errorMessage: `Access denied: county "${county.name}" is outside your assigned scope.`, entityId: null });
        continue;
      }

      const category = resolveCategory(categoryRaw, refs);
      if (!category || !category.is_active) {
        results.push({ rowNumber, values, action: 'error', errorMessage: `Unknown or inactive school category "${categoryRaw || '(blank)'}".`, entityId: null });
        continue;
      }

      const name = normalizeOptionalText(nameRaw, { maxLength: 180, fieldName: 'name' });
      const normalizedName = normalizeName(name);
      if (!name || name.length < 2 || !normalizedName) {
        results.push({ rowNumber, values, action: 'error', errorMessage: 'School name is required (min 2 characters).', entityId: null });
        continue;
      }

      const institutionCode = normalizeOptionalCode(codeRaw, { maxLength: 64, fieldName: 'institution_code' });
      const subCounty = normalizeOptionalText(subCountyRaw, { maxLength: 120, fieldName: 'sub_county' });
      const contactName = normalizeOptionalText(contactNameRaw, { maxLength: 150, fieldName: 'contact_name' });
      const contactPhone = normalizeOptionalPhone(contactPhoneRaw, 'contact_phone');
      const contactEmail = normalizeOptionalEmail(contactEmailRaw, 'contact_email');

      if (institutionCode && seenCodesInFile.has(institutionCode)) {
        results.push({ rowNumber, values, action: 'skipped', errorMessage: `Duplicate institution_code "${institutionCode}" within upload file.`, entityId: null });
        continue;
      }
      const nameKey = `${county.id}:${normalizedName}`;
      if (seenNamesInFile.has(nameKey)) {
        results.push({ rowNumber, values, action: 'skipped', errorMessage: `Duplicate school name "${name}" in ${county.name} within upload file.`, entityId: null });
        continue;
      }

      const existingByCode = institutionCode ? refs.schoolByCode.get(institutionCode) : null;
      const existingByName = refs.schoolByCountyAndNormName.get(nameKey) || null;
      const existing = existingByCode || existingByName;

      if (existing) {
        if (existingByCode && Number(existingByCode.county_id) !== Number(county.id)) {
          results.push({
            rowNumber,
            values,
            action: 'error',
            errorMessage: `Institution code "${institutionCode}" already belongs to a school in another county.`,
            entityId: existingByCode.id
          });
          continue;
        }
        if (!updateExisting) {
          results.push({
            rowNumber,
            values,
            action: 'skipped',
            errorMessage: `School already exists (#${existing.id}: ${existing.name}).`,
            entityId: existing.id
          });
          continue;
        }

        if (institutionCode) seenCodesInFile.add(institutionCode);
        seenNamesInFile.add(nameKey);

        if (mode === 'dry_run') {
          results.push({ rowNumber, values, action: 'would_update', errorMessage: null, entityId: existing.id });
          continue;
        }

        await conn.execute(
          `UPDATE schools
           SET school_category_id = ?, institution_code = COALESCE(?, institution_code),
               name = ?, normalized_name = ?,
               sub_county = COALESCE(?, sub_county),
               contact_name = COALESCE(?, contact_name),
               contact_phone = COALESCE(?, contact_phone),
               contact_email = COALESCE(?, contact_email)
           WHERE id = ?`,
          [category.id, institutionCode, name, normalizedName, subCounty, contactName, contactPhone, contactEmail, existing.id]
        );
        results.push({ rowNumber, values, action: 'updated', errorMessage: null, entityId: existing.id });
        continue;
      }

      if (institutionCode) seenCodesInFile.add(institutionCode);
      seenNamesInFile.add(nameKey);

      if (mode === 'dry_run') {
        results.push({ rowNumber, values, action: 'would_create', errorMessage: null, entityId: null });
        continue;
      }

      const [insertRes] = await conn.execute(
        `INSERT INTO schools
         (county_id, school_category_id, institution_code, name, normalized_name,
          sub_county, contact_name, contact_phone, contact_email, is_active, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        [county.id, category.id, institutionCode, name, normalizedName, subCounty, contactName, contactPhone, contactEmail, actorUserId]
      );

      const newSchool = {
        id: insertRes.insertId,
        county_id: county.id,
        school_category_id: category.id,
        institution_code: institutionCode,
        name,
        normalized_name: normalizedName,
        is_active: 1
      };
      if (institutionCode) refs.schoolByCode.set(institutionCode, newSchool);
      refs.schoolByCountyAndNormName.set(nameKey, newSchool);

      results.push({ rowNumber, values, action: 'created', errorMessage: null, entityId: insertRes.insertId });
    } catch (err) {
      results.push({ rowNumber, values, action: 'error', errorMessage: err.message || 'Row validation failed.', entityId: null });
    }
  }

  return results;
}

async function processTeachersRows({ rows, mode, updateExisting, allowedCountyIds, actorUserId, conn }) {
  const refs = await loadReferenceMaps(conn);
  const [existingTeachers] = await conn.execute(
    `SELECT t.id, t.tsc_number, t.normalized_name, t.phone, t.email, t.school_id, s.county_id
     FROM teachers t
     INNER JOIN schools s ON s.id = t.school_id`
  );

  const teacherByTsc = new Map();
  const teacherByEmail = new Map();
  const teacherByPhone = new Map();
  const teacherBySchoolAndName = new Map();

  for (const t of existingTeachers) {
    if (t.tsc_number) teacherByTsc.set(t.tsc_number.toUpperCase(), t);
    if (t.email) teacherByEmail.set(t.email.toLowerCase(), t);
    if (t.phone) teacherByPhone.set(t.phone, t);
    teacherBySchoolAndName.set(`${t.school_id}:${t.normalized_name}`, t);
  }

  const results = [];
  const seenTscInFile = new Set();
  const seenSchoolNameInFile = new Set();

  for (const row of rows) {
    const { rowNumber, values } = row;
    try {
      const fullNameRaw = pickField(values, ['full_name', 'teacher_name', 'name']);
      const tscRaw = pickField(values, ['tsc_number', 'tsc', 'tsc_no']);
      const phoneRaw = pickField(values, ['phone', 'phone_number', 'mobile']);
      const emailRaw = pickField(values, ['email', 'email_address']);
      const gradesRaw = pickField(values, ['teaching_grades', 'grades']);
      const subjectRaw = pickField(values, ['subject_area', 'subject']);
      const schoolCodeRaw = pickField(values, ['school_institution_code', 'institution_code', 'school_code']);
      const schoolNameRaw = pickField(values, ['school_name', 'school']);
      const countyRaw = pickField(values, ['county_code', 'county', 'county_name']);

      const fullName = normalizeOptionalText(fullNameRaw, { maxLength: 150, fieldName: 'full_name' });
      const normalizedName = normalizeName(fullName);
      if (!fullName || fullName.length < 2 || !normalizedName) {
        results.push({ rowNumber, values, action: 'error', errorMessage: 'Teacher full_name is required (min 2 characters).', entityId: null });
        continue;
      }

      const tscNumber = normalizeOptionalCode(tscRaw, { maxLength: 64, fieldName: 'tsc_number' });
      const phone = normalizeOptionalPhone(phoneRaw, 'phone');
      const email = normalizeOptionalEmail(emailRaw, 'email');
      const teachingGrades = normalizeOptionalText(gradesRaw, { maxLength: 120, fieldName: 'teaching_grades' });
      const subjectArea = normalizeOptionalText(subjectRaw, { maxLength: 120, fieldName: 'subject_area' });

      // Resolve school by institution_code first, then by (county + normalized school_name)
      let school = null;
      const normSchoolCode = normalizeOptionalCode(schoolCodeRaw, { maxLength: 64, fieldName: 'school_institution_code' });
      if (normSchoolCode) {
        school = refs.schoolByCode.get(normSchoolCode) || null;
      }
      if (!school && schoolNameRaw) {
        const normSchoolName = normalizeName(schoolNameRaw);
        const county = resolveCounty(countyRaw, refs);
        if (county) {
          school = refs.schoolByCountyAndNormName.get(`${county.id}:${normSchoolName}`) || null;
        } else if (Array.isArray(allowedCountyIds) && allowedCountyIds.length === 1) {
          school = refs.schoolByCountyAndNormName.get(`${allowedCountyIds[0]}:${normSchoolName}`) || null;
        }
      }

      if (!school || !school.is_active) {
        results.push({
          rowNumber,
          values,
          action: 'error',
          errorMessage: `Could not match an active school for code="${schoolCodeRaw || '-'}" / name="${schoolNameRaw || '-'}".`,
          entityId: null
        });
        continue;
      }

      if (Array.isArray(allowedCountyIds) && !allowedCountyIds.includes(Number(school.county_id))) {
        results.push({
          rowNumber,
          values,
          action: 'error',
          errorMessage: `Access denied: school "${school.name}" is outside your assigned county scope.`,
          entityId: null
        });
        continue;
      }

      if (tscNumber && seenTscInFile.has(tscNumber)) {
        results.push({ rowNumber, values, action: 'skipped', errorMessage: `Duplicate TSC number "${tscNumber}" within upload file.`, entityId: null });
        continue;
      }
      const schoolNameKey = `${school.id}:${normalizedName}`;
      if (seenSchoolNameInFile.has(schoolNameKey)) {
        results.push({ rowNumber, values, action: 'skipped', errorMessage: `Duplicate teacher "${fullName}" in "${school.name}" within upload file.`, entityId: null });
        continue;
      }

      const existingByTsc = tscNumber ? teacherByTsc.get(tscNumber) : null;
      const existingByFallback =
        (email && teacherByEmail.get(email)) ||
        (phone && teacherByPhone.get(phone)) ||
        teacherBySchoolAndName.get(schoolNameKey) ||
        null;
      const existing = existingByTsc || existingByFallback;

      if (existing) {
        if (Array.isArray(allowedCountyIds) && !allowedCountyIds.includes(Number(existing.county_id))) {
          results.push({
            rowNumber,
            values,
            action: 'error',
            errorMessage: 'Matched teacher record belongs to another county outside your scope.',
            entityId: existing.id
          });
          continue;
        }
        if (!updateExisting) {
          results.push({
            rowNumber,
            values,
            action: 'skipped',
            errorMessage: `Teacher already exists (#${existing.id}).`,
            entityId: existing.id
          });
          continue;
        }

        if (tscNumber) seenTscInFile.add(tscNumber);
        seenSchoolNameInFile.add(schoolNameKey);

        if (mode === 'dry_run') {
          results.push({ rowNumber, values, action: 'would_update', errorMessage: null, entityId: existing.id });
          continue;
        }

        await conn.execute(
          `UPDATE teachers
           SET tsc_number = COALESCE(?, tsc_number),
               full_name = ?, normalized_name = ?,
               phone = COALESCE(?, phone),
               email = COALESCE(?, email),
               school_id = ?, school_category_id = ?,
               teaching_grades = COALESCE(?, teaching_grades),
               subject_area = COALESCE(?, subject_area)
           WHERE id = ?`,
          [tscNumber, fullName, normalizedName, phone, email, school.id, school.school_category_id, teachingGrades, subjectArea, existing.id]
        );
        results.push({ rowNumber, values, action: 'updated', errorMessage: null, entityId: existing.id });
        continue;
      }

      if (tscNumber) seenTscInFile.add(tscNumber);
      seenSchoolNameInFile.add(schoolNameKey);

      if (mode === 'dry_run') {
        results.push({ rowNumber, values, action: 'would_create', errorMessage: null, entityId: null });
        continue;
      }

      const [insertRes] = await conn.execute(
        `INSERT INTO teachers
         (tsc_number, full_name, normalized_name, phone, email, school_id, school_category_id,
          teaching_grades, subject_area, is_active, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        [tscNumber, fullName, normalizedName, phone, email, school.id, school.school_category_id, teachingGrades, subjectArea, actorUserId]
      );

      const newTeacher = {
        id: insertRes.insertId,
        tsc_number: tscNumber,
        normalized_name: normalizedName,
        phone,
        email,
        school_id: school.id,
        county_id: school.county_id
      };
      if (tscNumber) teacherByTsc.set(tscNumber, newTeacher);
      if (email) teacherByEmail.set(email, newTeacher);
      if (phone) teacherByPhone.set(phone, newTeacher);
      teacherBySchoolAndName.set(schoolNameKey, newTeacher);

      results.push({ rowNumber, values, action: 'created', errorMessage: null, entityId: insertRes.insertId });
    } catch (err) {
      results.push({ rowNumber, values, action: 'error', errorMessage: err.message || 'Row validation failed.', entityId: null });
    }
  }

  return results;
}

async function runImport({
  importType,
  file,
  mode = 'dry_run',
  updateExisting = false,
  actorUserId,
  allowedCountyIds = null,
  ipAddress
}) {
  if (!VALID_IMPORT_TYPES.has(importType)) {
    throw new AppError(422, 'INVALID_IMPORT_TYPE', 'importType must be schools or teachers.');
  }
  const normalizedMode = mode === 'commit' ? 'commit' : 'dry_run';
  const shouldUpdateExisting = updateExisting === true || updateExisting === 'true' || updateExisting === '1';

  const parsed = parseSpreadsheetUpload(file);

  return withTransaction(async (conn) => {
    const [impRes] = await conn.execute(
      `INSERT INTO imports
       (import_type, mode, original_filename, status, total_rows, uploaded_by)
       VALUES (?, ?, ?, 'pending', ?, ?)`,
      [importType, normalizedMode, file.originalName, parsed.rows.length, actorUserId]
    );
    const importId = impRes.insertId;

    const rowResults =
      importType === 'schools'
        ? await processSchoolsRows({
            rows: parsed.rows,
            mode: normalizedMode,
            updateExisting: shouldUpdateExisting,
            allowedCountyIds,
            actorUserId,
            conn
          })
        : await processTeachersRows({
            rows: parsed.rows,
            mode: normalizedMode,
            updateExisting: shouldUpdateExisting,
            allowedCountyIds,
            actorUserId,
            conn
          });

    let createdCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    let errorCount = 0;

    for (const r of rowResults) {
      if (r.action === 'created' || r.action === 'would_create') createdCount += 1;
      else if (r.action === 'updated' || r.action === 'would_update') updatedCount += 1;
      else if (r.action === 'skipped') skippedCount += 1;
      else if (r.action === 'error') errorCount += 1;

      await conn.execute(
        `INSERT INTO import_rows (import_id, row_number, raw_json, action, error_message, entity_id)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          importId,
          r.rowNumber,
          JSON.stringify(r.values),
          r.action,
          r.errorMessage ? String(r.errorMessage).slice(0, 500) : null,
          r.entityId || null
        ]
      );
    }

    const status =
      errorCount > 0 && createdCount === 0 && updatedCount === 0
        ? 'failed'
        : errorCount > 0
          ? 'completed_with_errors'
          : 'completed';

    await conn.execute(
      `UPDATE imports
       SET status = ?, created_count = ?, updated_count = ?, skipped_count = ?, error_count = ?
       WHERE id = ?`,
      [status, createdCount, updatedCount, skippedCount, errorCount, importId]
    );

    await recordAudit({
      actorUserId,
      action: normalizedMode === 'commit' ? 'import.committed' : 'import.dry_run',
      entityType: 'import',
      entityId: importId,
      summary: {
        import_type: importType,
        mode: normalizedMode,
        filename: file.originalName,
        total_rows: parsed.rows.length,
        created_count: createdCount,
        updated_count: updatedCount,
        skipped_count: skippedCount,
        error_count: errorCount
      },
      ipAddress,
      conn
    });

    return {
      id: importId,
      import_type: importType,
      mode: normalizedMode,
      original_filename: file.originalName,
      status,
      total_rows: parsed.rows.length,
      created_count: createdCount,
      updated_count: updatedCount,
      skipped_count: skippedCount,
      error_count: errorCount,
      rows: rowResults
    };
  });
}

async function listImports({ queryParams = {}, actorUserId, isGlobalScope = false } = {}) {
  const { page, limit, offset } = parsePagination(queryParams);
  const where = ['1=1'];
  const params = [];

  if (!isGlobalScope) {
    where.push('i.uploaded_by = ?');
    params.push(actorUserId);
  }
  if (queryParams.import_type && VALID_IMPORT_TYPES.has(queryParams.import_type)) {
    where.push('i.import_type = ?');
    params.push(queryParams.import_type);
  }

  const whereSql = where.join(' AND ');
  const countRows = await query(`SELECT COUNT(*) AS total FROM imports i WHERE ${whereSql}`, params);
  const total = Number(countRows[0]?.total || 0);

  const items = await query(
    `SELECT i.id, i.import_type, i.mode, i.original_filename, i.status,
            i.total_rows, i.created_count, i.updated_count, i.skipped_count, i.error_count,
            i.uploaded_by, u.full_name AS uploaded_by_name, i.created_at
     FROM imports i
     INNER JOIN users u ON u.id = i.uploaded_by
     WHERE ${whereSql}
     ORDER BY i.id DESC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  return { items, meta: { page, limit, total } };
}

async function getImportById(importId, { actorUserId, isGlobalScope = false, actionFilter = '' } = {}) {
  const rows = await query(
    `SELECT i.id, i.import_type, i.mode, i.original_filename, i.status,
            i.total_rows, i.created_count, i.updated_count, i.skipped_count, i.error_count,
            i.uploaded_by, u.full_name AS uploaded_by_name, i.created_at
     FROM imports i
     INNER JOIN users u ON u.id = i.uploaded_by
     WHERE i.id = ?
     LIMIT 1`,
    [importId]
  );
  const batch = rows[0];
  if (!batch) {
    throw new AppError(404, 'IMPORT_NOT_FOUND', 'Import batch not found.');
  }
  if (!isGlobalScope && Number(batch.uploaded_by) !== Number(actorUserId)) {
    throw new AppError(403, 'FORBIDDEN', 'You can only inspect your own import batches.');
  }

  const rowWhere = ['import_id = ?'];
  const rowParams = [importId];
  if (actionFilter && ['created', 'updated', 'skipped', 'error', 'would_create', 'would_update'].includes(actionFilter)) {
    rowWhere.push('action = ?');
    rowParams.push(actionFilter);
  }

  const rowItems = await query(
    `SELECT id, row_number, raw_json, action, error_message, entity_id
     FROM import_rows
     WHERE ${rowWhere.join(' AND ')}
     ORDER BY row_number ASC
     LIMIT 500`,
    rowParams
  );

  return { ...batch, rows: rowItems };
}

module.exports = {
  getTemplate,
  runImport,
  listImports,
  getImportById
};
