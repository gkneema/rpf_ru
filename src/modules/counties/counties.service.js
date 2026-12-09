const { query, withTransaction } = require('../../config/db');
const { AppError } = require('../../utils/apiResponse');
const { parseIsoDateOnly } = require('../../middleware/validate');
const { recordAudit } = require('../audit/audit.service');

function normalizeCountyCode(code) {
  return String(code || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '-');
}

function validateCountyInput(code, name) {
  if (!/^[A-Z0-9_-]{2,32}$/.test(code)) {
    throw new AppError(422, 'INVALID_COUNTY_CODE', 'County code must be 2–32 uppercase letters, digits, hyphens, or underscores.');
  }
  if (!name || name.length < 2 || name.length > 120) {
    throw new AppError(422, 'INVALID_COUNTY_NAME', 'County name must be between 2 and 120 characters.');
  }
}

async function listCounties({ allowedCountyIds = null, includeInactive = false, search = '' } = {}) {
  const where = ['1=1'];
  const params = [];

  if (!includeInactive) {
    where.push('c.is_active = 1');
  }
  if (Array.isArray(allowedCountyIds)) {
    if (allowedCountyIds.length === 0) return [];
    const placeholders = allowedCountyIds.map(() => '?').join(',');
    where.push(`c.id IN (${placeholders})`);
    params.push(...allowedCountyIds);
  }
  if (search && String(search).trim()) {
    where.push('(c.name LIKE ? OR c.code LIKE ?)');
    const term = `%${String(search).trim()}%`;
    params.push(term, term);
  }

  return query(
    `SELECT c.id, c.code, c.name, c.is_active, c.created_at, c.updated_at,
            mta.id AS active_assignment_id,
            mta.user_id AS active_trainer_id,
            mta.start_date AS active_trainer_start_date,
            mta.notes AS active_trainer_notes,
            u.full_name AS active_trainer_name,
            u.email AS active_trainer_email
     FROM counties c
     LEFT JOIN master_trainer_assignments mta
       ON mta.county_id = c.id AND mta.end_date IS NULL
     LEFT JOIN users u
       ON u.id = mta.user_id
     WHERE ${where.join(' AND ')}
     ORDER BY c.is_active DESC, c.code ASC`,
    params
  );
}

async function getCountyById(countyId) {
  const rows = await query(
    `SELECT c.id, c.code, c.name, c.is_active, c.created_at, c.updated_at,
            mta.id AS active_assignment_id,
            mta.user_id AS active_trainer_id,
            mta.start_date AS active_trainer_start_date,
            mta.notes AS active_trainer_notes,
            u.full_name AS active_trainer_name,
            u.email AS active_trainer_email
     FROM counties c
     LEFT JOIN master_trainer_assignments mta
       ON mta.county_id = c.id AND mta.end_date IS NULL
     LEFT JOIN users u
       ON u.id = mta.user_id
     WHERE c.id = ?
     LIMIT 1`,
    [countyId]
  );
  if (!rows[0]) {
    throw new AppError(404, 'COUNTY_NOT_FOUND', 'County not found.');
  }
  const history = await listCountyTrainerHistory(countyId);
  return { ...rows[0], trainer_history: history };
}

async function createCounty({ data, actorUserId, ipAddress }) {
  const code = normalizeCountyCode(data.code);
  const name = String(data.name || '').trim();
  validateCountyInput(code, name);

  return withTransaction(async (conn) => {
    const [dupes] = await conn.execute(
      'SELECT id FROM counties WHERE code = ? OR name = ? LIMIT 1',
      [code, name]
    );
    if (dupes.length > 0) {
      throw new AppError(409, 'DUPLICATE_COUNTY', 'A county with that code or name already exists.');
    }

    const [res] = await conn.execute(
      'INSERT INTO counties (code, name, is_active) VALUES (?, ?, 1)',
      [code, name]
    );

    await recordAudit({
      actorUserId,
      action: 'county.created',
      entityType: 'county',
      entityId: res.insertId,
      summary: { code, name },
      ipAddress,
      conn
    });

    return { id: res.insertId, code, name, is_active: 1 };
  });
}

