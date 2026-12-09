const config = require('../../config/env');
const { query, withTransaction } = require('../../config/db');
const { AppError } = require('../../utils/apiResponse');
const { parsePagination, toMysqlUtcDatetime } = require('../../utils/dates');
const { recordAudit } = require('../audit/audit.service');

async function createNotification({
  userId,
  notificationType,
  title,
  message,
  linkUrl = null,
  dedupeKey = null,
  conn = null
}) {
  const emailStatus = config.smtp.enabled ? 'pending' : 'none';
  const sql = dedupeKey
    ? `INSERT IGNORE INTO notifications
       (user_id, notification_type, title, message, link_url, dedupe_key, is_read, email_status)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?)`
    : `INSERT INTO notifications
       (user_id, notification_type, title, message, link_url, dedupe_key, is_read, email_status)
       VALUES (?, ?, ?, ?, ?, NULL, 0, ?)`;

  const params = dedupeKey
    ? [
        userId,
        String(notificationType).slice(0, 80),
        String(title).slice(0, 180),
        String(message).slice(0, 600),
        linkUrl ? String(linkUrl).slice(0, 255) : null,
        String(dedupeKey).slice(0, 160),
        emailStatus
      ]
    : [
        userId,
        String(notificationType).slice(0, 80),
        String(title).slice(0, 180),
        String(message).slice(0, 600),
        linkUrl ? String(linkUrl).slice(0, 255) : null,
        emailStatus
      ];

  if (conn) {
    const [res] = await conn.execute(sql, params);
    return { inserted: res.affectedRows > 0, id: res.insertId || null };
  }
  const [res] = await require('../../config/db').getPool().execute(sql, params);
  return { inserted: res.affectedRows > 0, id: res.insertId || null };
}

/**
 * Notifies all active users holding a given permission globally (or scoped to countyId).
 */
async function notifyUsersWithPermission({
  permissionCode,
  countyId = null,
  excludeUserId = null,
  notificationType,
  title,
  message,
  linkUrl = null,
  dedupePrefix = null,
  conn = null
}) {
  const exec = conn ? async (sql, p) => (await conn.execute(sql, p))[0] : query;
  const params = [permissionCode];
  let countyClause = '';
  if (countyId !== null) {
    countyClause = 'AND (u.scope_type = "global" OR ur.county_id IS NULL OR ur.county_id = ?)';
    params.push(countyId);
  }

  const users = await exec(
    `SELECT DISTINCT u.id
     FROM users u
     INNER JOIN user_roles ur ON ur.user_id = u.id AND ur.is_active = 1
     INNER JOIN role_permissions rp ON rp.role_id = ur.role_id
     INNER JOIN permissions p ON p.id = rp.permission_id
     WHERE u.is_active = 1
       AND p.code = ?
       ${countyClause}`,
    params
  );

  let sent = 0;
  for (const row of users) {
    if (excludeUserId && Number(row.id) === Number(excludeUserId)) continue;
    const res = await createNotification({
      userId: Number(row.id),
      notificationType,
      title,
      message,
      linkUrl,
      dedupeKey: dedupePrefix ? `${dedupePrefix}:u${row.id}` : null,
      conn
    });
    if (res.inserted) sent += 1;
  }
  return sent;
}

/**
 * Strictly returns ONLY the authenticated user's own notifications (Phase 0 Audit Note #3).
 */
