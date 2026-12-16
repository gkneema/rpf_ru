const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const mysql = require('mysql2/promise');
const config = require('../src/config/env');

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function formatSqlValue(val) {
  if (val === null || val === undefined) return 'NULL';
  if (val instanceof Date) {
    return mysql.escape(val.toISOString().slice(0, 19).replace('T', ' '));
  }
  if (Buffer.isBuffer(val)) {
    return `X'${val.toString('hex')}'`;
  }
  if (typeof val === 'object') {
    return mysql.escape(JSON.stringify(val));
  }
  return mysql.escape(val);
}

function timestampSlug() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-');
}

/**
 * Creates a full consistent SQL backup (excluding generated columns in INSERTs)
 * plus a verified copy of private evidence files in storage/uploads/.
 */
async function createBackup({
  baseDir = path.resolve(process.cwd(), 'backups'),
  includeSessions = false
} = {}) {
  const backupName = `backup-${timestampSlug()}`;
  const targetDir = path.join(baseDir, backupName);
  const uploadsOutDir = path.join(targetDir, 'uploads');
  await fsp.mkdir(uploadsOutDir, { recursive: true });

  const conn = await mysql.createConnection({
    host: config.db.host,
    port: config.db.port,
    database: config.db.database,
    user: config.db.user,
    password: config.db.password,
    timezone: 'Z',
    dateStrings: true
  });

  const tableCounts = {};
  const sqlChunks = [
    `-- RU RPF Database Backup (${new Date().toISOString()})`,
    `-- Source Database: ${config.db.database}`,
    "SET NAMES utf8mb4;",
    "SET TIME_ZONE = '+00:00';",
    'SET FOREIGN_KEY_CHECKS = 0;',
    ''
  ];

  try {
    await conn.query("SET time_zone = '+00:00'");
    const [tables] = await conn.query("SHOW FULL TABLES WHERE Table_type = 'BASE TABLE'");
    const tableNames = tables.map((row) => Object.values(row)[0]).sort();

    for (const tableName of tableNames) {
      const safeTable = `\`${tableName.replace(/`/g, '')}\``;
      const [createRows] = await conn.query(`SHOW CREATE TABLE ${safeTable}`);
      const createSql = createRows[0]['Create Table'] || createRows[0]['Create View'];

      sqlChunks.push(`DROP TABLE IF EXISTS ${safeTable};`);
      sqlChunks.push(`${createSql};`);

      if (tableName === 'sessions' && !includeSessions) {
        tableCounts[tableName] = 0;
        sqlChunks.push('');
        continue;
      }

      const [cols] = await conn.query(`SHOW COLUMNS FROM ${safeTable}`);
      const insertableCols = cols
        .filter((c) => !/GENERATED/i.test(String(c.Extra || '')))
        .map((c) => c.Field);

      if (insertableCols.length === 0) {
        tableCounts[tableName] = 0;
        sqlChunks.push('');
        continue;
      }

      const colSelectSql = insertableCols.map((c) => `\`${c.replace(/`/g, '')}\``).join(', ');
      const [rows] = await conn.query(`SELECT ${colSelectSql} FROM ${safeTable}`);
      tableCounts[tableName] = rows.length;

      const batchSize = 25;
      for (let i = 0; i < rows.length; i += batchSize) {
        const slice = rows.slice(i, i + batchSize);
        const valueTuples = slice.map(
          (r) => `(${insertableCols.map((c) => formatSqlValue(r[c])).join(', ')})`
        );
        sqlChunks.push(`INSERT INTO ${safeTable} (${colSelectSql}) VALUES\n  ${valueTuples.join(',\n  ')};`);
      }
      sqlChunks.push('');
    }

    sqlChunks.push('SET FOREIGN_KEY_CHECKS = 1;');
    const sqlContent = sqlChunks.join('\n');
    const sqlPath = path.join(targetDir, 'database.sql');
    await fsp.writeFile(sqlPath, sqlContent, 'utf8');

    // Archive uploaded evidence files
    const evidenceManifest = [];
    if (fs.existsSync(config.uploads.dir)) {
      const entries = await fsp.readdir(config.uploads.dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || entry.name === '.gitkeep') continue;
        const src = path.join(config.uploads.dir, entry.name);
        const dest = path.join(uploadsOutDir, entry.name);
        const fileBuf = await fsp.readFile(src);
        await fsp.writeFile(dest, fileBuf);
        evidenceManifest.push({
          file: entry.name,
          bytes: fileBuf.length,
          sha256: sha256Buffer(fileBuf)
        });
      }
    }

    const sqlHash = sha256Buffer(Buffer.from(sqlContent, 'utf8'));
    const manifest = {
      created_at_utc: new Date().toISOString(),
      source_database: config.db.database,
      include_sessions: includeSessions,
      database_sql: {
        file: 'database.sql',
        bytes: Buffer.byteLength(sqlContent, 'utf8'),
        sha256: sqlHash
      },
      table_counts: tableNames.map((t) => ({ table: t, rows: tableCounts[t] || 0 })),
      evidence_files: evidenceManifest
    };

    await fsp.writeFile(path.join(targetDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    return { targetDir, manifest };
  } finally {
    await conn.end();
  }
}

if (require.main === module) {
  const outArg = process.argv.find((a) => a.startsWith('--out='));
  const baseDir = outArg ? path.resolve(process.cwd(), outArg.split('=')[1]) : undefined;
  const includeSessions = process.argv.includes('--include-sessions');

  createBackup({ baseDir, includeSessions })
    .then(({ targetDir, manifest }) => {
      const totalRows = manifest.table_counts.reduce((s, r) => s + r.rows, 0);
      console.log(
        `Backup complete: ${targetDir} (${manifest.table_counts.length} tables, ${totalRows} rows, ${manifest.evidence_files.length} evidence files)`
      );
      process.exit(0);
    })
    .catch((err) => {
      console.error('Backup failed:', err.message);
      process.exit(1);
    });
}

module.exports = { createBackup };
