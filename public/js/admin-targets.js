(function () {
  const feedback = document.getElementById('targets-feedback');
  const createForm = document.getElementById('create-target-form');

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

  if (createForm) {
    createForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const formData = new FormData(createForm);
      const rawValue = String(formData.get('target_value') || '').trim();
      const rawCounty = String(formData.get('county_id') || '').trim();
      const rawCategory = String(formData.get('school_category_id') || '').trim();
      const data = await apiRequest('/api/v1/targets', 'POST', createForm.dataset.csrf, {
        indicator_code: formData.get('indicator_code'),
        county_id: rawCounty ? Number(rawCounty) : null,
        school_category_id: rawCategory ? Number(rawCategory) : null,
        reporting_period: formData.get('reporting_period'),
        target_value: rawValue === '' ? null : Number(rawValue),
        effective_date: formData.get('effective_date'),
        notes: formData.get('notes')
      });
      if (data) window.location.reload();
    });
  }

  document.querySelectorAll('.js-save-target').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const targetId = btn.dataset.targetId;
      const input = document.querySelector(`.js-target-value[data-target-id="${targetId}"]`);
      const rawVal = String(input?.value ?? '').trim();
      const data = await apiRequest(`/api/v1/targets/${targetId}`, 'PATCH', btn.dataset.csrf, {
        target_value: rawVal === '' ? null : Number(rawVal)
      });
      if (data) window.location.reload();
    });
  });

  document.querySelectorAll('.js-toggle-target').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const targetId = btn.dataset.targetId;
      const nextActive = btn.dataset.nextActive === '1';
      const data = await apiRequest(`/api/v1/targets/${targetId}`, 'PATCH', btn.dataset.csrf, {
        is_active: nextActive
      });
      if (data) window.location.reload();
    });
  });
})();
