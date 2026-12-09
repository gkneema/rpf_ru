(function () {
  const feedback = document.getElementById('event-detail-feedback');
  const updateForm = document.getElementById('update-event-form');
  const inviteForm = document.getElementById('invite-teachers-form');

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
        showFeedback(data?.error?.message || 'Request failed.', true);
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

  if (updateForm) {
    updateForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const eventId = updateForm.dataset.eventId;
      const fd = new FormData(updateForm);
      const payload = {
        title: fd.get('title'),
        venue: fd.get('venue'),
        status: fd.get('status')
      };
      if (fd.get('start_date')) payload.start_date = fd.get('start_date');
      if (fd.get('end_date')) payload.end_date = fd.get('end_date');

      const data = await apiRequest(`/api/v1/training-events/${eventId}`, 'PATCH', updateForm.dataset.csrf, payload);
      if (data) window.location.reload();
    });
  }

  if (inviteForm) {
    inviteForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const eventId = inviteForm.dataset.eventId;
      const checked = [...inviteForm.querySelectorAll('input[name="teacher_ids"]:checked')].map((el) =>
        Number(el.value)
      );
      if (checked.length === 0) {
        showFeedback('Select at least one teacher to invite.', true);
        return;
      }
      const data = await apiRequest(
        `/api/v1/training-events/${eventId}/invitations`,
        'POST',
        inviteForm.dataset.csrf,
        { teacher_ids: checked }
      );
      if (data) window.location.reload();
    });
  }

  document.querySelectorAll('.js-invitation-status').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const eventId = btn.dataset.eventId;
      const invitationId = btn.dataset.invitationId;
      const status = btn.dataset.status;
      const data = await apiRequest(
        `/api/v1/training-events/${eventId}/invitations/${invitationId}`,
        'PATCH',
        btn.dataset.csrf,
        { invitation_status: status }
      );
      if (data) window.location.reload();
    });
  });
})();
