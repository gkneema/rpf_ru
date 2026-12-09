const session = require('express-session');
const { query } = require('./db');

/**
 * Lightweight MySQL-backed session store compatible with express-session and Phusion Passenger.
 * Uses the shared mysql2 connection pool against the `sessions` table.
 */
class MySQLSessionStore extends session.Store {
  constructor(options = {}) {
    super();
    this.ttlMs = options.ttlMs || 8 * 60 * 60 * 1000;
    this.cleanupIntervalMs = options.cleanupIntervalMs || 15 * 60 * 1000;
    this._cleanupTimer = null;
  }

  startCleanup() {
    if (this._cleanupTimer) return;
    this._cleanupTimer = setInterval(() => {
      this.clearExpired().catch((err) => {
        console.error('[SESSION CLEANUP ERROR]', err.message);
      });
    }, this.cleanupIntervalMs);
    if (typeof this._cleanupTimer.unref === 'function') {
      this._cleanupTimer.unref();
    }
  }

  stopCleanup() {
    if (this._cleanupTimer) {
      clearInterval(this._cleanupTimer);
      this._cleanupTimer = null;
    }
  }

  _computeExpiresEpochSeconds(sess) {
    const maxAge = sess?.cookie?.maxAge;
    const ttl = typeof maxAge === 'number' && maxAge > 0 ? maxAge : this.ttlMs;
    return Math.floor((Date.now() + ttl) / 1000);
  }

  async clearExpired() {
    const nowSec = Math.floor(Date.now() / 1000);
    await query('DELETE FROM sessions WHERE expires < ?', [nowSec]);
  }

  get(sid, callback) {
    const nowSec = Math.floor(Date.now() / 1000);
    query('SELECT data, expires FROM sessions WHERE session_id = ? LIMIT 1', [sid])
      .then((rows) => {
        if (!rows || rows.length === 0) return callback(null, null);
        const row = rows[0];
        if (row.expires < nowSec) {
          return this.destroy(sid, () => callback(null, null));
        }
        const parsed = row.data ? JSON.parse(row.data) : null;
        return callback(null, parsed);
      })
      .catch((err) => callback(err));
  }

  set(sid, sess, callback) {
    const expires = this._computeExpiresEpochSeconds(sess);
    const data = JSON.stringify(sess);
    query(
      `INSERT INTO sessions (session_id, expires, data)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE expires = VALUES(expires), data = VALUES(data)`,
      [sid, expires, data]
    )
      .then(() => callback && callback(null))
      .catch((err) => callback && callback(err));
  }

  touch(sid, sess, callback) {
    const expires = this._computeExpiresEpochSeconds(sess);
    query('UPDATE sessions SET expires = ? WHERE session_id = ?', [expires, sid])
      .then(() => callback && callback(null))
      .catch((err) => callback && callback(err));
  }

  destroy(sid, callback) {
    query('DELETE FROM sessions WHERE session_id = ?', [sid])
      .then(() => callback && callback(null))
      .catch((err) => callback && callback(err));
  }
}

module.exports = { MySQLSessionStore };
