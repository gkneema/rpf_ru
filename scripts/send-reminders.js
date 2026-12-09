const { closePool } = require('../src/config/db');
const { runOverdueReminders } = require('../src/modules/notifications/notifications.service');

function parsePendingDaysArg() {
  const arg = process.argv.find((a) => a.startsWith('--pending-days='));
  if (!arg) return 3;
  const val = Number.parseInt(arg.split('=')[1], 10);
  return Number.isInteger(val) && val >= 0 ? val : 3;
}

async function main() {
  const pendingReportDays = parsePendingDaysArg();
  const result = await runOverdueReminders({ pendingReportDays });
  console.log(
    `Reminders complete (${result.reminder_date}): follow-ups=${result.overdue_followups_notified}, pending_reports=${result.pending_reports_notified}, total=${result.total_sent}`
  );
  await closePool();
  process.exit(0);
}

main().catch(async (err) => {
  console.error('Reminder cron failed:', err.message);
  await closePool();
  process.exit(1);
});
