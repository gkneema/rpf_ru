const mysql = require('mysql2/promise');
const config = require('./env');

let pool = null;

/**
 * Returns the shared MySQL connection pool, creating it lazily on first use.
 */
function getPool() {
  if (!pool) {
    pool = mysql.createPool({
      host: config.db.host,
      port: config.db.port,
      database: config.db.database,
      user: config.db.user,
      password: config.db.password,
      connectionLimit: config.db.connectionLimit,
      waitForConnections: true,
      queueLimit: 0,
      timezone: 'Z',
      namedPlaceholders: false,
      multipleStatements: false
    });
    // Force MySQL session timezone to UTC so DEFAULT CURRENT_TIMESTAMP / ON UPDATE match UTC_TIMESTAMP()
    pool.on('connection', (conn) => {
      conn.query("SET time_zone = '+00:00'");
    });
  }
  return pool;
}

/**
 * Executes a parameterized query against the pool.
 * @param {string} sql
 * @param {Array} params
 */
async function query(sql, params = []) {
  const [rows] = await getPool().execute(sql, params);
  return rows;
}

/**
 * Executes a callback inside an ACID database transaction.
 * Rolls back automatically if the callback throws and retries transient MySQL deadlocks.
 * @param {(conn: import('mysql2/promise').PoolConnection) => Promise<T>} fn
 * @template T
 * @returns {Promise<T>}
 */
async function withTransaction(fn, { maxRetries = 3 } = {}) {
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const conn = await getPool().getConnection();
    try {
      await conn.beginTransaction();
      const result = await fn(conn);
      await conn.commit();
      return result;
    } catch (err) {
      try {
        await conn.rollback();
      } catch (_) {
        // Preserve original error if rollback itself fails
      }
      const isDeadlock = err && (err.code === 'ER_LOCK_DEADLOCK' || err.errno === 1213);
      if (isDeadlock && attempt < maxRetries) {
        const delayMs = 25 * (attempt + 1) + Math.floor(Math.random() * 25);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      throw err;
    } finally {
      conn.release();
    }
  }
}

/**
 * Verifies live MySQL connectivity with a minimal query.
 */
async function checkDbConnection() {
  const rows = await query('SELECT 1 AS ok, UTC_TIMESTAMP() AS utc_now');
  return rows[0] || { ok: 1 };
}

/**
 * Closes the connection pool cleanly (used during shutdown and test teardown).
 */
async function closePool() {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

module.exports = {
  getPool,
  query,
  withTransaction,
  checkDbConnection,
  closePool
};
