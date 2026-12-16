const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const mysql = require('mysql2/promise');
const config = require('../src/config/env');

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function resolveLatestBackupDir(baseDir) {
  const entries = await fsp.readdir(baseDir, { withFileTypes: true });
  const dirs = entries
    .filter((e) => e.isDirectory() && e.name.startsWith('backup-'))
    .map((e) => e.name)
    .sort();
  if (dirs.length === 0) {
    throw new Error(`No backup directories found in ${baseDir}`);
  }
  return path.join(baseDir, dirs[dirs.length - 1]);
}

/**
 * Verifies backup manifest checksums and optionally executes a live SQL restore
 * into a temporary database, validating exact table-by-table row parity.
 */
async function verifyBackup({
  backupDir = null,
  baseDir = path.resolve(process.cwd(), 'backups'),
  testRestoreDb = null
} = {}) {
  const targetDir = backupDir ? path.resolve(backupDir) : await resolveLatestBackupDir(baseDir);
  const manifestPath = path.join(targetDir, 'manifest.json');
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'));

  const sqlPath = path.join(targetDir, manifest.database_sql.file);
  const sqlBuf = await fsp.readFile(sqlPath);
  if (sha256Buffer(sqlBuf) !== manifest.database_sql.sha256) {
    throw new Error('Checksum mismatch for database.sql');
  }

  for (const ev of manifest.evidence_files || []) {
    const fileBuf = await fsp.readFile(path.join(targetDir, 'uploads', ev.file));
    if (sha256Buffer(fileBuf) !== ev.sha256) {
      throw new Error(`Checksum mismatch for evidence file: ${ev.file}`);
    }
  }

  const verifiedTables = [];
  if (testRestoreDb) {
    const safeTempDb = testRestoreDb.replace(/[^a-zA-Z0-9_]/g, '');
    if (!safeTempDb || safeTempDb === config.db.database) {
      throw new Error('testRestoreDb must be a dedicated temporary database name.');
    }

    const conn = await mysql.createConnection({
      host: config.db.host,
      port: config.db.port,
      user: config.db.user,
      password: config.db.password,
      timezone: 'Z',
      multipleStatements: false
    });

    try {
      await conn.query(`DROP DATABASE IF EXISTS \`${safeTempDb}\``);
      await conn.query(`CREATE DATABASE \`${safeTempDb}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
      await conn.query(`USE \`${safeTempDb}\``);

      const statements = sqlBuf
        .toString('utf8')
        .split(/;\r?\n/)
        .map((chunk) =>
          chunk
            .split(/\r?\n/)
            .filter((line) => !line.trimStart().startsWith('--'))
            .join('\n')
            .trim()
        )
        .filter(Boolean);
      for (const stmt of statements) {
        await conn.query(stmt);
      }

      for (const item of manifest.table_counts) {
        const safeTable = `\`${item.table.replace(/`/g, '')}\``;
        const [cntRows] = await conn.query(`SELECT COUNT(*) AS cnt FROM ${safeTable}`);
        const actual = Number(cntRows[0]?.cnt || 0);
        if (actual !== Number(item.rows)) {
          throw new Error(`Restore count mismatch on table ${item.table}: expected ${item.rows}, got ${actual}`);
        }
        verifiedTables.push({ table: item.table, rows: actual });
      }
    } finally {
      await conn.query(`DROP DATABASE IF EXISTS \`${safeTempDb}\``).catch(() => {});
      await conn.end();
    }
  }

  return {
    backupDir: targetDir,
    checksumsVerified: true,
    evidenceVerifiedCount: (manifest.evidence_files || []).length,
    tablesRestoredVerified: verifiedTables.length
  };
}

if (require.main === module) {
  const dirArg = process.argv.find((a) => a.startsWith('--dir='));
  const restoreArg = process.argv.find((a) => a.startsWith('--restore-test-db='));
  const backupDir = dirArg ? dirArg.split('=')[1] : null;
  const testRestoreDb = restoreArg ? restoreArg.split('=')[1] : null;

  verifyBackup({ backupDir, testRestoreDb })
    .then((res) => {
      console.log(
        `Backup verification PASS: ${res.backupDir} (evidence=${res.evidenceVerifiedCount}, restored_tables=${res.tablesRestoredVerified})`
      );
      process.exit(0);
    })
    .catch((err) => {
      console.error('Backup verification FAILED:', err.message);
      process.exit(1);
    });
}

module.exports = { verifyBackup };
