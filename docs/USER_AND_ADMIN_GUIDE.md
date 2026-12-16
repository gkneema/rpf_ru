# User & Administrator Guide — RU RPF

**System:** RU RPF — Computing Curriculum Teacher Training Grant Implementation, Monitoring & Evaluation System

---

## 1. User Roles & Capabilities (Spec Sec. 5)

| Role | Primary Responsibilities | Access Scope |
|---|---|---|
| **SA** (`super_admin`) | System settings, user accounts, role/county assignments, counties, targets, backups, audit logs | Global (all counties) |
| **Overall Project Supervisor** (`overall_supervisor`) | Review & approve/return/reopen reports, authorize 3rd school visit exceptions & eligibility overrides, monitor consolidated dashboards | Global (all counties) |
| **County Supervisor** (`county_supervisor`) | Monitor assigned county activities, check operational completeness, view county dashboards & exports | Assigned county/counties |
| **Master Trainer** (`master_trainer`) | Manage county schools & teachers, run bulk imports, create training events, record school visits & cascading, submit/resubmit reports | Assigned county |
| **Logistics Administrator** (`logistics_admin`) | Configure event rooms & capacities, check in invitees, register substitutes, transfer rooms, record daily attendance | Assigned events / county |
| **M&E Officer** (`me_officer`) | Monitor indicator quality, inspect official/provisional dashboards, generate exports, inspect audit trails | Global or assigned county |
| **Read-only Viewer** (`read_only_viewer`) | View and export **Approved** official dashboards and registers only (provisional views blocked) | Configured global/county scope |

---

## 2. Core Workflows

### A. Initial Setup (`SA`)
1. Sign in at `/login` and immediately rotate the initial password under account security / user management.
2. Configure **Counties & Master Trainer Assignments** (`/admin/counties`), **School Categories & Targets** (`/admin/targets`), **Project Settings** (`/admin/settings` — e.g. `substitute_eligible_for_review`, `late_partial_qualifies`), and **Users & Roles** (`/admin/users`).

### B. Central Registers & Bulk Imports (`Master Trainer` / `SA`)
1. Register or search schools (`/schools`) and teachers (`/teachers`). Leave `TSC Number` blank if unavailable; duplicate non-blank TSC numbers are blocked and near-matches are flagged.
2. For large lists, download CSV/XLSX templates on `/imports`, preview row validation results (`create` / `update` / `skip` / `error`), then commit atomically.

### C. Initial Training, Logistics & Substitutions (`Master Trainer` / `Logistics Admin`)
1. Create an **Initial Training** event (`/training-events`) — Day 1 and Day 2 are provisioned automatically — and attach invited teachers.
2. Configure event-specific rooms and capacities (`/training-events/:id/logistics`).
3. At check-in, confirm the arriving invitee (or register a **Substitute** linked to the original invitation without deleting/overwriting the original invitee) and assign a room. Over-capacity check-ins and double check-ins are blocked transactionally.
4. Record Day 1 and Day 2 attendance independently (`/training-events/:id/attendance`). Post-entry corrections require an explicit reason and write before/after state to `audit_logs`.

### D. Review Training Eligibility & Execution
1. Generate review eligibility (`/training-events/:id/eligibility`) from verified initial-training attendance ($\ge 1$ qualifying day). Substitutes follow the configured `substitute_eligible_for_review` policy; authorized overrides require a written reason.
2. Create the **Review Training** event linked to the preceding initial event and record daily attendance.

### E. School Visits & Curriculum Cascading (`Master Trainer`)
1. Record school visits (`/visits`). Each school allows at most **2 active visits**; a 3rd visit requires an authorized `Overall Project Supervisor` or `SA` exception with reason. Track follow-up actions with owners and due dates.
2. Record cascading sessions (`/cascading`), selecting the conducting teacher and recipient teachers. Duplicate participants/sessions are flagged, and unique reach counts each distinct recipient once regardless of repeat sessions.
3. Attach supporting evidence files (PDF, JPG, PNG, DOCX, XLSX up to 10 MB) on visits, cascading sessions, and reports.

### F. Report Submission, Approval & Dashboards (`Master Trainer` → `Overall Supervisor`)
1. Create a report (`/reports`), link the relevant operational training event(s), visits, or cascading sessions, enter the narrative summary, and **Submit** (`Draft` → `Submitted - Pending Approval`).
2. Supervisors **Approve** (locking the report and snapshots) or **Return for Correction** with comments (`Correction Required` → `Resubmitted`).
3. **Official Achievement Dashboards (`/dashboard`):** Only **`Approved`** reports count toward official figures (`FR-064`). Authorized roles can switch between *Official Approved* and *Provisional Operational* views, filter by county/category, and export to **CSV**, **Excel (`.xlsx`)**, or **PDF**.
