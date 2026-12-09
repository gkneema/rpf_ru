(function () {
  const feedback = document.getElementById('counties-feedback');
  const createCountyForm = document.getElementById('create-county-form');
  const assignTrainerForm = document.getElementById('assign-trainer-form');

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

  if (createCountyForm) {
    createCountyForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const formData = new FormData(createCountyForm);
      const data = await apiRequest('/api/v1/counties', 'POST', createCountyForm.dataset.csrf, {
        code: formData.get('code'),
        name: formData.get('name')
      });
      if (data) window.location.reload();
    });
  }

  if (assignTrainerForm) {
    assignTrainerForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const formData = new FormData(assignTrainerForm);
      const countyId = formData.get('county_id');
      const data = await apiRequest(
        `/api/v1/counties/${countyId}/trainers`,
        'POST',
        assignTrainerForm.dataset.csrf,
        {
          user_id: Number(formData.get('user_id')),
          start_date: formData.get('start_date'),
          notes: formData.get('notes')
        }
      );
      if (data) window.location.reload();
    });
  }

  document.querySelectorAll('.js-save-county').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const countyId = btn.dataset.countyId;
      const codeInput = document.querySelector(`.js-county-code[data-county-id="${countyId}"]`);
      const nameInput = document.querySelector(`.js-county-name[data-county-id="${countyId}"]`);
      const data = await apiRequest(`/api/v1/counties/${countyId}`, 'PATCH', btn.dataset.csrf, {
        code: codeInput?.value,
        name: nameInput?.value
      });
      if (data) window.location.reload();
    });
  });

  document.querySelectorAll('.js-toggle-county').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const countyId = btn.dataset.countyId;
      const nextActive = btn.dataset.nextActive === '1';
      const data = await apiRequest(`/api/v1/counties/${countyId}`, 'PATCH', btn.dataset.csrf, {
        is_active: nextActive
      });
      if (data) window.location.reload();
    });
  });

  document.querySelectorAll('.js-end-trainer').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const countyId = btn.dataset.countyId;
      const data = await apiRequest(`/api/v1/counties/${countyId}/trainers/end`, 'POST', btn.dataset.csrf, {});
      if (data) window.location.reload();
    });
  });
})();
