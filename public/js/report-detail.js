(function () {
  const feedback = document.getElementById('report-detail-feedback');
  const editForm = document.getElementById('edit-report-form');
  const submitBtn = document.getElementById('btn-submit-report');
  const approveBtn = document.getElementById('btn-approve-report');
  const returnBtn = document.getElementById('btn-return-report');
  const reopenBtn = document.getElementById('btn-reopen-report');
  const prereviewBtn = document.getElementById('btn-prereview-note');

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
        showFeedback(data?.error?.message || 'Report action failed.', true);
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

  async function saveDraftPayload() {
    if (!editForm) return true;
    const fd = new FormData(editForm);
    const checkedIds = [...editForm.querySelectorAll('input[name="item_ids"]:checked')].map((el) =>
      Number(el.value)
    );
    const res = await apiRequest(
      `/api/v1/reports/${editForm.dataset.reportId}`,
      'PATCH',
      editForm.dataset.csrf,
      {
        title: fd.get('title'),
        narrative_summary: fd.get('narrative_summary'),
        item_ids: checkedIds
      }
    );
    return Boolean(res);
  }

  if (editForm) {
    editForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (await saveDraftPayload()) window.location.reload();
    });
  }

  if (submitBtn) {
    submitBtn.addEventListener('click', async () => {
      const saved = await saveDraftPayload();
      if (!saved) return;
      const data = await apiRequest(
        `/api/v1/reports/${submitBtn.dataset.reportId}/submit`,
        'POST',
        submitBtn.dataset.csrf,
        {}
      );
      if (data) window.location.reload();
    });
  }

  if (approveBtn) {
    approveBtn.addEventListener('click', async () => {
      const comments = document.getElementById('review_comments')?.value || '';
      const data = await apiRequest(
        `/api/v1/reports/${approveBtn.dataset.reportId}/approve`,
        'POST',
        approveBtn.dataset.csrf,
        { comments }
      );
      if (data) window.location.reload();
    });
  }

  if (returnBtn) {
    returnBtn.addEventListener('click', async () => {
      const comments = document.getElementById('review_comments')?.value || '';
      const data = await apiRequest(
        `/api/v1/reports/${returnBtn.dataset.reportId}/return`,
        'POST',
        returnBtn.dataset.csrf,
        { comments }
      );
      if (data) window.location.reload();
    });
  }

  if (reopenBtn) {
    reopenBtn.addEventListener('click', async () => {
      const comments = document.getElementById('reopen_comments')?.value || '';
      const data = await apiRequest(
        `/api/v1/reports/${reopenBtn.dataset.reportId}/reopen`,
        'POST',
        reopenBtn.dataset.csrf,
        { comments }
      );
      if (data) window.location.reload();
    });
  }

  if (prereviewBtn) {
    prereviewBtn.addEventListener('click', async () => {
      const comments = document.getElementById('prereview_comments')?.value || '';
      const data = await apiRequest(
        `/api/v1/reports/${prereviewBtn.dataset.reportId}/prereview-note`,
        'POST',
        prereviewBtn.dataset.csrf,
        { comments }
      );
      if (data) window.location.reload();
    });
  }
})();