async function updateCounty({ countyId, data, actorUserId, ipAddress }) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      'SELECT id, code, name, is_active FROM counties WHERE id = ? LIMIT 1 FOR UPDATE',
      [countyId]
    );
    const current = rows[0];
    if (!current) {
      throw new AppError(404, 'COUNTY_NOT_FOUND', 'County not found.');
    }

    const nextCode = data.code !== undefined ? normalizeCountyCode(data.code) : current.code;
    const nextName = data.name !== undefined ? String(data.name).trim() : current.name;
    const nextActive = data.is_active !== undefined ? (data.is_active ? 1 : 0) : current.is_active;

    validateCountyInput(nextCode, nextName);

    const [dupes] = await conn.execute(
      'SELECT id FROM counties WHERE (code = ? OR name = ?) AND id <> ? LIMIT 1',
      [nextCode, nextName, countyId]
    );
    if (dupes.length > 0) {
      throw new AppError(409, 'DUPLICATE_COUNTY', 'Another county already uses that code or name.');
    }

    await conn.execute(
      'UPDATE counties SET code = ?, name = ?, is_active = ? WHERE id = ?',
      [nextCode, nextName, nextActive, countyId]
    );

    await recordAudit({
      actorUserId,
      action: nextActive === 0 && current.is_active === 1 ? 'county.deactivated' : 'county.updated',
      entityType: 'county',
      entityId: countyId,
      summary: {
        before: { code: current.code, name: current.name, is_active: current.is_active },
        after: { code: nextCode, name: nextName, is_active: nextActive }
      },
      ipAddress,
      conn
    });

    return { id: Number(countyId), code: nextCode, name: nextName, is_active: nextActive };
  });
}

async function listCountyTrainerHistory(countyId) {
  return query(
    `SELECT mta.id, mta.county_id, mta.user_id,
            u.full_name AS trainer_name, u.email AS trainer_email, u.is_active AS trainer_active,
            DATE_FORMAT(mta.start_date, '%Y-%m-%d') AS start_date,
            DATE_FORMAT(mta.end_date, '%Y-%m-%d') AS end_date,
            (mta.end_date IS NULL) AS is_current,
            mta.notes,
            mta.assigned_by,
            ab.full_name AS assigned_by_name,
            mta.created_at
     FROM master_trainer_assignments mta
     INNER JOIN users u ON u.id = mta.user_id
     LEFT JOIN users ab ON ab.id = mta.assigned_by
     WHERE mta.county_id = ?
     ORDER BY (mta.end_date IS NULL) DESC, mta.start_date DESC, mta.id DESC`,
    [countyId]
  );
}

async function listAllTrainerHistory({ allowedCountyIds = null, limit = 100 } = {}) {
  const where = ['1=1'];
  const params = [];
  if (Array.isArray(allowedCountyIds)) {
    if (allowedCountyIds.length === 0) return [];
    const placeholders = allowedCountyIds.map(() => '?').join(',');
    where.push(`mta.county_id IN (${placeholders})`);
    params.push(...allowedCountyIds);
  }
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 100));
  return query(
    `SELECT mta.id, mta.county_id, c.code AS county_code, c.name AS county_name,
            mta.user_id, u.full_name AS trainer_name, u.email AS trainer_email,
            DATE_FORMAT(mta.start_date, '%Y-%m-%d') AS start_date,
            DATE_FORMAT(mta.end_date, '%Y-%m-%d') AS end_date,
            (mta.end_date IS NULL) AS is_current,
            mta.notes,
            ab.full_name AS assigned_by_name,
            mta.created_at
     FROM master_trainer_assignments mta
     INNER JOIN counties c ON c.id = mta.county_id
     INNER JOIN users u ON u.id = mta.user_id
     LEFT JOIN users ab ON ab.id = mta.assigned_by
     WHERE ${where.join(' AND ')}
     ORDER BY (mta.end_date IS NULL) DESC, mta.created_at DESC, mta.id DESC
     LIMIT ?`,
    [...params, safeLimit]
  );
}

