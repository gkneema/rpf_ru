const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const config = require('../../config/env');
const { query, withTransaction } = require('../../config/db');
const { AppError } = require('../../utils/apiResponse');
const { normalizeOptionalText } = require('../../utils/normalize');
const { recordAudit } = require('../audit/audit.service');

const VALID_ENTITY_TYPES = new Set(['report', 'training_event', 'school_visit', 'cascading_session']);

const SAFE_MIME_BY_EXT = {
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
};

function assertEntityScope(user, entityType, entity) {
  if (!user) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.');
  if (user.isGlobalScope) return;
  const countyAllowed = user.countyIds.includes(Number(entity.county_id));
  const eventAllowed = entityType === 'training_event' && user.eventIds.includes(Number(entity.id));
  if (!countyAllowed && !eventAllowed) {
    throw new AppError(403, 'SCOPE_FORBIDDEN', 'Access denied for evidence belonging to this county or event.');
  }
}

async function resolveParentEntity(entityType, entityId, { conn = null } = {}) {
  if (!VALID_ENTITY_TYPES.has(entityType)) {
    throw new AppError(422, 'INVALID_ENTITY_TYPE', 'entity_type must be report, training_event, school_visit, or cascading_session.');
  }
  const exec = conn ? async (sql, p) => (await conn.execute(sql, p))[0] : query;

  if (entityType === 'report') {
    const rows = await exec('SELECT id, county_id, status, is_locked FROM reports WHERE id = ? LIMIT 1', [entityId]);
    if (!rows[0]) throw new AppError(404, 'REPORT_NOT_FOUND', 'Report not found.');
    return rows[0];
  }
  if (entityType === 'training_event') {
    const rows = await exec('SELECT id, county_id, status FROM training_events WHERE id = ? LIMIT 1', [entityId]);
    if (!rows[0]) throw new AppError(404, 'EVENT_NOT_FOUND', 'Training event not found.');
    return rows[0];
  }
  if (entityType === 'school_visit') {
    const rows = await exec('SELECT id, county_id, status FROM school_visits WHERE id = ? LIMIT 1', [entityId]);
    if (!rows[0]) throw new AppError(404, 'VISIT_NOT_FOUND', 'School visit not found.');
    return rows[0];
  }
  const rows = await exec('SELECT id, county_id, status FROM cascading_sessions WHERE id = ? LIMIT 1', [entityId]);
  if (!rows[0]) throw new AppError(404, 'SESSION_NOT_FOUND', 'Cascading session not found.');
  return rows[0];
}

function resolveSafeDiskPath(storedName) {
  const baseName = path.basename(String(storedName || ''));
  if (!baseName || baseName !== storedName) {
    throw new AppError(400, 'INVALID_STORAGE_PATH', 'Invalid stored filename.');
  }
  const uploadsRoot = path.resolve(config.uploads.dir);
  const fullPath = path.resolve(uploadsRoot, baseName);
  if (!fullPath.startsWith(`${uploadsRoot}${path.sep}`)) {
    throw new AppError(400, 'INVALID_STORAGE_PATH', 'Resolved path escapes private upload directory.');
  }
  return fullPath;
}

async function listEvidenceForEntity({ entityType, entityId, user }) {
  const parent = await resolveParentEntity(entityType, entityId);
  if (user) assertEntityScope(user, entityType, parent);

  return query(
    `SELECT d.id, d.entity_type, d.entity_id, d.county_id, d.original_name, d.mime_type,
            d.byte_size, d.sha256_hash, d.description, d.uploaded_by,
            u.full_name AS uploaded_by_name, d.created_at
     FROM documents d
     INNER JOIN users u ON u.id = d.uploaded_by
     WHERE d.entity_type = ? AND d.entity_id = ? AND d.is_active = 1
     ORDER BY d.created_at DESC, d.id DESC`,
    [entityType, entityId]
  );
}

/**
 * Stores 1..5 validated evidence files outside public web root (config.uploads.dir)
 * and persists metadata + SHA-256 checksums inside an ACID transaction (FR-066).
 */
