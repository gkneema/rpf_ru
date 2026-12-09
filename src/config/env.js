const path = require('node:path');
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const NODE_ENV = process.env.NODE_ENV || 'development';
const isProduction = NODE_ENV === 'production';

if (
  isProduction &&
  (!process.env.SESSION_SECRET ||
    process.env.SESSION_SECRET.length < 32 ||
    process.env.SESSION_SECRET.includes('replace-with') ||
    process.env.SESSION_SECRET.includes('dev-only'))
) {
  throw new Error('SESSION_SECRET must be set to a strong random secret (>= 32 chars) in production.');
}

const config = {
  nodeEnv: NODE_ENV,
  isProduction,
  port: Number.parseInt(process.env.PORT || '3000', 10),
  appBaseUrl: process.env.APP_BASE_URL || 'http://localhost:3000',
  timezone: process.env.APP_TIMEZONE || 'Africa/Nairobi',
  trustProxy: Number.parseInt(process.env.TRUST_PROXY || (isProduction ? '1' : '0'), 10),
  db: {
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number.parseInt(process.env.DB_PORT || '3306', 10),
    database: process.env.DB_NAME || 'rpf_ru_grant',
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD ?? '',
    connectionLimit: Number.parseInt(process.env.DB_CONNECTION_LIMIT || '10', 10),
    createIfMissing: process.env.DB_CREATE_IF_MISSING === 'true'
  },
  session: {
    secret: process.env.SESSION_SECRET || 'dev-only-insecure-secret-replace-before-prod',
    cookieName: process.env.SESSION_COOKIE_NAME || 'grant_me.sid',
    maxAgeMs: Number.parseInt(process.env.SESSION_MAX_AGE_MS || String(8 * 60 * 60 * 1000), 10),
    maxLoginAttempts: Number.parseInt(process.env.LOGIN_MAX_ATTEMPTS || '5', 10),
    lockMinutes: Number.parseInt(process.env.LOGIN_LOCK_MINUTES || '15', 10)
  },
  uploads: {
    dir: path.resolve(process.cwd(), process.env.UPLOAD_DIR || './storage/uploads'),
    maxBytes: Number.parseInt(process.env.MAX_UPLOAD_BYTES || String(10 * 1024 * 1024), 10),
    maxFiles: Number.parseInt(process.env.MAX_UPLOAD_FILES || '5', 10)
  },
  smtp: {
    enabled: process.env.SMTP_ENABLED === 'true',
    host: process.env.SMTP_HOST || '',
    port: Number.parseInt(process.env.SMTP_PORT || '587', 10),
    secure: process.env.SMTP_SECURE === 'true',
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
    from: process.env.SMTP_FROM || 'noreply@example.org'
  }
};

module.exports = config;
