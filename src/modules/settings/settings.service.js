const { query, withTransaction } = require('../../config/db');
const { AppError } = require('../../utils/apiResponse');
const { recordAudit } = require('../audit/audit.service');

const VALID_VALUE_TYPES = new Set(['string', 'integer', 'boolean', 'json']);

function normalizeSettingValue(rawValue, valueType) {
  if (rawValue === undefined || rawValue === null) {
    throw new AppError(422, 'INVALID_SETTING_VALUE', 'setting_value is required.');
  }

  if (valueType === 'boolean') {
    if (typeof rawValue === 'boolean') return rawValue ? 'true' : 'false';
    const str = String(rawValue).trim().toLowerCase();
    if (str === 'true' || str === '1') return 'true';
    if (str === 'false' || str === '0') return 'false';
    throw new AppError(422, 'INVALID_SETTING_VALUE', 'Boolean setting must be true or false.');
  }

  if (valueType === 'integer') {
    const num = Number(rawValue);
    if (!Number.isInteger(num) || num < 0) {
      throw new AppError(422, 'INVALID_SETTING_VALUE', 'Integer setting must be a non-negative whole number.');
    }
    return String(num);
  }

  if (valueType === 'json') {
    if (typeof rawValue === 'object') {
      return JSON.stringify(rawValue);
    }
    try {
      const parsed = JSON.parse(String(rawValue));
      return JSON.stringify(parsed);
    } catch {
      throw new AppError(422, 'INVALID_SETTING_VALUE', 'JSON setting must contain valid JSON.');
    }
  }

  const text = String(rawValue).trim();
  if (!text) {
    throw new AppError(422, 'INVALID_SETTING_VALUE', 'String setting cannot be empty.');
  }
  return text;
}

function parseTypedValue(settingValue, valueType) {
  if (valueType === 'boolean') return settingValue === 'true';
  if (valueType === 'integer') return Number.parseInt(settingValue, 10);
  if (valueType === 'json') {
    try {
      return JSON.parse(settingValue);
    } catch {
      return settingValue;
    }
  }
  return settingValue;
}

async function listSettings() {
  const rows = await query(
    `SELECT ps.setting_key, ps.setting_value, ps.value_type, ps.description,
            ps.updated_by, u.full_name AS updated_by_name, ps.updated_at
     FROM project_settings ps
     LEFT JOIN users u ON u.id = ps.updated_by
     ORDER BY ps.setting_key ASC`
  );
  return rows.map((row) => ({
    ...row,
    parsed_value: parseTypedValue(row.setting_value, row.value_type)
  }));
}

async function getSetting(settingKey) {
  const rows = await query(
    'SELECT setting_key, setting_value, value_type, description, updated_at FROM project_settings WHERE setting_key = ? LIMIT 1',
    [settingKey]
  );
  if (!rows[0]) return null;
  return {
    ...rows[0],
    parsed_value: parseTypedValue(rows[0].setting_value, rows[0].value_type)
  };
}

async function updateSetting({ settingKey, data, actorUserId, ipAddress }) {
  const key = String(settingKey || '').trim();
  if (!/^[a-z0-9_.-]{2,100}$/i.test(key)) {
    throw new AppError(422, 'INVALID_SETTING_KEY', 'setting_key contains invalid characters.');
  }

  return withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      'SELECT setting_key, setting_value, value_type, description FROM project_settings WHERE setting_key = ? LIMIT 1 FOR UPDATE',
      [key]
    );
    const current = rows[0];

    if (!current) {
      throw new AppError(404, 'SETTING_NOT_FOUND', `Setting "${key}" was not found.`);
    }

    const nextType = data.value_type !== undefined ? String(data.value_type).trim() : current.value_type;
    if (!VALID_VALUE_TYPES.has(nextType)) {
      throw new AppError(422, 'INVALID_SETTING_TYPE', 'value_type must be string, integer, boolean, or json.');
    }

    const nextValue = normalizeSettingValue(data.setting_value, nextType);
    const nextDescription =
      data.description !== undefined ? String(data.description || '').trim() || null : current.description;

    await conn.execute(
      `UPDATE project_settings
       SET setting_value = ?, value_type = ?, description = ?, updated_by = ?
       WHERE setting_key = ?`,
      [nextValue, nextType, nextDescription, actorUserId, key]
    );

    await recordAudit({
      actorUserId,
      action: 'setting.updated',
      entityType: 'project_setting',
      entityId: key,
      summary: {
        before: { setting_value: current.setting_value, value_type: current.value_type },
        after: { setting_value: nextValue, value_type: nextType }
      },
      ipAddress,
      conn
    });

    return {
      setting_key: key,
      setting_value: nextValue,
      value_type: nextType,
      parsed_value: parseTypedValue(nextValue, nextType),
      description: nextDescription
    };
  });
}

