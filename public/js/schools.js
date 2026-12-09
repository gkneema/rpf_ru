(function () {
  const feedback = document.getElementById('schools-feedback');
  const screeningPanel = document.getElementById('duplicate-screening-panel');
  const createForm = document.getElementById('create-school-form');
  const screenBtn = document.getElementById('btn-screen-duplicates');
  let allowConfirmedDuplicate = false;

  function showFeedback(message, isError) {
    if (!feedback) return;
    feedback.textContent = message;
    feedback.className = isError ? 'alert alert-error' : 'alert alert-success';
  }

  function clearScreening() {
    if (!screeningPanel) return;
    screeningPanel.innerHTML = '';
    screeningPanel.className = 'alert alert-warning hidden';
  }

  function renderScreeningResults(matches, canConfirmDuplicate) {
    if (!screeningPanel) return;
    screeningPanel.innerHTML = '';
    if (!matches || matches.length === 0) {
      screeningPanel.textContent = 'Duplicate screening passed: no matching schools found.';
      screeningPanel.className = 'alert alert-success';
      return;
    }

    const title = document.createElement('strong');
    title.textContent = `Potential duplicate match(es) detected (${matches.length}):`;
    screeningPanel.appendChild(title);

    const list = document.createElement('ul');
    for (const m of matches) {
      const li = document.createElement('li');
      const codeLabel = m.institution_code ? ` [${m.institution_code}]` : '';
      const subLabel = m.sub_county ? ` · ${m.sub_county}` : '';
      const matchLabel =
        m.match_type === 'exact_institution_code'
          ? 'Exact Institution Code (Blocked)'
          : m.match_type === 'exact_name_in_county'
            ? 'Exact Normalized Name in County'
            : `Similar Name (${Math.round((m.similarity || 0) * 100)}%)`;
      li.textContent = `${m.name}${codeLabel} — ${m.county_name}${subLabel} · ${matchLabel}`;
      list.appendChild(li);
    }
    screeningPanel.appendChild(list);

    if (canConfirmDuplicate) {
      const confirmBtn = document.createElement('button');
      confirmBtn.type = 'button';
      confirmBtn.className = 'btn btn-primary';
      confirmBtn.textContent = 'Confirm & Register Distinct School';
      confirmBtn.addEventListener('click', () => {
        allowConfirmedDuplicate = true;
        createForm?.requestSubmit();
      });
      screeningPanel.appendChild(confirmBtn);
    }

    screeningPanel.className = 'alert alert-warning';
  }

  function getCreatePayload() {
    const formData = new FormData(createForm);
    return {
      county_id: Number(formData.get('county_id')),
      school_category_id: Number(formData.get('school_category_id')),
      name: formData.get('name'),
      institution_code: formData.get('institution_code'),
      sub_county: formData.get('sub_county'),
      contact_name: formData.get('contact_name'),
      contact_phone: formData.get('contact_phone'),
      contact_email: formData.get('contact_email'),
      confirm_duplicate: allowConfirmedDuplicate
    };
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
      window.RpfUi?.doneLoading();
      return { ok: res.ok, status: res.status, data };
    } catch (_err) {
      window.RpfUi?.doneLoading();
      showFeedback('Network error communicating with server.', true);
      return null;
    }
  }

  if (screenBtn && createForm) {
    screenBtn.addEventListener('click', async () => {
      clearScreening();
      const payload = getCreatePayload();
      if (!payload.name || !String(payload.name).trim()) {
        showFeedback('Enter a school name before running duplicate screening.', true);
        return;
      }
      const res = await apiRequest('/api/v1/schools/screen-duplicates', 'POST', createForm.dataset.csrf, {
        county_id: payload.county_id,
        name: payload.name,
        institution_code: payload.institution_code
      });
      if (!res) return;
      if (!res.ok) {
        showFeedback(res.data?.error?.message || 'Duplicate screening failed.', true);
        return;
      }
      const matches = res.data?.data?.matches || [];
      const hasCodeMatch = matches.some((m) => m.match_type === 'exact_institution_code');
      renderScreeningResults(matches, matches.length > 0 && !hasCodeMatch);
    });
  }

  if (createForm) {
    createForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const payload = getCreatePayload();
      const res = await apiRequest('/api/v1/schools', 'POST', createForm.dataset.csrf, payload);
      allowConfirmedDuplicate = false;
      if (!res) return;
      if (!res.ok) {
        showFeedback(res.data?.error?.message || 'Failed to register school.', true);
        if (res.data?.error?.code === 'POTENTIAL_DUPLICATE_SCHOOL') {
          renderScreeningResults(res.data.error.details || [], true);
        } else if (res.data?.error?.code === 'DUPLICATE_INSTITUTION_CODE') {
          renderScreeningResults(res.data.error.details || [], false);
        }
        return;
      }
      window.location.reload();
    });
  }

  document.querySelectorAll('.js-save-school').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const schoolId = btn.dataset.schoolId;
      const nameInput = document.querySelector(`.js-school-name[data-school-id="${schoolId}"]`);
      const codeInput = document.querySelector(`.js-school-code[data-school-id="${schoolId}"]`);
      const res = await apiRequest(`/api/v1/schools/${schoolId}`, 'PATCH', btn.dataset.csrf, {
        name: nameInput?.value,
        institution_code: codeInput?.value
      });
      if (!res) return;
      if (!res.ok) {
        showFeedback(res.data?.error?.message || 'Failed to update school.', true);
        return;
      }
      window.location.reload();
    });
  });

  document.querySelectorAll('.js-toggle-school').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const schoolId = btn.dataset.schoolId;
      const nextActive = btn.dataset.nextActive === '1';
      const res = await apiRequest(`/api/v1/schools/${schoolId}`, 'PATCH', btn.dataset.csrf, {
        is_active: nextActive
      });
      if (!res) return;
      if (!res.ok) {
        showFeedback(res.data?.error?.message || 'Failed to update school status.', true);
        return;
      }
      window.location.reload();
    });
  });
})();
