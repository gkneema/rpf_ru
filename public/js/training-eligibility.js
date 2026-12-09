(function () {
  const feedback = document.getElementById('eligibility-feedback');
  const overrideForm = document.getElementById('override-form');
  const inviteAllBtn = document.getElementById('btn-invite-all-eligible');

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
        showFeedback(data?.error?.message || 'Eligibility operation failed.', true);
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

  if (overrideForm) {
    overrideForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const fd = new FormData(overrideForm);
      const data = await apiRequest(
        `/api/v1/eligibility/events/${overrideForm.dataset.eventId}/overrides`,
        'POST',
        overrideForm.dataset.csrf,
        {
          teacher_id: Number(fd.get('teacher_id')),
          exception_reason: fd.get('exception_reason')
        }
      );
      if (data) window.location.reload();
    });
  }

  document.querySelectorAll('.js-revoke-override').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const data = await apiRequest(
        `/api/v1/eligibility/events/${btn.dataset.eventId}/overrides`,
        'POST',
        btn.dataset.csrf,
        {
          teacher_id: Number(btn.dataset.teacherId),
          revoke: true,
          exception_reason: 'Revoked via eligibility desk'
        }
      );
      if (data) window.location.reload();
    });
  });

  if (inviteAllBtn) {
    inviteAllBtn.addEventListener('click', async () => {
      const reviewEventId = inviteAllBtn.dataset.reviewEventId;
      const data = await apiRequest(
        `/api/v1/eligibility/review-events/${reviewEventId}/invite-eligible`,
        'POST',
        inviteAllBtn.dataset.csrf,
        {}
      );
      if (data) {
        showFeedback(`Invited ${data.data.invited_count} eligible teacher(s) to this review event.`, false);
        window.RpfUi?.doneLoading();
      }
    });
  }
})();