async function listUserNotifications({ userId, queryParams = {} }) {
  const { page, limit, offset } = parsePagination(queryParams);
  const where = ['user_id = ?'];
  const params = [userId];

  if (queryParams.unreadOnly === 'true' || queryParams.unreadOnly === '1') {
    where.push('is_read = 0');
  }

  const whereSql = where.join(' AND ');
  const [countRows, unreadRows, items] = await Promise.all([
    query(`SELECT COUNT(*) AS total FROM notifications WHERE ${whereSql}`, params),
    query('SELECT COUNT(*) AS unread FROM notifications WHERE user_id = ? AND is_read = 0', [userId]),
    query(
      `SELECT id, user_id, notification_type, title, message, link_url,
              is_read, read_at, email_status, created_at
       FROM notifications
       WHERE ${whereSql}
       ORDER BY is_read ASC, created_at DESC, id DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    )
  ]);

  return {
    items,
    unread_count: Number(unreadRows[0]?.unread || 0),
    meta: { page, limit, total: Number(countRows[0]?.total || 0) }
  };
}

async function getUnreadCount(userId) {
  const rows = await query('SELECT COUNT(*) AS cnt FROM notifications WHERE user_id = ? AND is_read = 0', [userId]);
  return Number(rows[0]?.cnt || 0);
}

/**
 * Marks a single notification read strictly for its owner (`user_id = req.user.id`).
 */
async function markNotificationRead({ notificationId, userId }) {
  const nowUtc = toMysqlUtcDatetime();
  const [res] = await require('../../config/db').getPool().execute(
    `UPDATE notifications
     SET is_read = 1, read_at = COALESCE(read_at, ?)
     WHERE id = ? AND user_id = ?`,
    [nowUtc, notificationId, userId]
  );
  if (res.affectedRows === 0) {
    throw new AppError(404, 'NOTIFICATION_NOT_FOUND', 'Notification not found.');
  }
  return { id: Number(notificationId), is_read: 1 };
}

async function markAllNotificationsRead({ userId }) {
  const nowUtc = toMysqlUtcDatetime();
  const [res] = await require('../../config/db').getPool().execute(
    'UPDATE notifications SET is_read = 1, read_at = ? WHERE user_id = ? AND is_read = 0',
    [nowUtc, userId]
  );
  return { marked_count: Number(res.affectedRows || 0) };
}

/**
 * Generates idempotent daily reminders for:
 * 1. Overdue school visit follow-up actions (FR-070)
 * 2. Pending reports awaiting supervisor approval beyond threshold days (FR-071)
 * Designed for cPanel Cron CLI execution (`scripts/send-reminders.js`) or manual SA trigger.
 */
async function runOverdueReminders({
  reminderDateIso = new Date().toISOString().slice(0, 10),
  pendingReportDays = 3,
  actorUserId = null,
  ipAddress = null
} = {}) {
  return withTransaction(async (conn) => {
    let overdueFollowUpsNotified = 0;
    let pendingReportsNotified = 0;

    // 1. Overdue school visit follow-up actions
    const [overdueActions] = await conn.execute(
      `SELECT fa.id, fa.visit_id, fa.action_description, fa.owner_name,
              DATE_FORMAT(fa.due_date, '%Y-%m-%d') AS due_date, fa.status,
              sv.master_trainer_id, sv.county_id, s.name AS school_name
       FROM visit_follow_up_actions fa
       INNER JOIN school_visits sv ON sv.id = fa.visit_id AND sv.status = 'active'
       INNER JOIN schools s ON s.id = sv.school_id
       WHERE fa.status IN ('open', 'in_progress', 'overdue')
         AND fa.due_date < ?`,
      [reminderDateIso]
    );

    for (const action of overdueActions) {
      if (action.status === 'open') {
        await conn.execute("UPDATE visit_follow_up_actions SET status = 'overdue' WHERE id = ?", [action.id]);
      }

      const recipientIds = new Set([Number(action.master_trainer_id)]);
      const [activeMta] = await conn.execute(
        'SELECT user_id FROM master_trainer_assignments WHERE county_id = ? AND end_date IS NULL LIMIT 1',
        [action.county_id]
      );
      if (activeMta[0]) recipientIds.add(Number(activeMta[0].user_id));

      for (const uid of recipientIds) {
        const res = await createNotification({
          userId: uid,
          notificationType: 'followup.overdue',
          title: `Overdue Follow-Up: ${action.school_name}`,
          message: `Action "${action.action_description}" (owner: ${action.owner_name}) was due on ${action.due_date}.`,
          linkUrl: `/visits/${action.visit_id}`,
          dedupeKey: `overdue_followup:${action.id}:${reminderDateIso}`,
          conn
        });
        if (res.inserted) overdueFollowUpsNotified += 1;
      }
    }

    // 2. Pending reports awaiting supervisor review beyond pendingReportDays
    const safePendingDays = Math.max(0, Number(pendingReportDays) || 0);
    const [staleReports] = await conn.execute(
      `SELECT r.id, r.title, r.status, r.county_id, c.name AS county_name
       FROM reports r
       INNER JOIN counties c ON c.id = r.county_id
       WHERE r.status IN ('Submitted - Pending Approval', 'Resubmitted')
         AND r.updated_at <= DATE_SUB(UTC_TIMESTAMP(), INTERVAL ? DAY)`,
      [safePendingDays]
    );

    for (const rep of staleReports) {
      const sent = await notifyUsersWithPermission({
        permissionCode: 'reports:approve',
        countyId: null,
        notificationType: 'report.pending_reminder',
        title: `Pending Report Review: ${rep.title}`,
        message: `Report #${rep.id} (${rep.county_name}) is in "${rep.status}" status and awaits supervisor review.`,
        linkUrl: `/reports/${rep.id}`,
        dedupePrefix: `pending_report:${rep.id}:${reminderDateIso}`,
        conn
      });
      pendingReportsNotified += sent;
    }

    await recordAudit({
      actorUserId,
      action: 'notifications.reminders_executed',
      entityType: 'system',
      entityId: reminderDateIso,
      summary: {
        reminder_date: reminderDateIso,
        pending_report_days: safePendingDays,
        overdue_followups_notified: overdueFollowUpsNotified,
        pending_reports_notified: pendingReportsNotified
      },
      ipAddress,
      conn
    });

    return {
      reminder_date: reminderDateIso,
      overdue_followups_notified: overdueFollowUpsNotified,
      pending_reports_notified: pendingReportsNotified,
      total_sent: overdueFollowUpsNotified + pendingReportsNotified
    };
  });
}

module.exports = {
  createNotification,
  notifyUsersWithPermission,
  listUserNotifications,
  getUnreadCount,
  markNotificationRead,
  markAllNotificationsRead,
  runOverdueReminders
};