async function listEligibleTrainers() {
  return query(
    `SELECT id, full_name, email, scope_type
     FROM users
     WHERE is_active = 1
     ORDER BY full_name ASC`
  );
}

/**
 * Assigns or reassigns the single active Master Trainer for a county (FR-003, Phase 0 #17).
 * Closes any previous active assignment atomically, updates county-scoped master_trainer user_roles,
 * preserves full historical handover records, and writes an audit log.
 */
async function assignMasterTrainer({ countyId, data, actorUserId, ipAddress }) {
  const trainerUserId = Number(data.user_id);
  if (!Number.isInteger(trainerUserId) || trainerUserId <= 0) {
    throw new AppError(422, 'INVALID_USER', 'user_id must be a positive integer.');
  }
  const startDate = parseIsoDateOnly(data.start_date, 'start_date', { defaultToday: true });
  const notes = data.notes !== undefined ? String(data.notes || '').trim().slice(0, 500) || null : null;

  return withTransaction(async (conn) => {
    const [countyRows] = await conn.execute(
      'SELECT id, code, name, is_active FROM counties WHERE id = ? LIMIT 1 FOR UPDATE',
      [countyId]
    );
    const county = countyRows[0];
    if (!county) {
      throw new AppError(404, 'COUNTY_NOT_FOUND', 'County not found.');
    }
    if (!county.is_active) {
      throw new AppError(409, 'COUNTY_INACTIVE', 'Cannot assign a Master Trainer to an inactive county.');
    }

    const [userRows] = await conn.execute(
      'SELECT id, full_name, email, is_active FROM users WHERE id = ? LIMIT 1',
      [trainerUserId]
    );
    const trainer = userRows[0];
    if (!trainer) {
      throw new AppError(404, 'USER_NOT_FOUND', 'Selected user not found.');
    }
    if (!trainer.is_active) {
      throw new AppError(409, 'USER_INACTIVE', 'Cannot assign an inactive user as Master Trainer.');
    }

    const [mtRoleRows] = await conn.execute(
      "SELECT id FROM roles WHERE code = 'master_trainer' LIMIT 1"
    );
    const mtRoleId = mtRoleRows[0]?.id;
    if (!mtRoleId) {
      throw new AppError(500, 'ROLE_CONFIG_MISSING', 'master_trainer role is not seeded.');
    }

    const [activeRows] = await conn.execute(
      `SELECT id, user_id, DATE_FORMAT(start_date, '%Y-%m-%d') AS start_date
       FROM master_trainer_assignments
       WHERE county_id = ? AND end_date IS NULL
       LIMIT 1 FOR UPDATE`,
      [countyId]
    );
    const previous = activeRows[0] || null;

    if (previous && Number(previous.user_id) === trainerUserId) {
      throw new AppError(409, 'ALREADY_ASSIGNED', 'This user is already the active Master Trainer for this county.');
    }

    if (previous) {
      const closingDate = startDate < previous.start_date ? previous.start_date : startDate;
      await conn.execute(
        'UPDATE master_trainer_assignments SET end_date = ? WHERE id = ?',
        [closingDate, previous.id]
      );
      await conn.execute(
        `UPDATE user_roles
         SET is_active = 0
         WHERE user_id = ? AND role_id = ? AND county_id = ? AND is_active = 1`,
        [previous.user_id, mtRoleId, countyId]
      );
    }

    const [insertRes] = await conn.execute(
      `INSERT INTO master_trainer_assignments (county_id, user_id, start_date, end_date, assigned_by, notes)
       VALUES (?, ?, ?, NULL, ?, ?)`,
      [countyId, trainerUserId, startDate, actorUserId, notes]
    );

    const [existingRole] = await conn.execute(
      `SELECT id FROM user_roles
       WHERE user_id = ? AND role_id = ? AND county_id = ? AND is_active = 1
       LIMIT 1`,
      [trainerUserId, mtRoleId, countyId]
    );
    if (existingRole.length === 0) {
      await conn.execute(
        `INSERT INTO user_roles (user_id, role_id, county_id, event_id, is_active)
         VALUES (?, ?, ?, NULL, 1)`,
        [trainerUserId, mtRoleId, countyId]
      );
    }

    await recordAudit({
      actorUserId,
      action: previous ? 'county.trainer_reassigned' : 'county.trainer_assigned',
      entityType: 'county',
      entityId: countyId,
      summary: {
        county_code: county.code,
        assignment_id: insertRes.insertId,
        previous_trainer_id: previous ? Number(previous.user_id) : null,
        new_trainer_id: trainerUserId,
        start_date: startDate,
        notes
      },
      ipAddress,
      conn
    });

    return {
      id: insertRes.insertId,
      county_id: Number(countyId),
      user_id: trainerUserId,
      trainer_name: trainer.full_name,
      trainer_email: trainer.email,
      start_date: startDate,
      end_date: null,
      notes,
      previous_trainer_id: previous ? Number(previous.user_id) : null
    };
  });
}

