(function () {
  const feedback = document.getElementById('visit-detail-feedback');
  const updateForm = document.getElementById('update-visit-form');
  const addFollowUpForm = document.getElementById('add-followup-form');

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
        `/api/v1/visits/${updateForm.dataset.visitId}`,
        'PATCH',
        updateForm.dataset.csrf,
        {
          purpose: fd.get('purpose'),
          implementation_status: fd.get('implementation_status'),
          status: fd.get('status'),
          observations: fd.get('observations'),
          recommendations: fd.get('recommendations')
        }
      );
      if (data) window.location.reload();
    });
  }

  if (addFollowUpForm) {
    addFollowUpForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const fd = new FormData(addFollowUpForm);
      const data = await apiRequest(
        `/api/v1/visits/${addFollowUpForm.dataset.visitId}/follow-ups`,
        'POST',
        addFollowUpForm.dataset.csrf,
        {
          action_description: fd.get('action_description'),
          owner_name: fd.get('owner_name'),
          due_date: fd.get('due_date')
        }
      );
      if (data) window.location.reload();
    });
  }

  document.querySelectorAll('.js-save-followup').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const visitId = btn.dataset.visitId;
      const actionId = btn.dataset.actionId;
      const statusEl = document.querySelector(`.js-fu-status[data-action-id="${actionId}"]`);
      const notesEl = document.querySelector(`.js-fu-notes[data-action-id="${actionId}"]`);
      const data = await apiRequest(
        `/api/v1/visits/${visitId}/follow-ups/${actionId}`,
        'PATCH',
        btn.dataset.csrf,
        {
          status: statusEl?.value,
          completion_notes: notesEl?.value
        }
      );
      if (data) window.location.reload();
    });
  });
})();
