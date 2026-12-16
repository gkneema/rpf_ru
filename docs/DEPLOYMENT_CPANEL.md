# cPanel Deployment Guide — RU RPF

**System:** RU RPF — Grant Implementation Management, Monitoring & Evaluation System  
**Spec Reference:** [rpf_ru.docx](file:///c:/xampp/htdocs/rpf_ru/rpf_ru.docx) Section 14 (`Hosting and Deployment on cPanel`)

---

## 1. Pre-Flight Hosting Verification (Sec. 14.1)

Before provisioning, confirm the selected cPanel plan provides:
1. **Setup Node.js App** / **Application Manager** (Phusion Passenger) supporting **Node.js `>= 20.0.0` LTS**. *(Standard PHP-only shared cPanel plans cannot run Express.js.)*
2. **MySQL 8.x** (or MariaDB 10.4+) database and dedicated database user privileges (`SELECT`, `INSERT`, `UPDATE`, `DELETE`, `CREATE`, `ALTER`, `INDEX`).
3. **SSH / Terminal** access for running `npm install`, migrations, seeds, and cron verification.
4. **AutoSSL / Let's Encrypt HTTPS** enabled on the target domain or subdomain.
5. Sufficient disk quota for uploaded evidence files (`storage/uploads/`) and backups (`backups/`).

---

## 2. Step-by-Step cPanel Deployment (Sec. 14.2)

1. **Configure Domain & SSL:** Create the project domain/subdomain in cPanel (e.g., `rpf.example.org`) and verify **HTTPS** is active with Force HTTPS Redirect enabled.
2. **Create MySQL Database & Least-Privilege User:**
   * In **cPanel → MySQL® Databases**, create a database (e.g., `cpaneluser_rpf_ru`).
   * Create a dedicated MySQL user with a strong random password and assign `ALL PRIVILEGES` on that specific database (or restrict `DROP` after initial migrations).
3. **Provision the Node.js Application:**
   * Open **cPanel → Setup Node.js App → Create Application**:
     * **Node.js version:** `20.x` LTS (or `22.x` LTS)
     * **Application mode:** `Production`
     * **Application root:** `/home/<cpanel_user>/rpf_ru` *(outside `public_html` so source code and `storage/uploads/` are never web-accessible)*
     * **Application URL:** Your project domain/subdomain
     * **Application startup file:** `app.js` *(exports the configured Express app for Phusion Passenger without binding a manual port)*
4. **Deploy Application Source Code:**
   * Pull via Git (`git clone` / `git pull`) or upload the release archive into `/home/<cpanel_user>/rpf_ru`.
   * Ensure `.env` is **not** committed to Git; configure environment variables securely in step 6.
5. **Install Production Dependencies:**
   * Enter the cPanel Node.js virtual environment in Terminal and run:
     ```bash
     npm ci --omit=dev
     ```
6. **Configure Environment Variables (cPanel Node.js App UI or `.env`):**
   * Generate a strong 64-character `SESSION_SECRET`:
     ```bash
     node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
     ```
   * Set the required production environment variables:
     * `NODE_ENV=production`
     * `APP_BASE_URL=https://your-domain.example.org`
     * `APP_TIMEZONE=Africa/Nairobi`
     * `TRUST_PROXY=1` *(required behind cPanel Apache/Nginx reverse proxy so `Secure` session cookies and rate-limit IPs work accurately)*
     * `DB_HOST=127.0.0.1` (or host-specified MySQL host), `DB_PORT=3306`
     * `DB_NAME=<cpanel_db_name>`, `DB_USER=<cpanel_db_user>`, `DB_PASSWORD=<strong_password>`
     * `DB_CREATE_IF_MISSING=false` *(because cPanel DB was pre-created in Step 2)*
     * `SESSION_SECRET=<64_char_random_hex>`
     * `UPLOAD_DIR=./storage/uploads`, `MAX_UPLOAD_BYTES=10485760`, `MAX_UPLOAD_FILES=5`
     * Optional SMTP (`SMTP_ENABLED=true`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`)
7. **Run Database Migrations & Initial Seed:**
   ```bash
   npm run migrate
   SEED_ADMIN_EMAIL=sa@your-domain.org SEED_ADMIN_PASSWORD='<StrongInitialPassword!>' npm run seed
   ```
   *(Change the initial `SA` password immediately after first login.)*
8. **Verify Private Upload Storage Permissions:**
   * Ensure `/home/<cpanel_user>/rpf_ru/storage/uploads` exists, is writable by the Node process (`chmod 750 storage/uploads`), and resides outside `public_html`.
9. **Restart & Smoke-Test (`AC-18`):**
   * Click **Restart** in **Setup Node.js App**.
   * Verify `https://your-domain.example.org/api/v1/health` returns HTTP `200` with `"database":"connected"`.
   * Sign in over HTTPS, inspect cookie flags (`HttpOnly`, `SameSite=Lax`, `Secure`), restart the Node app in cPanel, and confirm your authenticated session survives via MySQL `sessions`.
10. **Configure cPanel Cron Jobs (Reminders & Backups):**
    * Because Passenger may sleep idle Node processes, schedule cron jobs in **cPanel → Cron Jobs** using the Node binary from your app's `nodevenv`:
      ```bash
      # Daily 06:00 EAT (03:00 UTC) overdue follow-up & pending report reminders (FR-070 / FR-071)
      0 3 * * * cd /home/<cpanel_user>/rpf_ru && /home/<cpanel_user>/nodevenv/rpf_ru/20/bin/node scripts/send-reminders.js >> /home/<cpanel_user>/logs/rpf-reminders.log 2>&1

      # Daily 01:00 EAT (22:00 UTC) automated database & evidence backup (Sec. 14.4)
      0 22 * * * cd /home/<cpanel_user>/rpf_ru && /home/<cpanel_user>/nodevenv/rpf_ru/20/bin/node scripts/backup-system.js >> /home/<cpanel_user>/logs/rpf-backup.log 2>&1
      ```
