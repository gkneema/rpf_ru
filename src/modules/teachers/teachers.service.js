const { query, withTransaction } = require('../../config/db');
const { AppError } = require('../../utils/apiResponse');
const { parsePagination } = require('../../utils/dates');
const { parsePositiveInt } = require('../../middleware/validate');
const {
  normalizeOptionalCode,
  normalizeOptionalText,
  normalizeName,
  normalizeOptionalEmail,
  normalizeOptionalPhone,
  computeNameSimilarity
} = require('../../utils/normalize');
const { recordAudit } = require('../audit/audit.service');

function assertCountyAllowed(allowedCountyIds, countyId) {
  if (Array.isArray(allowedCountyIds) && !allowedCountyIds.includes(Number(countyId))) {
    throw new AppError(403, 'SCOPE_FORBIDDEN', 'Access denied for the requested county.');
  }
}

const TEACHER_BASE_SELECT = `
  SELECT t.id, t.tsc_number, t.full_name, t.normalized_name, t.phone, t.email,
         t.school_id, s.name AS school_name, s.institution_code AS school_code,
         s.county_id, c.code AS county_code, c.name AS county_name,
         t.school_category_id, sc.code AS school_category_code, sc.name AS school_category_name,
         t.teaching_grades, t.subject_area, t.is_active,
         t.created_by, t.created_at, t.updated_at
  FROM teachers t
  INNER JOIN schools s ON s.id = t.school_id
  INNER JOIN counties c ON c.id = s.county_id
  INNER JOIN school_categories sc ON sc.id = t.school_category_id
`;

/**
 * Screens for duplicate teachers (FR-011, Phase 0 Sec. 1 #8):
 * 1. Exact normalized tsc_number globally (hard block)
 * 2. Fallback screening: exact email, exact phone, and same-school exact/similar normalized_name
 */
async function screenPotentialDuplicates({
  tscNumber = null,
  fullName = '',
  phone = null,
  email = null,
  schoolId = null,
  excludeTeacherId = null,
  conn = null
}) {
  const exec = conn
    ? async (sql, params) => {
        const [rows] = await conn.execute(sql, params);
        return rows;
      }
    : query;

  const normTsc = normalizeOptionalCode(tscNumber, { maxLength: 64, fieldName: 'tsc_number' });
  const normName = normalizeName(fullName);
  const normPhone = normalizeOptionalPhone(phone, 'phone');
  const normEmail = normalizeOptionalEmail(email, 'email');
  const matches = [];
  const seenIds = new Set();

  function addMatch(row, matchType, similarity, blocking) {
    if (seenIds.has(row.id)) return;
    seenIds.add(row.id);
    matches.push({
      id: row.id,
      tsc_number: row.tsc_number,
      full_name: row.full_name,
      phone: row.phone,
      email: row.email,
      school_id: row.school_id,
      school_name: row.school_name,
      county_id: row.county_id,
      county_name: row.county_name,
      is_active: row.is_active,
      match_type: matchType,
      similarity,
      blocking
    });
  }

  // 1. Exact TSC number (hard block globally)
  if (normTsc) {
    const params = [normTsc];
    let sql = `${TEACHER_BASE_SELECT} WHERE t.tsc_number = ?`;
    if (excludeTeacherId) {
      sql += ' AND t.id <> ?';
      params.push(excludeTeacherId);
    }
    sql += ' LIMIT 5';
    const rows = await exec(sql, params);
    for (const row of rows) {
      addMatch(row, 'exact_tsc_number', 1, true);
    }
  }

  // 2. Fallback: exact email
  if (normEmail) {
    const params = [normEmail];
    let sql = `${TEACHER_BASE_SELECT} WHERE t.email = ?`;
    if (excludeTeacherId) {
      sql += ' AND t.id <> ?';
      params.push(excludeTeacherId);
    }
    sql += ' LIMIT 5';
    const rows = await exec(sql, params);
    for (const row of rows) {
      addMatch(row, 'exact_email', 1, true);
    }
  }

  // 3. Fallback: exact phone
  if (normPhone) {
    const params = [normPhone];
    let sql = `${TEACHER_BASE_SELECT} WHERE t.phone = ?`;
    if (excludeTeacherId) {
      sql += ' AND t.id <> ?';
      params.push(excludeTeacherId);
    }
    sql += ' LIMIT 5';
    const rows = await exec(sql, params);
    for (const row of rows) {
      addMatch(row, 'exact_phone', 1, true);
    }
  }

  // 4. Fallback: same-school exact or similar normalized_name
  if (schoolId && normName) {
    const params = [schoolId];
    let sql = `${TEACHER_BASE_SELECT} WHERE t.school_id = ?`;
    if (excludeTeacherId) {
      sql += ' AND t.id <> ?';
      params.push(excludeTeacherId);
    }
    const rows = await exec(sql, params);
    for (const row of rows) {
      if (seenIds.has(row.id)) continue;
      if (row.normalized_name === normName) {
        addMatch(row, 'exact_name_in_school', 1, true);
      } else {
        const score = computeNameSimilarity(normName, row.normalized_name);
        if (score >= 0.72) {
          addMatch(row, 'similar_name_in_school', Number(score.toFixed(2)), false);
        }
      }
    }
  }

  matches.sort((a, b) => Number(b.blocking) - Number(a.blocking) || b.similarity - a.similarity);
  return {
    tsc_number: normTsc,
    normalized_name: normName,
    phone: normPhone,
    email: normEmail,
    has_blocking_match: matches.some((m) => m.blocking),
    has_tsc_conflict: matches.some((m) => m.match_type === 'exact_tsc_number'),
    has_potential_duplicates: matches.length > 0,
    matches
  };
}

