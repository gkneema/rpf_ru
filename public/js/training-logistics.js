(function () {
  const feedback = document.getElementById('logistics-feedback');
  const roomForm = document.getElementById('create-room-form');
  const checkInForm = document.getElementById('checkin-form');
  const subForm = document.getElementById('substitution-form');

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
        showFeedback(data?.error?.message || 'Logistics operation failed.', true);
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

  if (roomForm) {
    roomForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const fd = new FormData(roomForm);
      const catRaw = String(fd.get('school_category_id') || '').trim();
      const data = await apiRequest(
        `/api/v1/logistics/events/${roomForm.dataset.eventId}/rooms`,
        'POST',
        roomForm.dataset.csrf,
        {
          room_name: fd.get('room_name'),
          capacity: Number(fd.get('capacity')),
          school_category_id: catRaw ? Number(catRaw) : null
        }
      );
      if (data) window.location.reload();
    });
  }

  if (checkInForm) {
    checkInForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const fd = new FormData(checkInForm);
      const roomRaw = String(fd.get('room_id') || '').trim();
      const data = await apiRequest(
        `/api/v1/logistics/events/${checkInForm.dataset.eventId}/check-in`,
        'POST',
        checkInForm.dataset.csrf,
        {
          invitation_id: Number(fd.get('invitation_id')),
          room_id: roomRaw ? Number(roomRaw) : null,
          notes: fd.get('notes')
        }
      );
      if (data) window.location.reload();
    });
  }

  if (subForm) {
    subForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const fd = new FormData(subForm);
      const roomRaw = String(fd.get('room_id') || '').trim();
      const data = await apiRequest(
        `/api/v1/logistics/events/${subForm.dataset.eventId}/substitutions`,
        'POST',
        subForm.dataset.csrf,
        {
          invitation_id: Number(fd.get('invitation_id')),
          substitute_teacher_id: Number(fd.get('substitute_teacher_id')),
          room_id: roomRaw ? Number(roomRaw) : null,
          reason: fd.get('reason')
        }
      );
      if (data) window.location.reload();
    });
  }

  document.querySelectorAll('.js-transfer-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const eventId = btn.dataset.eventId;
      const participantId = btn.dataset.participantId;
      const roomSelect = document.querySelector(`.js-transfer-room[data-participant-id="${participantId}"]`);
      if (!roomSelect || !roomSelect.value) {
        showFeedback('Select a destination room first.', true);
        return;
      }
      const data = await apiRequest(
        `/api/v1/logistics/events/${eventId}/participants/${participantId}/transfer`,
        'POST',
        btn.dataset.csrf,
        {
          target_room_id: Number(roomSelect.value),
          reason: 'Logistics desk room transfer'
        }
      );
      if (data) window.location.reload();
    });
  });
})();