async function uploadEvidenceFiles({ entityType, entityId, files, description = '', user, ipAddress }) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new AppError(422, 'FILE_REQUIRED', 'At least one evidence file is required.');
  }
  const cleanDescription = normalizeOptionalText(description, { maxLength: 255, fieldName: 'description' });

  const parent = await resolveParentEntity(entityType, entityId);
  assertEntityScope(user, entityType, parent);

  if (entityType === 'report' && parent.is_locked) {
    throw new AppError(409, 'REPORT_LOCKED', 'Cannot attach new evidence to a locked Approved report.');
  }

  await fs.mkdir(config.uploads.dir, { recursive: true });
  const writtenPaths = [];

  try {
    const prepared = [];
    for (const file of files) {
      const safeMime = SAFE_MIME_BY_EXT[file.extension];
      if (!safeMime) {
        throw new AppError(422, 'UNSUPPORTED_FILE_TYPE', `Unsupported file extension "${file.extension}".`);
      }
      const storedName = `${crypto.randomUUID()}${file.extension}`;
      const diskPath = resolveSafeDiskPath(storedName);
      const sha256Hash = crypto.createHash('sha256').update(file.buffer).digest('hex');

      await fs.writeFile(diskPath, file.buffer, { mode: 0o600 });
      writtenPaths.push(diskPath);

      prepared.push({
        originalName: file.originalName,
        storedName,
        mimeType: safeMime,
        byteSize: file.size,
        sha256Hash
      });
    }

    return await withTransaction(async (conn) => {
      const inserted = [];
      for (const item of prepared) {
        const [res] = await conn.execute(
          `INSERT INTO documents
           (entity_type, entity_id, county_id, original_name, stored_name, mime_type,
            byte_size, sha256_hash, description, is_active, uploaded_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
          [
            entityType,
            entityId,
            parent.county_id,
            item.originalName,
            item.storedName,
            item.mimeType,
            item.byteSize,
            item.sha256Hash,
            cleanDescription,
            user.id
          ]
        );
        inserted.push({
          id: res.insertId,
          entity_type: entityType,
          entity_id: Number(entityId),
          county_id: Number(parent.county_id),
          original_name: item.originalName,
          mime_type: item.mimeType,
          byte_size: item.byteSize,
          sha256_hash: item.sha256Hash,
          description: cleanDescription
        });
      }

      await recordAudit({
        actorUserId: user.id,
        action: 'evidence.uploaded',
        entityType,
        entityId,
        summary: {
          document_ids: inserted.map((d) => d.id),
          file_count: inserted.length,
          total_bytes: inserted.reduce((sum, d) => sum + d.byte_size, 0)
        },
        ipAddress,
        conn
      });

      return inserted;
    });
  } catch (err) {
    // Roll back written files if DB transaction fails
    for (const p of writtenPaths) {
      await fs.unlink(p).catch(() => {});
    }
    throw err;
  }
}

/**
 * Authorizes and reads a private evidence document for download (FR-067).
 */
async function getEvidenceForDownload({ documentId, user, ipAddress }) {
  const rows = await query(
    `SELECT id, entity_type, entity_id, county_id, original_name, stored_name,
            mime_type, byte_size, sha256_hash, is_active
     FROM documents
     WHERE id = ? AND is_active = 1
     LIMIT 1`,
    [documentId]
  );
  const doc = rows[0];
  if (!doc) {
    throw new AppError(404, 'DOCUMENT_NOT_FOUND', 'Evidence document not found.');
  }

  assertEntityScope(user, doc.entity_type, { id: doc.entity_id, county_id: doc.county_id });

  const diskPath = resolveSafeDiskPath(doc.stored_name);
  let buffer;
  try {
    buffer = await fs.readFile(diskPath);
  } catch {
    throw new AppError(404, 'FILE_MISSING', 'Evidence file is missing from private storage.');
  }

  await recordAudit({
    actorUserId: user.id,
    action: 'evidence.downloaded',
    entityType: 'document',
    entityId: doc.id,
    summary: {
      parent_entity_type: doc.entity_type,
      parent_entity_id: Number(doc.entity_id),
      original_name: doc.original_name
    },
    ipAddress
  });

  return {
    id: doc.id,
    original_name: doc.original_name,
    mime_type: doc.mime_type,
    byte_size: doc.byte_size,
    buffer
  };
}

/**
 * Soft-removes an evidence document (blocked if attached to a locked Approved report).
 */
async function removeEvidenceDocument({ documentId, user, ipAddress }) {
  return withTransaction(async (conn) => {
    const [rows] = await conn.execute(
      'SELECT id, entity_type, entity_id, county_id, original_name, is_active FROM documents WHERE id = ? LIMIT 1 FOR UPDATE',
      [documentId]
    );
    const doc = rows[0];
    if (!doc || !doc.is_active) {
      throw new AppError(404, 'DOCUMENT_NOT_FOUND', 'Evidence document not found.');
    }
    assertEntityScope(user, doc.entity_type, { id: doc.entity_id, county_id: doc.county_id });

    if (doc.entity_type === 'report') {
      const [repRows] = await conn.execute('SELECT is_locked FROM reports WHERE id = ? LIMIT 1', [doc.entity_id]);
      if (repRows[0]?.is_locked) {
        throw new AppError(409, 'REPORT_LOCKED', 'Cannot remove evidence attached to a locked Approved report.');
      }
    }

    await conn.execute('UPDATE documents SET is_active = 0 WHERE id = ?', [documentId]);

    await recordAudit({
      actorUserId: user.id,
      action: 'evidence.removed',
      entityType: 'document',
      entityId: documentId,
      summary: {
        parent_entity_type: doc.entity_type,
        parent_entity_id: Number(doc.entity_id),
        original_name: doc.original_name
      },
      ipAddress,
      conn
    });

    return { removed: true, id: Number(documentId) };
  });
}

module.exports = {
  VALID_ENTITY_TYPES,
  SAFE_MIME_BY_EXT,
  listEvidenceForEntity,
  uploadEvidenceFiles,
  getEvidenceForDownload,
  removeEvidenceDocument
};