async function listTeachers({ queryParams = {}, allowedCountyIds = null } = {}) {
  const { page, limit, offset } = parsePagination(queryParams);
  const where = ['1=1'];
  const params = [];

  const includeInactive = queryParams.includeInactive === 'true' || queryParams.includeInactive === '1';
  if (!includeInactive) {
    where.push('t.is_active = 1');
  }

  if (queryParams.county_id !== undefined && queryParams.county_id !== '') {
    const reqCountyId = parsePositiveInt(queryParams.county_id, 'county_id');
    assertCountyAllowed(allowedCountyIds, reqCountyId);
    where.push('s.county_id = ?');
    params.push(reqCountyId);
  } else if (Array.isArray(allowedCountyIds)) {
    if (allowedCountyIds.length === 0) {
      return { items: [], meta: { page, limit, total: 0 } };
    }
    const placeholders = allowedCountyIds.map(() => '?').join(',');
    where.push(`s.county_id IN (${placeholders})`);
    params.push(...allowedCountyIds);
  }

  if (queryParams.school_id !== undefined && queryParams.school_id !== '') {
    const reqSchoolId = parsePositiveInt(queryParams.school_id, 'school_id');
    if (Array.isArray(allowedCountyIds)) {
      const schoolRows = await query('SELECT county_id FROM schools WHERE id = ? LIMIT 1', [reqSchoolId]);
      if (schoolRows[0]) {
        assertCountyAllowed(allowedCountyIds, schoolRows[0].county_id);
      }
    }
    where.push('t.school_id = ?');
    params.push(reqSchoolId);
  }

  if (queryParams.school_category_id !== undefined && queryParams.school_category_id !== '') {
    const catId = parsePositiveInt(queryParams.school_category_id, 'school_category_id');
    where.push('t.school_category_id = ?');
    params.push(catId);
  }

  if (queryParams.search && String(queryParams.search).trim()) {
    const rawTerm = String(queryParams.search).trim();
    const normTerm = normalizeName(rawTerm);
    where.push(
      '(t.full_name LIKE ? OR t.normalized_name LIKE ? OR t.tsc_number LIKE ? OR t.phone LIKE ? OR t.email LIKE ? OR s.name LIKE ?)'
    );
    params.push(
      `%${rawTerm}%`,
      `%${normTerm || rawTerm}%`,
      `%${rawTerm.toUpperCase()}%`,
      `%${rawTerm}%`,
      `%${rawTerm.toLowerCase()}%`,
      `%${rawTerm}%`
    );
  }

  const whereSql = where.join(' AND ');
  const countRows = await query(
    `SELECT COUNT(*) AS total
     FROM teachers t
     INNER JOIN schools s ON s.id = t.school_id
     WHERE ${whereSql}`,
    params
  );
  const total = Number(countRows[0]?.total || 0);

  const items = await query(
    `${TEACHER_BASE_SELECT}
     WHERE ${whereSql}
     ORDER BY t.is_active DESC, c.code ASC, s.name ASC, t.full_name ASC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  return { items, meta: { page, limit, total } };
}

async function getTeacherById(teacherId, { allowedCountyIds = null } = {}) {
  const rows = await query(`${TEACHER_BASE_SELECT} WHERE t.id = ? LIMIT 1`, [teacherId]);
  const teacher = rows[0];
  if (!teacher) {
    throw new AppError(404, 'TEACHER_NOT_FOUND', 'Teacher not found.');
  }
  assertCountyAllowed(allowedCountyIds, teacher.county_id);
  return teacher;
}

async function createTeacher({ data, actorUserId, allowedCountyIds = null, ipAddress }) {
  const schoolId = parsePositiveInt(data.school_id, 'school_id');
  const fullName = normalizeOptionalText(data.full_name, { maxLength: 150, fieldName: 'full_name' });
  const normalizedName = normalizeName(fullName);
  if (!fullName || fullName.length < 2 || !normalizedName) {
    throw new AppError(422, 'INVALID_TEACHER_NAME', 'Teacher full_name must contain at least 2 alphanumeric characters.');
  }

  const tscNumber = normalizeOptionalCode(data.tsc_number, { maxLength: 64, fieldName: 'tsc_number' });
  const phone = normalizeOptionalPhone(data.phone, 'phone');
  const email = normalizeOptionalEmail(data.email, 'email');
  const teachingGrades = normalizeOptionalText(data.teaching_grades, { maxLength: 120, fieldName: 'teaching_grades' });
  const subjectArea = normalizeOptionalText(data.subject_area, { maxLength: 120, fieldName: 'subject_area' });
  const confirmDuplicate = data.confirm_duplicate === true || data.confirm_duplicate === 'true';

  const explicitCategoryId =
    data.school_category_id !== undefined && data.school_category_id !== null && String(data.school_category_id).trim() !== ''
      ? parsePositiveInt(data.school_category_id, 'school_category_id')
      : null;

  return withTransaction(async (conn) => {
    const [schoolRows] = await conn.execute(
      'SELECT id, county_id, school_category_id, name, is_active FROM schools WHERE id = ? LIMIT 1',
      [schoolId]
    );
    const school = schoolRows[0];
    if (!school) {
      throw new AppError(422, 'INVALID_SCHOOL', 'Specified school_id does not exist.');
    }
    assertCountyAllowed(allowedCountyIds, school.county_id);
    if (!school.is_active) {
      throw new AppError(409, 'SCHOOL_INACTIVE', 'Cannot register a teacher under an inactive school.');
    }

    const schoolCategoryId = explicitCategoryId || school.school_category_id;
    if (explicitCategoryId) {
      const [catRows] = await conn.execute(
        'SELECT id, is_active FROM school_categories WHERE id = ? LIMIT 1',
        [explicitCategoryId]
      );
      if (!catRows[0] || !catRows[0].is_active) {
        throw new AppError(422, 'INVALID_SCHOOL_CATEGORY', 'Specified school_category_id must exist and be active.');
      }
    }

    const screening = await screenPotentialDuplicates({
      tscNumber,
      fullName,
      phone,
      email,
      schoolId,
      conn
    });

    const tscConflicts = screening.matches.filter((m) => m.match_type === 'exact_tsc_number');
    if (tscConflicts.length > 0) {
      throw new AppError(
        409,
        'DUPLICATE_TSC_NUMBER',
        `A teacher with TSC number "${tscNumber}" already exists.`,
        tscConflicts
      );
    }

    const fallbackBlocks = screening.matches.filter(
      (m) => m.blocking && m.match_type !== 'exact_tsc_number'
    );
    if (fallbackBlocks.length > 0 && !confirmDuplicate) {
      throw new AppError(
        409,
        'POTENTIAL_DUPLICATE_TEACHER',
        'A potential duplicate teacher matching name, phone, or email already exists. Review matches or confirm registration.',
        fallbackBlocks
      );
    }

    const [insertRes] = await conn.execute(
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
        schoolId,
        schoolCategoryId,
        teachingGrades,
        subjectArea,
        actorUserId
      ]
    );

    await recordAudit({
      actorUserId,
      action: 'teacher.created',
      entityType: 'teacher',
      entityId: insertRes.insertId,
      summary: {
        school_id: schoolId,
        county_id: school.county_id,
        school_category_id: schoolCategoryId,
        tsc_number: tscNumber,
        full_name: fullName,
        confirm_duplicate: confirmDuplicate
      },
      ipAddress,
      conn
    });

    return {
      id: insertRes.insertId,
      tsc_number: tscNumber,
      full_name: fullName,
      normalized_name: normalizedName,
      phone,
      email,
      school_id: schoolId,
      county_id: school.county_id,
      school_category_id: schoolCategoryId,
      teaching_grades: teachingGrades,
      subject_area: subjectArea,
      is_active: 1
    };
  });
}

async function updateTeacher({ teacherId, data, actorUserId, allowedCountyIds = null, ipAddress }) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      `SELECT t.id, t.tsc_number, t.full_name, t.normalized_name, t.phone, t.email,
              t.school_id, s.county_id, t.school_category_id, t.teaching_grades, t.subject_area, t.is_active
       FROM teachers t
       INNER JOIN schools s ON s.id = t.school_id
       WHERE t.id = ?
       LIMIT 1 FOR UPDATE`,
      [teacherId]
    );
    const current = rows[0];
    if (!current) {
      throw new AppError(404, 'TEACHER_NOT_FOUND', 'Teacher not found.');
    }
    assertCountyAllowed(allowedCountyIds, current.county_id);

    const nextSchoolId =
      data.school_id !== undefined ? parsePositiveInt(data.school_id, 'school_id') : current.school_id;

    let nextCountyId = current.county_id;
    let targetSchoolCategoryId = current.school_category_id;

    if (nextSchoolId !== current.school_id) {
      const [schoolRows] = await conn.execute(
        'SELECT id, county_id, school_category_id, is_active FROM schools WHERE id = ? LIMIT 1',
        [nextSchoolId]
      );
      const nextSchool = schoolRows[0];
      if (!nextSchool || !nextSchool.is_active) {
        throw new AppError(422, 'INVALID_SCHOOL', 'Target school must exist and be active.');
      }
      assertCountyAllowed(allowedCountyIds, nextSchool.county_id);
      nextCountyId = nextSchool.county_id;
      targetSchoolCategoryId = nextSchool.school_category_id;
    }

    const nextCategoryId =
      data.school_category_id !== undefined && data.school_category_id !== null && String(data.school_category_id).trim() !== ''
        ? parsePositiveInt(data.school_category_id, 'school_category_id')
        : targetSchoolCategoryId;

    if (nextCategoryId !== current.school_category_id && data.school_category_id !== undefined) {
      const [catRows] = await conn.execute(
        'SELECT id, is_active FROM school_categories WHERE id = ? LIMIT 1',
        [nextCategoryId]
      );
      if (!catRows[0] || !catRows[0].is_active) {
        throw new AppError(422, 'INVALID_SCHOOL_CATEGORY', 'Target school category must exist and be active.');
      }
    }

    const nextFullName =
      data.full_name !== undefined
        ? normalizeOptionalText(data.full_name, { maxLength: 150, fieldName: 'full_name' })
        : current.full_name;
    const nextNormalizedName = normalizeName(nextFullName);
    if (!nextFullName || nextFullName.length < 2 || !nextNormalizedName) {
      throw new AppError(422, 'INVALID_TEACHER_NAME', 'Teacher full_name must contain at least 2 alphanumeric characters.');
    }

    const nextTsc =
      data.tsc_number !== undefined
        ? normalizeOptionalCode(data.tsc_number, { maxLength: 64, fieldName: 'tsc_number' })
        : current.tsc_number;
    const nextPhone =
      data.phone !== undefined ? normalizeOptionalPhone(data.phone, 'phone') : current.phone;
    const nextEmail =
      data.email !== undefined ? normalizeOptionalEmail(data.email, 'email') : current.email;
    const nextGrades =
      data.teaching_grades !== undefined
        ? normalizeOptionalText(data.teaching_grades, { maxLength: 120, fieldName: 'teaching_grades' })
        : current.teaching_grades;
    const nextSubject =
      data.subject_area !== undefined
        ? normalizeOptionalText(data.subject_area, { maxLength: 120, fieldName: 'subject_area' })
        : current.subject_area;
    const nextActive = data.is_active !== undefined ? (data.is_active ? 1 : 0) : current.is_active;
    const confirmDuplicate = data.confirm_duplicate === true || data.confirm_duplicate === 'true';

    const screening = await screenPotentialDuplicates({
      tscNumber: nextTsc,
      fullName: nextFullName,
      phone: nextPhone,
      email: nextEmail,
      schoolId: nextSchoolId,
      excludeTeacherId: teacherId,
      conn
    });

    const tscConflicts = screening.matches.filter((m) => m.match_type === 'exact_tsc_number');
    if (tscConflicts.length > 0) {
      throw new AppError(
        409,
        'DUPLICATE_TSC_NUMBER',
        `Another teacher already uses TSC number "${nextTsc}".`,
        tscConflicts
      );
    }

    const identityChanged =
      nextNormalizedName !== current.normalized_name ||
      nextPhone !== current.phone ||
      nextEmail !== current.email ||
      nextSchoolId !== current.school_id;

    const fallbackBlocks = screening.matches.filter(
      (m) => m.blocking && m.match_type !== 'exact_tsc_number'
    );
    if (identityChanged && fallbackBlocks.length > 0 && !confirmDuplicate) {
      throw new AppError(
        409,
        'POTENTIAL_DUPLICATE_TEACHER',
        'Updated details match an existing teacher record. Review matches or confirm update.',
        fallbackBlocks
      );
    }

    await conn.execute(
      `UPDATE teachers
       SET tsc_number = ?, full_name = ?, normalized_name = ?, phone = ?, email = ?,
           school_id = ?, school_category_id = ?, teaching_grades = ?, subject_area = ?, is_active = ?
       WHERE id = ?`,
      [
        nextTsc,
        nextFullName,
        nextNormalizedName,
        nextPhone,
        nextEmail,
        nextSchoolId,
        nextCategoryId,
        nextGrades,
        nextSubject,
        nextActive,
        teacherId
      ]
    );

    const action =
      nextActive === 0 && current.is_active === 1
        ? 'teacher.deactivated'
        : nextSchoolId !== current.school_id
          ? 'teacher.transferred'
          : 'teacher.updated';

    await recordAudit({
      actorUserId,
      action,
      entityType: 'teacher',
      entityId: teacherId,
      summary: {
        before: {
          school_id: current.school_id,
          school_category_id: current.school_category_id,
          tsc_number: current.tsc_number,
          full_name: current.full_name,
          is_active: current.is_active
        },
        after: {
          school_id: nextSchoolId,
          school_category_id: nextCategoryId,
          tsc_number: nextTsc,
          full_name: nextFullName,
          is_active: nextActive
        }
      },
      ipAddress,
      conn
    });

    return {
      id: Number(teacherId),
      tsc_number: nextTsc,
      full_name: nextFullName,
      normalized_name: nextNormalizedName,
      phone: nextPhone,
      email: nextEmail,
      school_id: nextSchoolId,
      county_id: nextCountyId,
      school_category_id: nextCategoryId,
      teaching_grades: nextGrades,
      subject_area: nextSubject,
      is_active: nextActive
    };
  });
}

module.exports = {
  screenPotentialDuplicates,
  listTeachers,
  getTeacherById,
  createTeacher,
  updateTeacher
};
