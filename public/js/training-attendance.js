(function () {
  const feedback = document.getElementById('attendance-feedback');
  const markAllBtn = document.getElementById('btn-mark-all-present');
  const bulkRoomSelect = document.getElementById('bulk-room-select');
  const applyBulkRoomBtn = document.getElementById('btn-apply-bulk-room');
  const autoDistributeBtn = document.getElementById('btn-auto-distribute-rooms');
  const searchInput = document.getElementById('attendance-search-input');
  const saveDayBtn = document.getElementById('btn-save-day-attendance');

  function showFeedback(message, isError, scroll = true) {
    if (!feedback) return;
    feedback.textContent = message;
    feedback.className = isError ? 'alert alert-error' : 'alert alert-success';
    if (scroll) feedback.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  const pageEventId = saveDayBtn?.dataset.eventId || '';
  const pageDayId = saveDayBtn?.dataset.dayId || '';
  const attFlashKey = pageEventId && pageDayId ? `rpf_att_flash_${pageEventId}_${pageDayId}` : '';
  if (attFlashKey) {
    try {
      const saved = window.sessionStorage.getItem(attFlashKey);
      if (saved) {
        window.sessionStorage.removeItem(attFlashKey);
        const parsed = JSON.parse(saved);
        if (parsed?.message) showFeedback(parsed.message, Boolean(parsed.isError), false);
      }
    } catch (_err) {
      // Ignore unavailable storage
    }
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

  if (searchInput) {
    searchInput.addEventListener('input', () => {
      const q = String(searchInput.value || '').trim().toLowerCase();
      document.querySelectorAll('tr[data-row-kind]').forEach((row) => {
        const text = (row.textContent || '').toLowerCase();
        row.classList.toggle('hidden', Boolean(q) && !text.includes(q));
      });
    });
  }

  if (markAllBtn) {
    markAllBtn.addEventListener('click', () => {
      let marked = 0;
      document.querySelectorAll('tr[data-row-kind]:not(.hidden) .js-unmarked-status').forEach((sel) => {
        if (!sel.value) {
          sel.value = 'Present';
          marked += 1;
        }
      });
      showFeedback(`Marked ${marked} visible unmarked teacher(s) as Present. Click "Save Attendance & Room Assignments" to save.`, false, false);
    });
  }

  if (applyBulkRoomBtn && bulkRoomSelect) {
    applyBulkRoomBtn.addEventListener('click', () => {
      const targetRoom = bulkRoomSelect.value;
      if (!targetRoom) {
        showFeedback('Select a target room first.', true);
        return;
      }
      const selectedOpt = bulkRoomSelect.options[bulkRoomSelect.selectedIndex];
      const freeSeats = Number(selectedOpt?.dataset.remainingSeats || 0);
      const roomCat = selectedOpt?.dataset.categoryId || '';
      let remaining = freeSeats;
      let filled = 0;

      document.querySelectorAll('tr[data-row-kind]:not(.hidden)').forEach((row) => {
        if (remaining <= 0) return;
        const sel = row.querySelector('.js-row-room');
        if (!sel || sel.value) return;
        const rowCat = row.dataset.categoryId || '';
        if (roomCat && rowCat !== roomCat) return;
        sel.value = targetRoom;
        remaining -= 1;
        filled += 1;
      });
      showFeedback(
        filled > 0
          ? `Pre-filled ${filled} teacher(s) into ${selectedOpt?.dataset.roomName || 'selected room'} (${remaining} seats left). Click Save to apply.`
          : 'No matching unassigned visible rows or room has 0 seats left.',
        filled === 0,
        false
      );
    });
  }

  if (autoDistributeBtn && bulkRoomSelect) {
    autoDistributeBtn.addEventListener('click', () => {
      const buckets = [...bulkRoomSelect.options]
        .filter((opt) => opt.value)
        .map((opt) => ({
          id: opt.value,
          name: opt.dataset.roomName || opt.textContent,
          categoryId: opt.dataset.categoryId || '',
          remaining: Number(opt.dataset.remainingSeats || 0)
        }));

      let assigned = 0;
      let skipped = 0;
      document.querySelectorAll('tr[data-row-kind]:not(.hidden)').forEach((row) => {
        const sel = row.querySelector('.js-row-room');
        if (!sel || sel.value) return;
        const rowCat = row.dataset.categoryId || '';
        const bucket = buckets.find((b) => b.remaining > 0 && (!b.categoryId || b.categoryId === rowCat));
        if (bucket) {
          sel.value = bucket.id;
          bucket.remaining -= 1;
          assigned += 1;
        } else {
          skipped += 1;
        }
      });

      const breakdown = buckets.map((b) => `${b.name}: ${b.remaining} free`).join(' · ');
      showFeedback(
        assigned > 0
          ? `Pre-assigned ${assigned} teacher(s) across rooms (${breakdown})${skipped > 0 ? `. ${skipped} skipped (capacity full)` : ''}. Click Save to confirm.`
          : 'All visible teachers already have rooms selected or no seats remain.',
        assigned === 0,
        false
      );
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
      const body = await apiRequest(
        `/api/v1/attendance/events/${eventId}/days/${dayId}/mark-with-rooms`,
        'POST',
        saveDayBtn.dataset.csrf,
        { entries }
      );
      if (body?.data) {
        const d = body.data;
        const msg = `Saved cleanly: ${d.attendance_recorded_count} attendance marked, ${d.room_assigned_count} room(s) assigned, ${d.checked_in_count} invitee(s) checked in.`;
        if (attFlashKey) {
          try {
            window.sessionStorage.setItem(attFlashKey, JSON.stringify({ message: msg, isError: false }));
          } catch (_err) {
            // Ignore unavailable storage
          }
        }
        window.location.reload();
      }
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
