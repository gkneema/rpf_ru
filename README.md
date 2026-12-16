# Grant M&E System (`grant-me-system`)

Grant Implementation Management, Monitoring, and Evaluation System for the **Computing Curriculum Teacher Training Grant** (Riara University / RPF).

Built with **Node.js**, **Express.js**, **EJS**, and **MySQL 8.x** (`mysql2/promise`), designed for both local development (XAMPP / standalone MySQL) and cPanel Passenger deployment.

## Current Phase Status

<!-- AUTO:PHASE_STATUS:START -->
- **Project Version:** `v1.0.0`
- **Node.js Requirement:** `>=20.0.0`
- **Latest Completed Phase:** **Phase 18** — End-to-End Acceptance, Scale QA, cPanel Runbook & Final Handover (PASS (Production Ready — All Phases 0–18 Complete))
- **Completed Phases:** 19 audited phase(s) (`Phase 0` through `Phase 18`)
<!-- AUTO:PHASE_STATUS:END -->

---

## Prerequisites

- **Git**
- **Node.js** `>= 20.0.0` (LTS recommended) and **npm**
- **MySQL 8.x** (e.g., via **XAMPP** on Windows or a local/hosted MySQL server)

---

## 1. Clone the Project

```bash
git clone https://github.com/glearnhub/rpf_ru.git
cd rpf_ru
```

---

## 2. Install Dependencies

```bash
npm install
```

> **Windows PowerShell note:** If script execution policy blocks `npm.ps1`, run `npm.cmd install` (and `npm.cmd run <script>`) instead.

Running `npm install` also triggers `prepare` (`scripts/setup-hooks.js`), which automatically enables the repository's `.githooks` directory so `README.md` stays synced on phase commits.

---

## 3. Configure the Environment (`.env`)

1. Copy `.env.example` to `.env`:

   **Linux / macOS / Git Bash:**
   ```bash
   cp .env.example .env
   ```

   **Windows PowerShell:**
   ```powershell
   Copy-Item .env.example .env
   ```

2. Generate a strong `SESSION_SECRET` (at least 32 random characters; mandatory in production):

   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

3. Update `.env` with your local or production MySQL credentials, `APP_BASE_URL`, and `SESSION_SECRET`.

### Environment Variables Reference

<!-- AUTO:ENV_VARS:START -->
| Section | Variable | Example Default |
|---|---|---|
| Application | `NODE_ENV` | `development` |
| Application | `PORT` | `3000` |
| Application | `APP_BASE_URL` | `http://localhost:3000` |
| Application | `APP_TIMEZONE` | `Africa/Nairobi` |
| Application | `TRUST_PROXY` | `0` |
| MySQL Database | `DB_HOST` | `127.0.0.1` |
| MySQL Database | `DB_PORT` | `3306` |
| MySQL Database | `DB_NAME` | `rpf_ru_grant` |
| MySQL Database | `DB_USER` | `root` |
| MySQL Database | `DB_PASSWORD` | *(empty)* |
| MySQL Database | `DB_CONNECTION_LIMIT` | `10` |
| MySQL Database | `DB_CREATE_IF_MISSING` | `true` |
| Session & Security | `SESSION_SECRET` | `replace-with-at-least-32-random-characters` |
| Session & Security | `SESSION_COOKIE_NAME` | `grant_me.sid` |
| Session & Security | `SESSION_MAX_AGE_MS` | `28800000` |
| Session & Security | `LOGIN_MAX_ATTEMPTS` | `5` |
| Session & Security | `LOGIN_LOCK_MINUTES` | `15` |
| Evidence File Storage (keep outside public web root) | `UPLOAD_DIR` | `./storage/uploads` |
| Evidence File Storage (keep outside public web root) | `MAX_UPLOAD_BYTES` | `10485760` |
| Evidence File Storage (keep outside public web root) | `MAX_UPLOAD_FILES` | `5` |
| Optional Email Notifications | `SMTP_ENABLED` | `false` |
| Optional Email Notifications | `SMTP_HOST` | *(empty)* |
| Optional Email Notifications | `SMTP_PORT` | `587` |
| Optional Email Notifications | `SMTP_SECURE` | `false` |
| Optional Email Notifications | `SMTP_USER` | *(empty)* |
| Optional Email Notifications | `SMTP_PASS` | *(empty)* |
| Optional Email Notifications | `SMTP_FROM` | `noreply@example.org` |
<!-- AUTO:ENV_VARS:END -->

> **Security note:** `.env` is excluded from Git via `.gitignore`. Never commit real credentials or production secrets.

---

## 4. Database Setup, Migrations & Seeding

