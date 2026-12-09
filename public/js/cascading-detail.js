(function () {
  const feedback = document.getElementById('cascading-detail-feedback');
  const updateForm = document.getElementById('update-cascading-form');
  const addRecipientsForm = document.getElementById('add-recipients-form');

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
        body: payload !== undefined ? JSON.stringify(payload) : undefined
      });
      const data = await res.json();
      if (!res.ok) {
        showFeedback(data?.error?.message || 'Operation failed.', true);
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
      const fd = new FormData(updateForm);
      const data = await apiRequest(
        `/api/v1/cascading/${updateForm.dataset.sessionId}`,
        'PATCH',
        updateForm.dataset.csrf,
        {
          topics_covered: fd.get('topics_covered'),
          reported_participant_count: Number(fd.get('reported_participant_count') || 0),
          status: fd.get('status'),
          notes: fd.get('notes')
        }
      );
      if (data) window.location.reload();
    });
  }

  if (addRecipientsForm) {
    addRecipientsForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const checked = [...addRecipientsForm.querySelectorAll('input[name="recipient_teacher_ids"]:checked')].map(
        (el) => Number(el.value)
      );
      if (checked.length === 0) {
        showFeedback('Select at least one recipient teacher.', true);
        return;
      }
      const data = await apiRequest(
        `/api/v1/cascading/${addRecipientsForm.dataset.sessionId}/participants`,
        'POST',
        addRecipientsForm.dataset.csrf,
        { recipient_teacher_ids: checked }
      );
      if (data) window.location.reload();
    });
  }

  document.querySelectorAll('.js-remove-recipient').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const data = await apiRequest(
        `/api/v1/cascading/${btn.dataset.sessionId}/participants/${btn.dataset.participantId}`,
        'DELETE',
        btn.dataset.csrf
      );
      if (data) window.location.reload();
    });
  });
})();
