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

/**
 * Screens for exact institution_code matches (global) and exact/similar normalized name matches
 * within the same county (FR-007, FR-008).
 */
async function screenPotentialDuplicates({
  countyId,
  name,
  institutionCode = null,
  excludeSchoolId = null,
  conn = null
}) {
  const exec = conn
    ? async (sql, params) => {
        const [rows] = await conn.execute(sql, params);
        return rows;
      }
    : query;

  const normCode = normalizeOptionalCode(institutionCode, { maxLength: 64, fieldName: 'institution_code' });
  const normName = normalizeName(name);
  const matches = [];
  const seenIds = new Set();

  if (normCode) {
    const codeParams = [normCode];
    let codeSql = `SELECT s.id, s.county_id, c.code AS county_code, c.name AS county_name,
                          s.school_category_id, sc.name AS school_category_name,
                          s.institution_code, s.name, s.normalized_name, s.sub_county, s.is_active
                   FROM schools s
                   INNER JOIN counties c ON c.id = s.county_id
                   INNER JOIN school_categories sc ON sc.id = s.school_category_id
                   WHERE s.institution_code = ?`;
    if (excludeSchoolId) {
      codeSql += ' AND s.id <> ?';
      codeParams.push(excludeSchoolId);
    }
    codeSql += ' LIMIT 5';
    const codeRows = await exec(codeSql, codeParams);
    for (const row of codeRows) {
      seenIds.add(row.id);
      matches.push({
        ...row,
        match_type: 'exact_institution_code',
        similarity: 1,
        blocking: true
      });
    }
  }

  if (countyId && normName) {
    const countyParams = [countyId];
    let countySql = `SELECT s.id, s.county_id, c.code AS county_code, c.name AS county_name,
                            s.school_category_id, sc.name AS school_category_name,
                            s.institution_code, s.name, s.normalized_name, s.sub_county, s.is_active
                     FROM schools s
                     INNER JOIN counties c ON c.id = s.county_id
                     INNER JOIN school_categories sc ON sc.id = s.school_category_id
                     WHERE s.county_id = ?`;
    if (excludeSchoolId) {
      countySql += ' AND s.id <> ?';
      countyParams.push(excludeSchoolId);
    }
    const countySchools = await exec(countySql, countyParams);
    for (const row of countySchools) {
      if (seenIds.has(row.id)) continue;
      if (row.normalized_name === normName) {
        seenIds.add(row.id);
        matches.push({
          ...row,
          match_type: 'exact_name_in_county',
          similarity: 1,
          blocking: true
        });
      } else {
        const score = computeNameSimilarity(normName, row.normalized_name);
        if (score >= 0.72) {
          seenIds.add(row.id);
          matches.push({
            ...row,
            match_type: 'similar_name_in_county',
            similarity: Number(score.toFixed(2)),
            blocking: false
          });
        }
      }
    }
  }

  matches.sort((a, b) => Number(b.blocking) - Number(a.blocking) || b.similarity - a.similarity);
  return {
    normalized_name: normName,
    institution_code: normCode,
    has_blocking_match: matches.some((m) => m.blocking),
    has_potential_duplicates: matches.length > 0,
    matches
  };
}