1. Ensure MySQL is running (e.g., start **MySQL** in the XAMPP Control Panel on `127.0.0.1:3306`).
2. Keep `DB_CREATE_IF_MISSING=true` in `.env` (for local development) so the migration runner creates the database automatically if it does not exist yet.
3. Run migrations and seeds:

```bash
npm run migrate
npm run seed
```

### Default Seeded Super Admin Login (Development Only)

When the `users` table is empty in non-production environments, `database/seeds/001_roles_permissions.js` bootstraps an initial **SA (Super Admin)** account:

- **Email:** `admin@grantme.local` (override with `SEED_ADMIN_EMAIL`)
- **Password:** `ChangeMe123!` (override with `SEED_ADMIN_PASSWORD`; required explicitly in production)

Change this password immediately after first login.

<!-- AUTO:MIGRATIONS:START -->
### SQL Migrations (`database/migrations/`)
- [`001_init_core_identity.sql`](database/migrations/001_init_core_identity.sql)
- [`002_security_session_version.sql`](database/migrations/002_security_session_version.sql)
- [`003_governance_counties_targets.sql`](database/migrations/003_governance_counties_targets.sql)
- [`004_schools_register.sql`](database/migrations/004_schools_register.sql)
- [`005_teachers_register.sql`](database/migrations/005_teachers_register.sql)
- [`006_bulk_imports.sql`](database/migrations/006_bulk_imports.sql)
- [`007_training_events_invitations.sql`](database/migrations/007_training_events_invitations.sql)
- [`008_training_logistics_rooms_substitutions.sql`](database/migrations/008_training_logistics_rooms_substitutions.sql)
- [`009_training_attendance.sql`](database/migrations/009_training_attendance.sql)
- [`010_review_eligibility.sql`](database/migrations/010_review_eligibility.sql)
- [`011_school_visits.sql`](database/migrations/011_school_visits.sql)
- [`012_curriculum_cascading.sql`](database/migrations/012_curriculum_cascading.sql)
- [`013_reports_workflow.sql`](database/migrations/013_reports_workflow.sql)
- [`014_evidence_documents.sql`](database/migrations/014_evidence_documents.sql)
- [`015_notifications.sql`](database/migrations/015_notifications.sql)
- [`016_school_phase_special_school.sql`](database/migrations/016_school_phase_special_school.sql)

### Seed Scripts (`database/seeds/`)
- [`000_placeholder.js`](database/seeds/000_placeholder.js)
- [`001_roles_permissions.js`](database/seeds/001_roles_permissions.js)
- [`002_governance_defaults.js`](database/seeds/002_governance_defaults.js)
<!-- AUTO:MIGRATIONS:END -->

---

## 5. Run the Application

### Development (with auto-restart on file changes)

```bash
npm run dev
```

### Standard / Production Start

```bash
npm start
```

The server listens on `http://localhost:3000` by default (configurable via `PORT` in `.env`).

### Verify Health & Run Tests

- **Health endpoint:** `GET http://localhost:3000/api/v1/health` (returns HTTP `200` when Express and MySQL are connected)
- **Automated test suite:**
  ```bash
  npm test
  ```

---

## 6. Production / cPanel Passenger Deployment

- **Application startup file (Passenger):** `app.js` (exports the configured Express app without binding a port manually)
- **Standalone Node entrypoint:** `server.js` (binds `PORT` with graceful `SIGTERM`/`SIGINT` shutdown)
- Set `NODE_ENV=production`, `TRUST_PROXY=1`, a strong 32+ character `SESSION_SECRET`, and `DB_CREATE_IF_MISSING=false` (pre-create the database in cPanel MySQL Databases).
- Ensure `UPLOAD_DIR` (`./storage/uploads`) stays outside the public web root and is writable by the Node process.
- Run `npm run migrate` and `SEED_ADMIN_EMAIL=... SEED_ADMIN_PASSWORD=... npm run seed` once after initial deployment.

---

## 7. Project Structure

