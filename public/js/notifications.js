(function () {
  const feedback = document.getElementById('notifications-feedback');
  const markAllBtn = document.getElementById('btn-mark-all-read');
  const runRemindersBtn = document.getElementById('btn-run-reminders');
  const csrfMeta = document.querySelector('meta[name="csrf-token"]');
  const csrfToken = csrfMeta ? csrfMeta.getAttribute('content') || '' : '';

  function showFeedback(message, isError) {
    if (!feedback) return;
    feedback.textContent = message;
    feedback.className = isError ? 'alert alert-error' : 'alert alert-success';
  }

  document.querySelectorAll('.js-mark-read').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id;
      if (!id) return;
      btn.disabled = true;
      window.RpfUi?.startLoading();
      try {
        const res = await fetch(`/api/v1/notifications/${encodeURIComponent(id)}/read`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'x-csrf-token': csrfToken
          }
        });
        const data = await res.json();
        if (!res.ok) {
          showFeedback(data?.error?.message || 'Failed to mark notification as read.', true);
          btn.disabled = false;
          window.RpfUi?.doneLoading();
          return;
        }
        window.location.reload();
      } catch (_err) {
        showFeedback('Network error updating notification.', true);
        btn.disabled = false;
        window.RpfUi?.doneLoading();
      }
    });
  });

  if (markAllBtn) {
    markAllBtn.addEventListener('click', async () => {
      markAllBtn.disabled = true;
      window.RpfUi?.startLoading();
      try {
        const res = await fetch('/api/v1/notifications/read-all', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-csrf-token': csrfToken
          }
        });
        const data = await res.json();
        if (!res.ok) {
          showFeedback(data?.error?.message || 'Failed to mark all notifications as read.', true);
          markAllBtn.disabled = false;
          window.RpfUi?.doneLoading();
          return;
        }
        window.location.reload();
      } catch (_err) {
        showFeedback('Network error updating notifications.', true);
        markAllBtn.disabled = false;
        window.RpfUi?.doneLoading();
      }
    });
  }

  if (runRemindersBtn) {
    runRemindersBtn.addEventListener('click', async () => {
      runRemindersBtn.disabled = true;
      window.RpfUi?.startLoading();
      try {
        const res = await fetch('/api/v1/notifications/run-reminders', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-csrf-token': csrfToken
          },
          body: JSON.stringify({})
        });
        const data = await res.json();
        if (!res.ok) {
          showFeedback(data?.error?.message || 'Failed to execute overdue reminders.', true);
          runRemindersBtn.disabled = false;
          window.RpfUi?.doneLoading();
          return;
        }
        const sent = data?.data?.total_sent ?? 0;
        showFeedback(`Overdue reminder run complete (${sent} new alert(s) dispatched).`, false);
        setTimeout(() => window.location.reload(), 900);
      } catch (_err) {
        showFeedback('Network error running overdue reminders.', true);
        runRemindersBtn.disabled = false;
        window.RpfUi?.doneLoading();
      }
    });
  }
})();
