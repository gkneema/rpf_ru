(function () {
  const feedback = document.getElementById('settings-feedback');
  const createCategoryForm = document.getElementById('create-category-form');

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

  document.querySelectorAll('.js-save-setting').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const key = btn.dataset.settingKey;
      const input = document.querySelector(`.js-setting-input[data-setting-key="${key}"]`);
      const data = await apiRequest(
        `/api/v1/settings/${encodeURIComponent(key)}`,
        'PATCH',
        btn.dataset.csrf,
        { setting_value: input?.value }
      );
      if (data) {
        showFeedback(`Saved setting "${key}".`, false);
        window.RpfUi?.doneLoading();
      }
    });
  });

  if (createCategoryForm) {
    createCategoryForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const formData = new FormData(createCategoryForm);
      const data = await apiRequest(
        '/api/v1/settings/school-categories',
        'POST',
        createCategoryForm.dataset.csrf,
        {
          code: formData.get('code'),
          name: formData.get('name')
        }
      );
      if (data) window.location.reload();
    });
  }

  document.querySelectorAll('.js-save-category').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const catId = btn.dataset.categoryId;
      const input = document.querySelector(`.js-cat-name[data-category-id="${catId}"]`);
      const data = await apiRequest(
        `/api/v1/settings/school-categories/${catId}`,
        'PATCH',
        btn.dataset.csrf,
        { name: input?.value }
      );
      if (data) window.location.reload();
    });
  });

  document.querySelectorAll('.js-toggle-category').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const catId = btn.dataset.categoryId;
      const nextActive = btn.dataset.nextActive === '1';
      const data = await apiRequest(
        `/api/v1/settings/school-categories/${catId}`,
        'PATCH',
        btn.dataset.csrf,
        { is_active: nextActive }
      );
      if (data) window.location.reload();
    });
  });
})();
