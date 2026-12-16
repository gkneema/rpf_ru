(function () {
  const feedback = document.getElementById('attendance-feedback');
  const markAllBtn = document.getElementById('btn-mark-all-present');
  const bulkRoomSelect = document.getElementById('bulk-room-select');
  const applyBulkRoomBtn = document.getElementById('btn-apply-bulk-room');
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

  if (applyBulkRoomBtn && bulkRoomSelect) {
    applyBulkRoomBtn.addEventListener('click', () => {
      const targetRoom = bulkRoomSelect.value;
      if (!targetRoom) {
        showFeedback('Select a target room first.', true);
        return;
      }
      document.querySelectorAll('.js-row-room').forEach((sel) => {
        if (!sel.value) sel.value = targetRoom;
      });
    });
  }

  if (saveDayBtn) {
    saveDayBtn.addEventListener('click', async () => {
      const entries = [];
      document.querySelectorAll('tr[data-row-kind]').forEach((row) => {
        const participantId = row.dataset.participantId ? Number(row.dataset.participantId) : null;
        const invitationId = row.dataset.invitationId ? Number(row.dataset.invitationId) : null;
        const statusSel = row.querySelector('.js-unmarked-status');
        const roomSel = row.querySelector('.js-row-room');

        const statusVal = statusSel?.value ? String(statusSel.value).trim() : '';
        const roomVal = roomSel?.value ? Number(roomSel.value) : null;
        const initialRoom = roomSel?.dataset.initialRoomId ? Number(roomSel.dataset.initialRoomId) : null;
        const roomChanged = Boolean(roomVal && roomVal !== initialRoom);

        if (statusVal || roomChanged) {
          const entry = {};
          if (participantId) entry.participant_id = participantId;
          else if (invitationId) entry.invitation_id = invitationId;
          if (statusVal) entry.status = statusVal;
          if (roomChanged) entry.room_id = roomVal;
          entries.push(entry);
        }
      });

      if (entries.length === 0) {
        showFeedback('Select an attendance status or room assignment for at least one teacher.', true);
        return;
      }

      const eventId = saveDayBtn.dataset.eventId;
      const dayId = saveDayBtn.dataset.dayId;
      const data = await apiRequest(
        `/api/v1/attendance/events/${eventId}/days/${dayId}/mark-with-rooms`,
        'POST',
        saveDayBtn.dataset.csrf,
        { entries }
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