async function listSchoolCategories({ includeInactive = false } = {}) {
  const where = includeInactive ? '1=1' : 'is_active = 1';
  return query(
    `SELECT id, code, name, is_active, created_at, updated_at
     FROM school_categories
     WHERE ${where}
     ORDER BY id ASC`
  );
}

async function createSchoolCategory({ data, actorUserId, ipAddress }) {
  const code = String(data.code || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
  const name = String(data.name || '').trim();

  if (!/^[a-z0-9_-]{2,64}$/.test(code)) {
    throw new AppError(422, 'INVALID_CATEGORY_CODE', 'Category code must be 2–64 lowercase alphanumeric/underscore/hyphen characters.');
  }
  if (name.length < 2 || name.length > 120) {
    throw new AppError(422, 'INVALID_CATEGORY_NAME', 'Category name must be between 2 and 120 characters.');
  }

  return withTransaction(async (conn) => {
    const [dupes] = await conn.execute(
      'SELECT id FROM school_categories WHERE code = ? OR name = ? LIMIT 1',
      [code, name]
    );
    if (dupes.length > 0) {
      throw new AppError(409, 'DUPLICATE_CATEGORY', 'A school category with that code or name already exists.');
    }

    const [res] = await conn.execute(
      'INSERT INTO school_categories (code, name, is_active) VALUES (?, ?, 1)',
      [code, name]
    );

    await recordAudit({
      actorUserId,
      action: 'school_category.created',
      entityType: 'school_category',
      entityId: res.insertId,
      summary: { code, name },
      ipAddress,
      conn
    });

    return { id: res.insertId, code, name, is_active: 1 };
  });
}

async function updateSchoolCategory({ categoryId, data, actorUserId, ipAddress }) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      'SELECT id, code, name, is_active FROM school_categories WHERE id = ? LIMIT 1 FOR UPDATE',
      [categoryId]
    );
    const current = rows[0];
    if (!current) {
      throw new AppError(404, 'CATEGORY_NOT_FOUND', 'School category not found.');
    }

    const nextCode =
      data.code !== undefined
        ? String(data.code).trim().toLowerCase().replace(/\s+/g, '_')
        : current.code;
    const nextName = data.name !== undefined ? String(data.name).trim() : current.name;
    const nextActive = data.is_active !== undefined ? (data.is_active ? 1 : 0) : current.is_active;

    if (!/^[a-z0-9_-]{2,64}$/.test(nextCode)) {
      throw new AppError(422, 'INVALID_CATEGORY_CODE', 'Category code must be 2–64 lowercase alphanumeric/underscore/hyphen characters.');
    }
    if (nextName.length < 2 || nextName.length > 120) {
      throw new AppError(422, 'INVALID_CATEGORY_NAME', 'Category name must be between 2 and 120 characters.');
    }

    const [dupes] = await conn.execute(
      'SELECT id FROM school_categories WHERE (code = ? OR name = ?) AND id <> ? LIMIT 1',
      [nextCode, nextName, categoryId]
    );
    if (dupes.length > 0) {
      throw new AppError(409, 'DUPLICATE_CATEGORY', 'Another school category already uses that code or name.');
    }

    await conn.execute(
      'UPDATE school_categories SET code = ?, name = ?, is_active = ? WHERE id = ?',
      [nextCode, nextName, nextActive, categoryId]
    );

    await recordAudit({
      actorUserId,
      action: nextActive === 0 && current.is_active === 1 ? 'school_category.deactivated' : 'school_category.updated',
      entityType: 'school_category',
      entityId: categoryId,
      summary: {
        before: { code: current.code, name: current.name, is_active: current.is_active },
        after: { code: nextCode, name: nextName, is_active: nextActive }
      },
      ipAddress,
      conn
    });

    return { id: Number(categoryId), code: nextCode, name: nextName, is_active: nextActive };
  });
}

module.exports = {
  listSettings,
  getSetting,
  updateSetting,
  listSchoolCategories,
  createSchoolCategory,
  updateSchoolCategory
};
