# Backup, Restore & Maintenance Runbook — RU RPF

**Spec Reference:** [rpf_ru.docx](file:///c:/xampp/htdocs/rpf_ru/rpf_ru.docx) Section 14.4 (`Backup and Maintenance`)

---

## 1. Daily Backup Strategy

The system stores structured records in **MySQL** and supporting attachments in private storage (**`storage/uploads/`**). Both must be backed up consistently:

* **Run automated backup:**
  ```bash
  npm run backup
  ```
  This executes `scripts/backup-system.js`, generating a timestamped directory under `backups/backup-YYYYMMDD-HHmmssZ/` containing:
  * `database.sql`: Full schema (`SHOW CREATE TABLE`) + data rows (automatically skipping generated columns so restores execute cleanly on both MySQL 8.x and MariaDB), stamped in UTC (`+00:00`).
  * `uploads/`: Exact copy of all evidence files from `UPLOAD_DIR`.
  * `manifest.json`: Per-table row counts and SHA-256 checksums for `database.sql` and every evidence file.

* **Off-Account Copy (Critical):**
  * Periodically sync `backups/` off the hosting account (e.g., encrypted `rclone`, SFTP pull, or cPanel remote backup storage) so hosting-account failures never cause data loss.

---

## 2. Backup Integrity & Restore Dry-Run Verification

Always verify backup integrity before relying on a snapshot, and perform periodic restore drills:

```bash
# Verify SHA-256 checksums of the latest backup
npm run restore:verify

# Full non-destructive restore drill into a temporary database (drops temp DB afterward)
node scripts/verify-backup.js --restore-test-db=rpf_ru_restore_drill
```

### Production Restore Procedure
1. Put the app into maintenance / stop the Node.js application in cPanel.
2. Restore the database dump into the target database:
   ```bash
   mysql -u <db_user> -p <db_name> < backups/<backup_dir>/database.sql
   ```
   *(Or via cPanel phpMyAdmin / `mysql2` restore script.)*
3. Restore evidence files to `storage/uploads/` and verify permissions (`chmod 750`).
4. Restart the Node.js app and check `/api/v1/health`, `/dashboard`, and an evidence download route.

---

## 3. Ongoing Security & Maintenance Checklist

* **Dependency auditing:** Run `npm audit --omit=dev` monthly and before any release; patch critical/high advisories promptly.
* **Session & reset cleanup:** Expired sessions are pruned automatically by `MySQLSessionStore`; `audit_logs` and `report_versions` are append-only for grant accountability.
* **Password & access hygiene:** Deactivate departing trainers/users immediately (`is_active = false`), which increments `session_version` and revokes active sessions instantaneously.
* **Staging tests before deployment:** Run `npm test` (`AC-01`–`AC-18` regression suite) and `npm run readme:check` on staging before pushing production updates.
