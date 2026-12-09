(function () {
  const feedback = document.getElementById('attendance-feedback');
  const markAllBtn = document.getElementById('btn-mark-all-present');
  const saveDayBtn = document.getElementById('btn-save-day-attendance');

  function showFeedback(message, isError) {
    if (!feedback) return;
    feedback.textContent = message;
    feedback.className = isError ? 'alert alert-error' : 'alert alert-success';
  }

  async function apiRequest(url, method, csrfToken, payload) {
    window.RpfUi?.startLoading();
    try {
      const res = await fetch(url, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'x-csrf-token': csrfToken || ''
        },
        body: JSON.stringify(payload || {})
      });
      const data = await res.json();
      if (!res.ok) {
        showFeedback(data?.error?.message || 'Attendance request failed.', true);
        window.RpfUi?.doneLoading();
        return null;
      }
      return data;
    } catch (_err) {
      showFeedback('Network error communicating with server.', true);
      window.RpfUi?.doneLoading();
      return null;
    }
  }

  if (markAllBtn) {
    markAllBtn.addEventListener('click', () => {
      document.querySelectorAll('.js-unmarked-status').forEach((sel) => {
        if (!sel.value) sel.value = 'Present';
      });
    });
  }

  if (saveDayBtn) {
    saveDayBtn.addEventListener('click', async () => {
      const records = [];
      document.querySelectorAll('.js-unmarked-status').forEach((sel) => {
        if (sel.value) {
          records.push({
            participant_id: Number(sel.dataset.participantId),
            status: sel.value
          });
        }
      });
      if (records.length === 0) {
        showFeedback('Select an attendance status for at least one unmarked participant.', true);
        return;
      }
      const eventId = saveDayBtn.dataset.eventId;
      const dayId = saveDayBtn.dataset.dayId;
      const data = await apiRequest(
        `/api/v1/attendance/events/${eventId}/days/${dayId}`,
        'POST',
        saveDayBtn.dataset.csrf,
        { records }
      );
      if (data) window.location.reload();
    });
  }

  document.querySelectorAll('.js-apply-correction').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const eventId = btn.dataset.eventId;
      const attendanceId = btn.dataset.attendanceId;
      const statusEl = document.querySelector(`.js-correct-status[data-attendance-id="${attendanceId}"]`);
      const reasonEl = document.querySelector(`.js-correct-reason[data-attendance-id="${attendanceId}"]`);
      const reason = String(reasonEl?.value || '').trim();
      if (reason.length < 5) {
        showFeedback('Enter a correction reason of at least 5 characters.', true);
        return;
      }
      const data = await apiRequest(
        `/api/v1/attendance/events/${eventId}/records/${attendanceId}/correct`,
        'PATCH',
        btn.dataset.csrf,
        { status: statusEl?.value, correction_reason: reason }
      );
      if (data) window.location.reload();
    });
  });
})();
