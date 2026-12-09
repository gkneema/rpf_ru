# Phase 2 Audit Report — Auth, MySQL Sessions, RBAC & Audit Logger

**Phase:** Phase 2 (Authentication, MySQL Sessions, RBAC, Scoping & Audit Logger)  
**Spec Coverage:** Sec. 5, Sec. 11, AC-17  
**Audit Date:** 2026-12-09  
**Audit Result:** **PASS (Cleared for Phase 3)**

---

## 1. Audit Checklist

| # | Audit Criterion | Status | Evidence / Verification |
|---|---|---|---|
| 1 | Passwords hashed using bcrypt (never plaintext) | **PASS** | `bcryptjs` cost 12 in `src/modules/auth/auth.service.js` & `001_roles_permissions.js`; DB hash verified matching `/^\$2[aby]\$/` in integration test |
| 2 | MySQL-backed HTTP-only `SameSite=lax` session store & session fixation regeneration | **PASS** | `MySQLSessionStore` (`src/config/sessionStore.js`) persists sessions in `sessions`; `establishAuthenticatedSession()` rotates session ID and CSRF token on login |
| 3 | CSRF enforcement on browser forms & authenticated state-changing APIs | **PASS** | `verifyCsrf` (`src/middleware/csrf.js`) uses `crypto.timingSafeEqual`; verified HTTP `403` when `_csrf` / `x-csrf-token` is omitted |
| 4 | Brute-force lockout & IP rate limiting + single-use hashed password reset tokens | **PASS** | 5 failed logins lock account (`429 ACCOUNT_LOCKED`); `requestPasswordReset` / `resetPasswordWithToken` stores SHA-256 `token_hash` and rejects reuse (`400`) |
| 5 | All 7 roles & 33 granular permissions seeded idempotently | **PASS** | `database/seeds/001_roles_permissions.js` executed cleanly via `npm run seed` |
| 6 | Server-side RBAC + county scope enforcement (`AC-17`) & soft deactivation | **PASS** | `requirePermission` returns `403 FORBIDDEN`; `requireScope` returns `403 SCOPE_FORBIDDEN`; deactivated users immediately fail stale sessions (`401`) and logins (`403`) |
| 7 | Centralized `audit_logs` with sensitive key redaction | **PASS** | `recordAudit` + `sanitizeSummary` redact `password`, `token`, `token_hash`, `password_hash`; lifecycle events verified in `audit_logs` |
| 8 | SSR UI templates (`login`, `dashboard`, `admin_users`, `audit_logs`) & strict CSP | **PASS** | External script (`public/js/admin-users.js`), no inline JS, `Africa/Nairobi` formatting, all SSR routes tested HTTP `200`/`302` |
| 9 | Automated test suite passes after final edit | **PASS** | `npm test`: **7/7 passed** (`phase1.health.test.js` + `phase2.auth.test.js`) |

---

## 2. Findings Caught & Fixed During Phase 2 Audit

1. **CSRF token rotation on login:** Added `establishAuthenticatedSession()` in `src/middleware/csrf.js` so `req.session.regenerate()` always initializes a fresh `csrfToken` inside the new authenticated session.
2. **Unauthenticated session bloat & headers-sent guard:** Restricted anonymous CSRF token allocation to `GET /login` and `GET /api/v1/auth/csrf` so stateless `GET /` and `404` probes do not write rows into MySQL `sessions`, and added `if (res.headersSent) return next(err)` in `src/middleware/errorHandler.js`.
3. **Strict county+event scope guard:** Tightened `requireScope` in `src/middleware/auth.js` so county-scoped users checking an event must also validate the event's `county_id` (`typeof getCountyId === 'function'`).

---

## 3. Gate Decision

Phase 2 passes all criteria. Cleared to proceed to **Phase 3 — Project Config, Counties, Trainer History & Targets (`FR-001`–`FR-005`, `AC-01`)**.
