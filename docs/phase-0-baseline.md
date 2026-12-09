# Phase 0 — Baseline Architecture, Resolved Decisions & Design Specification

**Reference Specification:** [rpf_ru.docx](file:///c:/xampp/htdocs/rpf_ru/rpf_ru.docx) (v1.0, 9 December 2026)  
**Status:** Baseline Design for Phases 1–18  
**Last Updated:** 2026-12-09

---

## 1. Resolved Open Decisions (Spec Section 18) & Ambiguities

| # | Item (Sec. 18 / Spec Gap) | Baseline Decision | Configurability / Override Path |
|---|---|---|---|
| 1 | **Participating counties** | Seed 10 configurable counties (editable names/codes without code changes per `AC-01`). | `counties` table + Admin UI (`FR-002`) |
| 2 | **Substitute eligibility** | **Yes (recommended default):** A properly registered substitute who attends $\ge 1$ qualifying day of initial training is eligible for review training; the absent original invitee is not eligible. | `project_settings.substitute_eligible_for_review` (`true`/`false`) |
| 3 | **Review event duration** | Configurable number of days (`duration_days >= 1`) per event; default 1-day qualifying attendance rule unless overridden per event. | `training_events.duration_days` (`FR-018`) |
| 4 | **School visit target** | Unconfirmed numeric target: stored as `NULL` / `0` by default; dashboards display actuals and `N/A` for percentage until configured (`Sec. 8.3`). | `project_targets` (`FR-004`) |
| 5 | **Report templates** | Structured templates for `initial_training`, `review_training`, `school_visit`, and `cascading` reports capturing narrative summary, linked operational records, metrics snapshot, and evidence attachments. | `reports` + `report_versions` + `report_items` |
| 6 | **Approval authority** | **Overall Project Supervisor** approves all submitted reports (`FR-062`). **County Supervisor** may perform optional operational completeness pre-checks where configured. | `role_permissions` + `project_settings` |
| 7 | **County-level supervisors** | Optional `County Supervisor / Project Coordinator` role is **included** in the RBAC matrix and can be assigned or left unused per deployment. | `roles` / `user_roles` (Sec. 5) |
| 8 | **Teacher identifier** | `tsc_number` is optional (`NULL` allowed); when populated, normalized uppercase/trimmed `tsc_number` is `UNIQUE`. Duplicate screening falls back to normalized name + phone + email + school (`FR-011`). | `teachers.tsc_number` |
| 9 | **Evidence file limits** | Max **10 MB** per file, max **5 files** per upload action; allowed formats: `.pdf`, `.jpg`, `.jpeg`, `.png`, `.docx`, `.xlsx` (validated via extension + magic bytes). | `.env` / `project_settings` |
| 10 | **Notifications** | In-app notifications enabled by default; SMTP email optional via environment config; overdue reminders triggered via cPanel Cron CLI script (`FR-068`–`071`). | `.env` (`SMTP_*`) + `project_settings` |
| 11 | **Hosting plan & frontend** | **Backend:** Node.js LTS + Express.js + `mysql2/promise` (strict parameterized SQL + SQL migrations). **UI:** Server-rendered EJS templates + modular vanilla JS + Chart.js (lightweight on cPanel Passenger, zero heavy server-side build) backed by `/api/v1` JSON endpoints. **Sessions:** MySQL-backed `express-session`. | `src/views/` + `/api/v1` |
| 12 | **Data retention** | Soft deactivation (`is_active = 0`) only; historical training, visit, cascading, report snapshots, and audit logs are never hard-deleted (`FR-005`, Sec. 9.1). | `project_settings.retention_years` |
| 13 | **`Late/Partial` attendance weight** | Configurable (`late_partial_qualifies = false` by default, strictly honoring Sec. 8.3 `Present` rule). `Excused` never qualifies as trained. | `project_settings.late_partial_qualifies` |
| 14 | **Report linkage & approval gate** | All 4 operational activity streams (`initial_training`, `review_training`, `school_visit`, `cascading`) link to `reports` via `report_items`. Only items linked to a report with `status = 'Approved'` count toward official dashboard metrics (`FR-064`). | `reports` + `report_items` |
| 15 | **Historical category snapshotting** | `training_invitations`, `training_participants`, `cascading_sessions`, and `cascading_participants` snapshot `school_id` and `school_category_id` at activity creation so later teacher transfers do not alter historical category breakdowns. | Schema columns in Phase 7 & 12 |
| 16 | **2-visit cap & exception authority** | All non-cancelled `school_visits` (including drafts/pending) count toward the 2-visit guard when scheduling/creating a 3rd visit; official visit counts only count `Approved` reports. Only `Overall Project Supervisor` or `Super Administrator` can authorize a 3rd-visit exception (`FR-045`). | `school_visits.is_exception` + RBAC |
| 17 | **Master Trainer handover** | Only 1 active Master Trainer (`end_date IS NULL`) per county at a time. On reassignment, the incoming active county Master Trainer automatically gains edit access to in-flight county `Draft`/`Correction Required` records while retaining original `created_by` attribution. | `master_trainer_assignments` + scoping middleware |

---

## 2. Formal RBAC Permission Matrix (7 Roles)

Scope Legend: **G** = Global (all counties), **C** = Assigned County/Counties only, **E** = Assigned Event(s) / County events, **—** = Denied (`403 Forbidden`).

| Capability / Module | Super Admin | Overall Supervisor | County Supervisor | Master Trainer | Logistics Admin | M&E Officer | Read-Only Viewer |
|---|---|---|---|---|---|---|---|
| Manage Users, Roles & Project Settings (`FR-001`) | G | — | — | — | — | — | — |
| Manage Counties, Targets & Trainer Assignments (`FR-002`–`005`) | G | Read (G) / Edit Targets | Read (C) | Read (C) | Read (E) | Read (G/C) | Read (G/C) |
| Schools Register: View / Create / Edit (`FR-006`–`009`) | G | Read (G) | Read (C) | CRUD (C) | Read / Create (C) | Read (G/C) | Read (G/C) |
| Teachers Register: View / Create / Edit (`FR-010`–`014`) | G | Read (G) | Read (C) | CRUD (C) | Read / Create sub (C) | Read (G/C) | Read (G/C) |
| Bulk CSV/Excel Imports (`FR-075`–`076`) | G | — | — | C | — | — | — |
| Training Events & Invitations (`FR-015`–`020`) | G | Read (G) | Read (C) | CRUD (C) | Read / Manage Event (E) | Read (G/C) | Read (G/C) |
| Rooms, Capacities, Check-In & Transfers (`FR-031`–`038`) | G | Read (G) | Read (C) | View (C) | CRUD (E) | Read (G/C) | — |
| Substitutions & Daily Attendance (`FR-021`–`029`) | G | Read (G) | Read (C) | View / Verify (C) | CRUD (E) | Read (G/C) | — |
| Attendance / Substitution Exception Correction (`FR-030`) | G | G | — | Request (C) | Apply w/ Reason (E) | — | — |
| Review Eligibility Override (`FR-039`) | G | G | — | Request (C) | — | — | — |
| School Visits & Follow-up Actions (`FR-043`–`049`) | G | Read (G) | Read (C) | CRUD (C) | — | Read (G/C) | Read (G/C) |
| 3rd School Visit Exception (`FR-045`) | G | Grant (G) | — | — | — | — | — |
| Curriculum Cascading (`FR-050`–`058`) | G | Read (G) | Read (C) | CRUD (C) | — | Read (G/C) | Read (G/C) |
| Submit / Edit Draft & Correction Reports (`FR-059`–`061`) | G | — | Pre-review note (C) | C | — | — | — |
| Approve / Return / Reopen Reports (`FR-062`–`065`) | G (Reopen) | G (All) | — | — | — | — | — |
| Upload / Download Private Evidence (`FR-066`) | G | Read (G) | Read (C) | Upload/Read (C) | Upload/Read (E) | Read (G/C) | — |
| Dashboards: Official & Provisional (`Sec. 8`) | G | G | C | C | E (Ops only) | G/C | Official only (G/C) |
| Export CSV/Excel/PDF (`FR-073`–`074`) | G | G | C | C | E (Attendance) | G/C | Official only (G/C) |
| Audit Logs Viewer (`Sec. 11`) | G | Read (G) | — | — | — | Read (G/C) | — |

> [!NOTE]
> Every route enforces both **permission check** (`requirePermission('module:action')`) and **resource scope check** (`county_id` or `event_id` membership). Hiding UI controls is purely visual and never replaces server-side checks.

---

## 3. MySQL 8.x Relational Schema Blueprint (Covering All 28 Sec. 9 Entities)

All tables use `ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`, `BIGINT UNSIGNED AUTO_INCREMENT` PKs, UTC `DATETIME` timestamps (`created_at`, `updated_at`), and explicit foreign keys (`ON DELETE RESTRICT` on historical references).

1. **Identity & Access:**
   * `users` (`id`, `full_name`, `email` UNIQUE, `password_hash`, `phone`, `scope_type` ENUM(`global`,`county`,`event`), `is_active`, `failed_login_attempts`, `locked_until`, `last_login_at`)
   * `roles` (`id`, `code` UNIQUE, `name`, `description`)
   * `permissions` (`id`, `code` UNIQUE, `module`, `description`)
   * `role_permissions` (`role_id`, `permission_id` PK)
   * `user_roles` (`id`, `user_id`, `role_id`, `county_id` NULL, `event_id` NULL, `is_active`)
   * `user_password_resets` (`id`, `user_id`, `token_hash` UNIQUE, `expires_at`, `used_at`)
   * `sessions` (`session_id` PK, `expires`, `data` — MySQL session store)
2. **Governance & Targets:**
   * `project_settings` (`setting_key` PK, `setting_value`, `value_type`, `updated_by`, `updated_at`)
   * `counties` (`id`, `code` UNIQUE, `name` UNIQUE, `is_active`)
   * `master_trainer_assignments` (`id`, `county_id` FK, `user_id` FK, `start_date`, `end_date` NULL, `assigned_by` FK, `notes`)
   * `school_categories` (`id`, `code` UNIQUE, `name` UNIQUE, `is_active`)
   * `project_targets` (`id`, `indicator_code`, `county_id` FK NULL, `school_category_id` FK NULL, `reporting_period`, `target_value`, `effective_date`, `created_by` FK)
3. **Master Registers & Bulk Imports:**
   * `schools` (`id`, `county_id` FK, `school_category_id` FK, `institution_code` NULL, `name`, `normalized_name`, `sub_county`, `contact_name`, `contact_phone`, `contact_email`, `is_active`; INDEX `(county_id, normalized_name)`, UNIQUE `(institution_code)` when non-null)
   * `teachers` (`id`, `tsc_number` NULL UNIQUE, `full_name`, `normalized_name`, `phone`, `email`, `school_id` FK, `school_category_id` FK, `teaching_grades`, `subject_area`, `is_active`; INDEX `(school_id)`, `(phone)`, `(email)`)
   * `imports` (`id`, `import_type` ENUM(`schools`,`teachers`), `original_filename`, `status`, `total_rows`, `created_count`, `updated_count`, `skipped_count`, `error_count`, `uploaded_by` FK)
   * `import_rows` (`id`, `import_id` FK, `row_number`, `raw_json`, `action`, `error_message`, `entity_id` NULL)
4. **Training, Rooms, Attendance & Eligibility:**
   * `training_events` (`id`, `event_type` ENUM(`initial`,`review`), `parent_initial_event_id` FK NULL, `county_id` FK, `school_category_id` FK NULL, `title`, `venue`, `start_date`, `end_date`, `duration_days`, `status` ENUM(`planned`,`active`,`closed`,`cancelled`), `created_by` FK)
   * `training_days` (`id`, `event_id` FK, `day_number`, `session_date`, UNIQUE `(event_id, day_number)`)
   * `training_invitations` (`id`, `event_id` FK, `teacher_id` FK, `school_id_snapshot` FK, `school_category_id_snapshot` FK, `invitation_status` ENUM(`invited`,`confirmed`,`replaced`,`cancelled`), UNIQUE `(event_id, teacher_id)`)
   * `training_participants` (`id`, `event_id` FK, `invitation_id` FK NULL, `teacher_id` FK, `school_id_snapshot` FK, `school_category_id_snapshot` FK, `participation_type` ENUM(`invitee`,`substitute`,`exception`), `checked_in_at`, `checked_in_by` FK, UNIQUE `(event_id, teacher_id)`)
   * `teacher_substitutions` (`id`, `event_id` FK, `invitation_id` FK UNIQUE, `original_teacher_id` FK, `substitute_teacher_id` FK, `participant_id` FK, `reason`, `verified_by` FK, `verified_at`)
   * `training_rooms` (`id`, `event_id` FK, `room_name`, `capacity`, `school_category_id` FK NULL, UNIQUE `(event_id, room_name)`)
   * `room_allocations` (`id`, `event_id` FK, `room_id` FK, `participant_id` FK, `is_active` TINYINT(1), `allocated_at`, `allocated_by` FK, `released_at` NULL, `release_reason` NULL) — *Enforce single active allocation per `(event_id, participant_id)` via generated/unique key or transactional lock.*
   * `training_attendance` (`id`, `event_id` FK, `training_day_id` FK, `participant_id` FK, `status` ENUM(`Present`,`Absent`,`Late/Partial`,`Excused`), `recorded_by` FK, `recorded_at`, `correction_reason` NULL, UNIQUE `(training_day_id, participant_id)`)
   * `review_eligibility` (`id`, `initial_event_id` FK, `teacher_id` FK, `is_eligible` TINYINT(1), `basis_type` ENUM(`attended_initial`,`substitute_attended`,`authorized_exception`,`ineligible`), `qualifying_days_json`, `exception_reason` NULL, `authorized_by` FK NULL, UNIQUE `(initial_event_id, teacher_id)`)
5. **School Visits & Cascading:**
   * `school_visits` (`id`, `school_id` FK, `county_id` FK, `master_trainer_id` FK, `visit_date`, `visit_sequence`, `purpose`, `observations`, `implementation_status`, `recommendations`, `is_exception` TINYINT(1), `exception_reason` NULL, `exception_approved_by` FK NULL, `status` ENUM(`active`,`cancelled`), `created_by` FK)
   * `visit_follow_up_actions` (`id`, `visit_id` FK, `action_description`, `owner_name`, `due_date`, `status` ENUM(`open`,`in_progress`,`completed`,`overdue`), `completion_notes`, `completed_at` NULL)
   * `cascading_sessions` (`id`, `county_id` FK, `school_id_snapshot` FK, `school_category_id_snapshot` FK, `conducting_teacher_id` FK, `session_date`, `topics_covered`, `reported_participant_count`, `notes`, `duplicate_flag_reason` NULL, `entered_by` FK)
   * `cascading_participants` (`id`, `session_id` FK, `recipient_teacher_id` FK, `school_id_snapshot` FK, `school_category_id_snapshot` FK, UNIQUE `(session_id, recipient_teacher_id)`)
6. **Reports, Evidence, Notifications & Audit:**
   * `reports` (`id`, `report_type` ENUM(`initial_training`,`review_training`,`school_visit`,`cascading`), `county_id` FK, `title`, `owner_user_id` FK, `status` ENUM(`Draft`,`Submitted - Pending Approval`,`Correction Required`,`Resubmitted`,`Approved`), `current_version` INT, `is_locked` TINYINT(1), `approved_at` NULL, `approved_by` FK NULL)
   * `report_items` (`id`, `report_id` FK, `entity_type` ENUM(`training_event`,`school_visit`,`cascading_session`), `entity_id` BIGINT UNSIGNED, UNIQUE `(entity_type, entity_id)`)
   * `report_versions` (`id`, `report_id` FK, `version_number`, `payload_json`, `submitted_by` FK, `submitted_at`, UNIQUE `(report_id, version_number)`)
   * `report_reviews` (`id`, `report_id` FK, `version_number`, `reviewer_id` FK, `action` ENUM(`approved`,`returned_for_correction`,`reopened`), `comments`, `reviewed_at`)
   * `documents` (`id`, `entity_type`, `entity_id`, `original_name`, `stored_name`, `mime_type`, `byte_size`, `uploaded_by` FK, `created_at`)
   * `notifications` (`id`, `user_id` FK, `notification_type`, `title`, `message`, `link_url`, `is_read` TINYINT(1), `email_status` ENUM(`none`,`pending`,`sent`,`failed`), `created_at`)
   * `audit_logs` (`id`, `actor_user_id` FK NULL, `action`, `entity_type`, `entity_id` NULL, `summary_json` NULL, `ip_address`, `created_at`; INDEX `(entity_type, entity_id)`, `(actor_user_id, created_at)`)

---

## 4. `/api/v1` API & Response Envelope Standard

* **Success JSON:**
  ```json
  {
    "success": true,
    "data": {},
    "meta": { "page": 1, "limit": 25, "total": 100 }
  }
  ```
* **Error JSON:**
  ```json
  {
    "success": false,
    "error": {
      "code": "CAPACITY_EXCEEDED",
      "message": "Room capacity reached",
      "details": []
    }
  }
  ```
* **Standard Status Codes:** `200` OK, `201` Created, `400` Bad Request, `401` Unauthenticated, `403` Forbidden (RBAC/County scope failure), `404` Not Found, `409` Conflict (duplicate TSC/check-in/capacity/visit cap), `422` Validation Error, `429` Rate Limited, `500` Server Error.
* **Timestamps:** All API payloads and DB columns store UTC ISO-8601 (`YYYY-MM-DDTHH:mm:ssZ`); server-rendered views and export reports format display times in `Africa/Nairobi`.