```text
.
├── app.js                     # cPanel Passenger Express entrypoint
├── server.js                  # Local / standalone HTTP server entrypoint
├── .env.example               # Environment configuration template
├── database/
│   ├── migrate.js             # Idempotent SQL migration runner
│   ├── seed.js                # Database seed runner
│   ├── migrations/            # Ordered SQL migration scripts
│   └── seeds/                 # Role, permission & bootstrap seed scripts
├── docs/
│   ├── phase-0-baseline.md    # Baseline architecture & RBAC specification
│   └── audits/                # Per-phase audit reports (phase-N-audit.md)
├── public/                    # Static CSS & client-side JS assets
├── scripts/
│   ├── update-readme.js       # Automatic README phase & metadata synchronizer
│   └── setup-hooks.js         # Installs .githooks path into local git config
├── src/
│   ├── app.js                 # Express app factory (security, sessions, routes)
│   ├── config/                # Environment, MySQL pool & MySQL session store
│   ├── middleware/            # Auth, RBAC, CSRF, security headers, error handler
│   ├── modules/               # Domain feature modules
│   ├── routes/                # Versioned /api/v1 router
│   ├── utils/                 # API response & date helpers
│   └── views/                 # Server-rendered EJS templates
├── storage/uploads/           # Private evidence uploads (outside public/)
└── tests/                     # Node built-in test runner suites
```

---

## 8. Implemented Modules & API Endpoints

<!-- AUTO:MODULES:START -->
### Feature Modules (`src/modules/`)
| Module | Files |
|---|---|
| `attendance` | `attendance.routes.js`, `attendance.service.js` |
| `audit` | `audit.routes.js`, `audit.service.js` |
| `auth` | `auth.pages.js`, `auth.routes.js`, `auth.service.js` |
| `cascading` | `cascading.routes.js`, `cascading.service.js` |
| `counties` | `counties.routes.js`, `counties.service.js` |
| `dashboard` | `dashboard.routes.js`, `dashboard.service.js` |
| `eligibility` | `eligibility.routes.js`, `eligibility.service.js` |
| `evidence` | `evidence.routes.js`, `evidence.service.js` |
| `exports` | `exports.routes.js`, `exports.service.js` |
| `imports` | `imports.routes.js`, `imports.service.js` |
| `logistics` | `logistics.routes.js`, `logistics.service.js` |
| `notifications` | `notifications.routes.js`, `notifications.service.js` |
| `reports` | `reports.routes.js`, `reports.service.js` |
| `schools` | `schools.routes.js`, `schools.service.js` |
| `settings` | `settings.routes.js`, `settings.service.js` |
| `targets` | `targets.routes.js`, `targets.service.js` |
| `teachers` | `teachers.routes.js`, `teachers.service.js` |
| `training` | `training.routes.js`, `training.service.js` |
| `users` | `users.routes.js`, `users.service.js` |
| `visits` | `visits.routes.js`, `visits.service.js` |

### Mounted API Routes (`src/routes/api.v1.js`)
| Type | Endpoint |
|---|---|
| `GET` | `/api/v1/health` |
| `MOUNT` | `/api/v1/auth` |
| `MOUNT` | `/api/v1/users` |
| `MOUNT` | `/api/v1/audit-logs` |
| `MOUNT` | `/api/v1/settings` |
| `MOUNT` | `/api/v1/counties` |
| `MOUNT` | `/api/v1/targets` |
| `MOUNT` | `/api/v1/schools` |
| `MOUNT` | `/api/v1/teachers` |
| `MOUNT` | `/api/v1/imports` |
| `MOUNT` | `/api/v1/training-events` |
| `MOUNT` | `/api/v1/logistics` |
| `MOUNT` | `/api/v1/attendance` |
| `MOUNT` | `/api/v1/eligibility` |
| `MOUNT` | `/api/v1/visits` |
| `MOUNT` | `/api/v1/cascading` |
| `MOUNT` | `/api/v1/reports` |
| `MOUNT` | `/api/v1/evidence` |
| `MOUNT` | `/api/v1/dashboard` |
| `MOUNT` | `/api/v1/notifications` |
| `MOUNT` | `/api/v1/exports` |
<!-- AUTO:MODULES:END -->

---

## 9. Scripts & Test Suites

<!-- AUTO:SCRIPTS:START -->
### npm Scripts (`package.json`)
| Command | Script |
|---|---|
| `npm run start` | `node server.js` |
| `npm run dev` | `node --watch server.js` |
| `npm run migrate` | `node database/migrate.js` |
| `npm run postmigrate` | `node scripts/update-readme.js --quiet` |
| `npm run seed` | `node database/seed.js` |
| `npm run readme:update` | `node scripts/update-readme.js` |
| `npm run readme:check` | `node scripts/update-readme.js --check` |
| `npm run reminders:run` | `node scripts/send-reminders.js` |
| `npm run backup` | `node scripts/backup-system.js` |
| `npm run restore:verify` | `node scripts/verify-backup.js` |
| `npm run hooks:install` | `node scripts/setup-hooks.js` |
| `npm run prepare` | `node scripts/setup-hooks.js` |
| `npm run test` | `node --test --test-concurrency=1 tests/*.test.js` |