async function listSchools({ queryParams = {}, allowedCountyIds = null } = {}) {
  const { page, limit, offset } = parsePagination(queryParams);
  const where = ['1=1'];
  const params = [];

  const includeInactive = queryParams.includeInactive === 'true' || queryParams.includeInactive === '1';
  if (!includeInactive) {
    where.push('s.is_active = 1');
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

  if (queryParams.school_category_id !== undefined && queryParams.school_category_id !== '') {
    const catId = parsePositiveInt(queryParams.school_category_id, 'school_category_id');
    where.push('s.school_category_id = ?');
    params.push(catId);
  }

  if (queryParams.search && String(queryParams.search).trim()) {
    const rawTerm = String(queryParams.search).trim();
    const normTerm = normalizeName(rawTerm);
    where.push('(s.name LIKE ? OR s.normalized_name LIKE ? OR s.institution_code LIKE ? OR s.sub_county LIKE ?)');
    params.push(`%${rawTerm}%`, `%${normTerm || rawTerm}%`, `%${rawTerm.toUpperCase()}%`, `%${rawTerm}%`);
  }

  const whereSql = where.join(' AND ');
  const countRows = await query(`SELECT COUNT(*) AS total FROM schools s WHERE ${whereSql}`, params);
  const total = Number(countRows[0]?.total || 0);

  const items = await query(
    `SELECT s.id, s.county_id, c.code AS county_code, c.name AS county_name,
            s.school_category_id, sc.code AS school_category_code, sc.name AS school_category_name,
            s.institution_code, s.name, s.normalized_name, s.sub_county,
            s.contact_name, s.contact_phone, s.contact_email,
            s.is_active, s.created_by, s.created_at, s.updated_at
     FROM schools s
     INNER JOIN counties c ON c.id = s.county_id
     INNER JOIN school_categories sc ON sc.id = s.school_category_id
     WHERE ${whereSql}
     ORDER BY s.is_active DESC, c.code ASC, s.name ASC
     LIMIT ? OFFSET ?`,
    [...params, limit, offset]
  );

  return { items, meta: { page, limit, total } };
}

async function getSchoolById(schoolId, { allowedCountyIds = null } = {}) {
  const rows = await query(
    `SELECT s.id, s.county_id, c.code AS county_code, c.name AS county_name,
            s.school_category_id, sc.code AS school_category_code, sc.name AS school_category_name,
            s.institution_code, s.name, s.normalized_name, s.sub_county,
            s.contact_name, s.contact_phone, s.contact_email,
            s.is_active, s.created_by, s.created_at, s.updated_at
     FROM schools s
     INNER JOIN counties c ON c.id = s.county_id
     INNER JOIN school_categories sc ON sc.id = s.school_category_id
     WHERE s.id = ?
     LIMIT 1`,
    [schoolId]
  );
  const school = rows[0];
  if (!school) {
    throw new AppError(404, 'SCHOOL_NOT_FOUND', 'School not found.');
  }
  assertCountyAllowed(allowedCountyIds, school.county_id);
  return school;
}

async function createSchool({ data, actorUserId, allowedCountyIds = null, ipAddress }) {
  const countyId = parsePositiveInt(data.county_id, 'county_id');
  const categoryId = parsePositiveInt(data.school_category_id, 'school_category_id');
  assertCountyAllowed(allowedCountyIds, countyId);

  const name = normalizeOptionalText(data.name, { maxLength: 180, fieldName: 'name' });
  const normalizedName = normalizeName(name);
  if (!name || name.length < 2 || !normalizedName) {
    throw new AppError(422, 'INVALID_SCHOOL_NAME', 'School name must contain at least 2 alphanumeric characters.');
  }

  const institutionCode = normalizeOptionalCode(data.institution_code, { maxLength: 64, fieldName: 'institution_code' });
  const subCounty = normalizeOptionalText(data.sub_county, { maxLength: 120, fieldName: 'sub_county' });
  const contactName = normalizeOptionalText(data.contact_name, { maxLength: 150, fieldName: 'contact_name' });
  const contactPhone = normalizeOptionalPhone(data.contact_phone, 'contact_phone');
  const contactEmail = normalizeOptionalEmail(data.contact_email, 'contact_email');
  const confirmDuplicate = data.confirm_duplicate === true || data.confirm_duplicate === 'true';

  return withTransaction(async (conn) => {
    const [countyRows] = await conn.execute(
      'SELECT id, code, name, is_active FROM counties WHERE id = ? LIMIT 1',
      [countyId]
    );
    if (!countyRows[0]) {
      throw new AppError(422, 'INVALID_COUNTY', 'Specified county_id does not exist.');
    }
    if (!countyRows[0].is_active) {
      throw new AppError(409, 'COUNTY_INACTIVE', 'Cannot register a school under an inactive county.');
    }

    const [catRows] = await conn.execute(
      'SELECT id, name, is_active FROM school_categories WHERE id = ? LIMIT 1',
      [categoryId]
    );
    if (!catRows[0]) {
      throw new AppError(422, 'INVALID_SCHOOL_CATEGORY', 'Specified school_category_id does not exist.');
    }
    if (!catRows[0].is_active) {
      throw new AppError(409, 'CATEGORY_INACTIVE', 'Cannot register a school under an inactive school category.');
    }

    const screening = await screenPotentialDuplicates({
      countyId,
      name,
      institutionCode,
      conn
    });

    const codeDupes = screening.matches.filter((m) => m.match_type === 'exact_institution_code');
    if (codeDupes.length > 0) {
      throw new AppError(
        409,
        'DUPLICATE_INSTITUTION_CODE',
        `A school with institution code "${institutionCode}" already exists.`,
        codeDupes
      );
    }

    const nameDupes = screening.matches.filter((m) => m.match_type === 'exact_name_in_county');
    if (nameDupes.length > 0 && !confirmDuplicate) {
      throw new AppError(
        409,
        'POTENTIAL_DUPLICATE_SCHOOL',
        `A school with the same normalized name already exists in ${countyRows[0].name}. Review matches or confirm creation.`,
        nameDupes
      );
    }

    const [insertRes] = await conn.execute(
      `INSERT INTO schools
       (county_id, school_category_id, institution_code, name, normalized_name,
        sub_county, contact_name, contact_phone, contact_email, is_active, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      [
        countyId,
        categoryId,
        institutionCode,
        name,
        normalizedName,
        subCounty,
        contactName,
        contactPhone,
        contactEmail,
        actorUserId
      ]
    );

    await recordAudit({
      actorUserId,
      action: 'school.created',
      entityType: 'school',
      entityId: insertRes.insertId,
      summary: {
        county_id: countyId,
        school_category_id: categoryId,
        institution_code: institutionCode,
        name,
        confirm_duplicate: confirmDuplicate
      },
      ipAddress,
      conn
    });

    return {
      id: insertRes.insertId,
      county_id: countyId,
      school_category_id: categoryId,
      institution_code: institutionCode,
      name,
      normalized_name: normalizedName,
      sub_county: subCounty,
      contact_name: contactName,
      contact_phone: contactPhone,
      contact_email: contactEmail,
      is_active: 1
    };
  });
}

async function updateSchool({ schoolId, data, actorUserId, allowedCountyIds = null, ipAddress }) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      `SELECT id, county_id, school_category_id, institution_code, name, normalized_name,
              sub_county, contact_name, contact_phone, contact_email, is_active
       FROM schools WHERE id = ? LIMIT 1 FOR UPDATE`,
      [schoolId]
    );
    const current = rows[0];
    if (!current) {
      throw new AppError(404, 'SCHOOL_NOT_FOUND', 'School not found.');
    }
    assertCountyAllowed(allowedCountyIds, current.county_id);

    const nextCountyId =
      data.county_id !== undefined ? parsePositiveInt(data.county_id, 'county_id') : current.county_id;
    assertCountyAllowed(allowedCountyIds, nextCountyId);

    const nextCategoryId =
      data.school_category_id !== undefined
        ? parsePositiveInt(data.school_category_id, 'school_category_id')
        : current.school_category_id;

    const nextName =
      data.name !== undefined
        ? normalizeOptionalText(data.name, { maxLength: 180, fieldName: 'name' })
        : current.name;
    const nextNormalizedName = normalizeName(nextName);
    if (!nextName || nextName.length < 2 || !nextNormalizedName) {
      throw new AppError(422, 'INVALID_SCHOOL_NAME', 'School name must contain at least 2 alphanumeric characters.');
    }

    const nextInstitutionCode =
      data.institution_code !== undefined
        ? normalizeOptionalCode(data.institution_code, { maxLength: 64, fieldName: 'institution_code' })
        : current.institution_code;
    const nextSubCounty =
      data.sub_county !== undefined
        ? normalizeOptionalText(data.sub_county, { maxLength: 120, fieldName: 'sub_county' })
        : current.sub_county;
    const nextContactName =
      data.contact_name !== undefined
        ? normalizeOptionalText(data.contact_name, { maxLength: 150, fieldName: 'contact_name' })
        : current.contact_name;
    const nextContactPhone =
      data.contact_phone !== undefined
        ? normalizeOptionalPhone(data.contact_phone, 'contact_phone')
        : current.contact_phone;
    const nextContactEmail =
      data.contact_email !== undefined
        ? normalizeOptionalEmail(data.contact_email, 'contact_email')
        : current.contact_email;
    const nextActive = data.is_active !== undefined ? (data.is_active ? 1 : 0) : current.is_active;
    const confirmDuplicate = data.confirm_duplicate === true || data.confirm_duplicate === 'true';

    if (nextCountyId !== current.county_id) {
      const [countyRows] = await conn.execute('SELECT id, is_active FROM counties WHERE id = ? LIMIT 1', [nextCountyId]);
      if (!countyRows[0] || !countyRows[0].is_active) {
        throw new AppError(422, 'INVALID_COUNTY', 'Target county must exist and be active.');
      }
    }
    if (nextCategoryId !== current.school_category_id) {
      const [catRows] = await conn.execute('SELECT id, is_active FROM school_categories WHERE id = ? LIMIT 1', [nextCategoryId]);
      if (!catRows[0] || !catRows[0].is_active) {
        throw new AppError(422, 'INVALID_SCHOOL_CATEGORY', 'Target school category must exist and be active.');
      }
    }

    const screening = await screenPotentialDuplicates({
      countyId: nextCountyId,
      name: nextName,
      institutionCode: nextInstitutionCode,
      excludeSchoolId: schoolId,
      conn
    });

    const codeDupes = screening.matches.filter((m) => m.match_type === 'exact_institution_code');
    if (codeDupes.length > 0) {
      throw new AppError(
        409,
        'DUPLICATE_INSTITUTION_CODE',
        `Another school already uses institution code "${nextInstitutionCode}".`,
        codeDupes
      );
    }

    const nameChangedOrMoved = nextNormalizedName !== current.normalized_name || nextCountyId !== current.county_id;
    const nameDupes = screening.matches.filter((m) => m.match_type === 'exact_name_in_county');
    if (nameChangedOrMoved && nameDupes.length > 0 && !confirmDuplicate) {
      throw new AppError(
        409,
        'POTENTIAL_DUPLICATE_SCHOOL',
        'Another school with the same normalized name already exists in this county.',
        nameDupes
      );
    }

    await conn.execute(
      `UPDATE schools
       SET county_id = ?, school_category_id = ?, institution_code = ?, name = ?, normalized_name = ?,
           sub_county = ?, contact_name = ?, contact_phone = ?, contact_email = ?, is_active = ?
       WHERE id = ?`,
      [
        nextCountyId,
        nextCategoryId,
        nextInstitutionCode,
        nextName,
        nextNormalizedName,
        nextSubCounty,
        nextContactName,
        nextContactPhone,
        nextContactEmail,
        nextActive,
        schoolId
      ]
    );

    await recordAudit({
      actorUserId,
      action: nextActive === 0 && current.is_active === 1 ? 'school.deactivated' : 'school.updated',
      entityType: 'school',
      entityId: schoolId,
      summary: {
        before: {
          county_id: current.county_id,
          school_category_id: current.school_category_id,
          institution_code: current.institution_code,
          name: current.name,
          is_active: current.is_active
        },
        after: {
          county_id: nextCountyId,
          school_category_id: nextCategoryId,
          institution_code: nextInstitutionCode,
          name: nextName,
          is_active: nextActive
        }
      },
      ipAddress,
      conn
    });

    return {
      id: Number(schoolId),
      county_id: nextCountyId,
      school_category_id: nextCategoryId,
      institution_code: nextInstitutionCode,
      name: nextName,
      normalized_name: nextNormalizedName,
      sub_county: nextSubCounty,
      contact_name: nextContactName,
      contact_phone: nextContactPhone,
      contact_email: nextContactEmail,
      is_active: nextActive
    };
  });
}

module.exports = {
  screenPotentialDuplicates,
  listSchools,
  getSchoolById,
  createSchool,
  updateSchool
};
