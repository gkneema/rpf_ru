(function () {
  const createForm = document.getElementById('create-user-form');
  const feedback = document.getElementById('user-form-feedback');

  function showFeedback(message, isError) {
    if (!feedback) return;
    feedback.textContent = message;
    feedback.className = isError ? 'alert alert-error' : 'alert alert-success';
  }

  if (createForm) {
    createForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      window.RpfUi?.startLoading();
      const formData = new FormData(createForm);
      const countyRaw = String(formData.get('county_id') || '').trim();
      const payload = {
        full_name: formData.get('full_name'),
        email: formData.get('email'),
        password: formData.get('password'),
        scope_type: formData.get('scope_type'),
        roles: [
          {
            role_id: Number(formData.get('role_id')),
            county_id: countyRaw ? Number(countyRaw) : null
          }
        ]
      };

      try {
        const res = await fetch('/api/v1/users', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-csrf-token': createForm.dataset.csrf || ''
          },
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!res.ok) {
          showFeedback(data?.error?.message || 'Failed to create user.', true);
          window.RpfUi?.doneLoading();
          return;
        }
        window.location.reload();
      } catch (_err) {
        showFeedback('Network error creating user.', true);
        window.RpfUi?.doneLoading();
      }
    });
  }

  document.querySelectorAll('.js-toggle-user').forEach((btn) => {
    btn.addEventListener('click', async () => {
      window.RpfUi?.startLoading();
      const userId = btn.dataset.userId;
      const nextActive = btn.dataset.nextActive === '1';
      try {
        const res = await fetch(`/api/v1/users/${userId}`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'x-csrf-token': btn.dataset.csrf || ''
          },
          body: JSON.stringify({ is_active: nextActive })
        });
        const data = await res.json();
        if (!res.ok) {
          showFeedback(data?.error?.message || 'Failed to update user status.', true);
          window.RpfUi?.doneLoading();
          return;
        }
        window.location.reload();
      } catch (_err) {
        showFeedback('Network error updating user.', true);
        window.RpfUi?.doneLoading();
      }
    });
  });
})();