### Automated Test Suites (`tests/`)
- [`phase1.health.test.js`](tests/phase1.health.test.js)
- [`phase10.eligibility.test.js`](tests/phase10.eligibility.test.js)
- [`phase11.visits.test.js`](tests/phase11.visits.test.js)
- [`phase12.cascading.test.js`](tests/phase12.cascading.test.js)
- [`phase13.reports.test.js`](tests/phase13.reports.test.js)
- [`phase14.evidence.test.js`](tests/phase14.evidence.test.js)
- [`phase15.dashboard.test.js`](tests/phase15.dashboard.test.js)
- [`phase16.notifications.test.js`](tests/phase16.notifications.test.js)
- [`phase17.exports.test.js`](tests/phase17.exports.test.js)
- [`phase18.acceptance_qa.test.js`](tests/phase18.acceptance_qa.test.js)
- [`phase2.auth.test.js`](tests/phase2.auth.test.js)
- [`phase2.security_ui.test.js`](tests/phase2.security_ui.test.js)
- [`phase3.governance.test.js`](tests/phase3.governance.test.js)
- [`phase4.schools.test.js`](tests/phase4.schools.test.js)
- [`phase5.teachers.test.js`](tests/phase5.teachers.test.js)
- [`phase6.imports.test.js`](tests/phase6.imports.test.js)
- [`phase7.training_events.test.js`](tests/phase7.training_events.test.js)
- [`phase8.logistics.test.js`](tests/phase8.logistics.test.js)
- [`phase9.attendance.test.js`](tests/phase9.attendance.test.js)
- [`readme.sync.test.js`](tests/readme.sync.test.js)
<!-- AUTO:SCRIPTS:END -->

---

## 10. Phase Completion History

This table is automatically generated from [`docs/audits/phase-*-audit.md`](docs/audits/) after every phase.