async function endActiveMasterTrainer({ countyId, data = {}, actorUserId, ipAddress }) {
  const endDate = parseIsoDateOnly(data.end_date, 'end_date', { defaultToday: true });

  return withTransaction(async (conn) => {
    const [countyRows] = await conn.execute(
      'SELECT id, code FROM counties WHERE id = ? LIMIT 1 FOR UPDATE',
      [countyId]
    );
    if (!countyRows[0]) {
      throw new AppError(404, 'COUNTY_NOT_FOUND', 'County not found.');
    }

    const [activeRows] = await conn.execute(
      `SELECT id, user_id, DATE_FORMAT(start_date, '%Y-%m-%d') AS start_date
       FROM master_trainer_assignments
       WHERE county_id = ? AND end_date IS NULL
       LIMIT 1 FOR UPDATE`,
      [countyId]
    );
    const active = activeRows[0];
    if (!active) {
      throw new AppError(404, 'NO_ACTIVE_TRAINER', 'This county does not have an active Master Trainer assignment.');
    }

    const closingDate = endDate < active.start_date ? active.start_date : endDate;
    await conn.execute(
      'UPDATE master_trainer_assignments SET end_date = ? WHERE id = ?',
      [closingDate, active.id]
    );

    const [mtRoleRows] = await conn.execute(
      "SELECT id FROM roles WHERE code = 'master_trainer' LIMIT 1"
    );
    if (mtRoleRows[0]) {
      await conn.execute(
        `UPDATE user_roles
         SET is_active = 0
         WHERE user_id = ? AND role_id = ? AND county_id = ? AND is_active = 1`,
        [active.user_id, mtRoleRows[0].id, countyId]
      );
    }

    await recordAudit({
      actorUserId,
      action: 'county.trainer_unassigned',
      entityType: 'county',
      entityId: countyId,
      summary: {
        county_code: countyRows[0].code,
        assignment_id: active.id,
        previous_trainer_id: Number(active.user_id),
        end_date: closingDate
      },
      ipAddress,
      conn
    });

    return {
      assignment_id: active.id,
      county_id: Number(countyId),
      user_id: Number(active.user_id),
      end_date: closingDate
    };
  });
}

module.exports = {
  listCounties,
  getCountyById,
  createCounty,
  updateCounty,
  listCountyTrainerHistory,
  listAllTrainerHistory,
  listEligibleTrainers,
  assignMasterTrainer,
  endActiveMasterTrainer
};