<!-- AUTO:PHASE_HISTORY:START -->
| Phase | Summary | Spec Coverage | Audit Date | Result | Audit Report |
|---|---|---|---|---|---|
| Phase 0 | Baseline Design & Open Decisions | Baseline / Spec Sec. 18 | 2026-12-09 | PASS (Ready for Phase 1) | [phase-0-audit.md](docs/audits/phase-0-audit.md) |
| Phase 1 | Scaffold, Database Pool & Migrations | Sec. 10.1–10.5, Sec. 9.1 | 2026-12-09 | PASS (Cleared for Phase 2) | [phase-1-audit.md](docs/audits/phase-1-audit.md) |
| Phase 2 | Auth, MySQL Sessions, RBAC, Security Hardening & Motion UI | Sec. 5, Sec. 11, Sec. 12, Sec. 13, AC-17 | 2026-12-09 | PASS (Cleared for Phase 3) | [phase-2-audit.md](docs/audits/phase-2-audit.md) |
| Phase 3 | Project Config, Counties, Trainer History & Targets | FR-001–FR-005, AC-01, Sec. 8.3, Sec. 9 | 2026-12-09 | PASS (Cleared for Phase 4) | [phase-3-audit.md](docs/audits/phase-3-audit.md) |
| Phase 4 | Central School Register & Duplicate Screening | FR-006–FR-009, FR-005, AC-17, Sec. 9 | 2026-12-09 | PASS (Cleared for Phase 5) | [phase-4-audit.md](docs/audits/phase-4-audit.md) |
| Phase 5 | Central Teacher Register, TSC Normalization & Duplicate Screening | FR-010–FR-014, FR-005, AC-17, Sec. 9, Sec. 18 #8 | 2026-12-09 | PASS (Cleared for Phase 6) | [phase-5-audit.md](docs/audits/phase-5-audit.md) |
| Phase 6 | Bulk CSV/Excel Imports for Schools & Teachers | FR-075–FR-076, AC-17, Sec. 9, Sec. 18 #9 | 2026-12-09 | PASS (Cleared for Phase 7) | [phase-6-audit.md](docs/audits/phase-6-audit.md) |
| Phase 7 | Training Events, Days & Invitations | FR-015–FR-020, AC-17, Sec. 9, Sec. 18 #3, Phase 0 #15 | 2026-12-09 | PASS (Cleared for Phase 8) | [phase-7-audit.md](docs/audits/phase-7-audit.md) |
| Phase 8 | Event Rooms, Capacities, Check-In, Substitutions & Room Transfers | FR-021–FR-025, FR-031–FR-038, AC-17, Sec. 9, Phase 0 Audit Note #2 | 2026-12-09 | PASS (Cleared for Phase 9) | [phase-8-audit.md](docs/audits/phase-8-audit.md) |
| Phase 9 | Daily Attendance Tracking & Audited Attendance Corrections | FR-026–FR-030, Sec. 8.3, Sec. 9, Phase 0 #13 | 2026-12-09 | PASS (Cleared for Phase 10) | [phase-9-audit.md](docs/audits/phase-9-audit.md) |
| Phase 10 | Review Training Eligibility Computation & Exception Overrides | FR-039–FR-042, Sec. 8.3, Sec. 9, Sec. 18 #2, Phase 0 #13 | 2026-12-09 | PASS (Cleared for Phase 11) | [phase-10-audit.md](docs/audits/phase-10-audit.md) |
| Phase 11 | School Visits, 2-Visit Cap, Exception Authority & Follow-Up Actions | FR-043–FR-049, AC-17, Sec. 9, Phase 0 #16 | 2026-12-09 | PASS (Cleared for Phase 12) | [phase-11-audit.md](docs/audits/phase-11-audit.md) |
| Phase 12 | Curriculum Cascading Sessions, Recipients & Duplicate Flagging | FR-050–FR-058, AC-17, Sec. 9, Phase 0 #15 | 2026-12-09 | PASS (Cleared for Phase 13) | [phase-12-audit.md](docs/audits/phase-12-audit.md) |
| Phase 13 | Reports Submission, Versioning, Approval Workflow & Locking | FR-059–FR-065, AC-17, Sec. 9, Phase 0 #5, #6, #14 | 2026-12-09 | PASS (Cleared for Phase 14) | [phase-13-audit.md](docs/audits/phase-13-audit.md) |
| Phase 14 | Private Supporting Evidence Uploads & Authorized Downloads | FR-066–FR-067, AC-17, Sec. 9, Sec. 18 #9 | 2026-12-09 | PASS (Cleared for Phase 15) | [phase-14-audit.md](docs/audits/phase-14-audit.md) |
| Phase 15 | Official Approved vs. Provisional Dashboards & Chart.js Analytics | Sec. 8, FR-064, FR-072, AC-17, Phase 0 #4, #14, #15 | 2026-12-09 | PASS (Cleared for Phase 16) | [phase-15-audit.md](docs/audits/phase-15-audit.md) |
| Phase 16 | In-App Notifications, Optional SMTP Email & Overdue Reminder Cron CLI | FR-068, FR-069, FR-070, FR-071, Phase 0 Design Note #3 | 2026-12-09 | PASS (Cleared for Phase 17) | [phase-16-audit.md](docs/audits/phase-16-audit.md) |
| Phase 17 | Excel/CSV & PDF Exports for Dashboards and Registers | FR-073, FR-074, Sec. 2 RBAC Matrix, Sec. 4 EAT Timestamp Formatting | 2026-12-09 | PASS (Cleared for Phase 18) | [phase-17-audit.md](docs/audits/phase-17-audit.md) |
| Phase 18 | End-to-End Acceptance, Scale QA, cPanel Runbook & Final Handover | AC-01–AC-18, Sec. 11, Sec. 13, Sec. 14, Sec. 15.1, Sec. 16.1 | 2026-12-12 | PASS (Production Ready — All Phases 0–18 Complete) | [phase-18-audit.md](docs/audits/phase-18-audit.md) |
<!-- AUTO:PHASE_HISTORY:END -->

---

## 11. Automatic README Updates After Every Phase

`README.md` stays up to date automatically via [`scripts/update-readme.js`](scripts/update-readme.js), which refreshes all `<!-- AUTO:*:START --> ... <!-- AUTO:*:END -->` sections from live repository state (phase audit reports, `.env.example`, `src/modules/`, `src/routes/api.v1.js`, `database/migrations/`, `database/seeds/`, `package.json`, and `tests/`).

Automatic sync triggers:

1. **Git pre-commit hook (`.githooks/pre-commit`)**: Enabled automatically on `npm install` (or manually via `npm run hooks:install`). Whenever a commit touches `docs/audits/`, `database/`, `src/modules/`, `src/routes/`, `tests/`, `package.json`, or `.env.example`, it regenerates and stages `README.md`.
2. **Post-migration hook (`postmigrate`)**: Running `npm run migrate` automatically syncs `README.md`.
3. **Test suite enforcement (`tests/readme.sync.test.js`)**: Running `npm test` verifies that `README.md` matches the latest phase state (`npm run readme:check`).
4. **Workspace agent rule (`.agents/rules/readme-phase-sync.md`)**: Ensures AI-assisted phase completions always update and verify `README.md`.
5. **Manual run anytime**:
   ```bash
   npm run readme:update   # Sync README.md
   npm run readme:check    # Verify README.md is up to date (CI / audit gate)
   ```
