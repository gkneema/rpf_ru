(function () {
  const feedback = document.getElementById('teachers-feedback');
  const duplicatePanel = document.getElementById('teacher-duplicate-panel');
  const createForm = document.getElementById('create-teacher-form');
  const screenBtn = document.getElementById('btn-screen-teacher-duplicates');
  let allowConfirmedDuplicate = false;

  function showFeedback(message, isError) {
    if (!feedback) return;
    feedback.textContent = message;
    feedback.className = isError ? 'alert alert-error' : 'alert alert-success';
  }

  function clearDuplicatePanel() {
    if (!duplicatePanel) return;
    duplicatePanel.innerHTML = '';
    duplicatePanel.className = 'alert alert-warning hidden';
  }

  function formatMatchLabel(match) {
    switch (match.match_type) {
      case 'exact_tsc_number':
        return 'Exact TSC Number (Blocked)';
      case 'exact_email':
        return 'Matching Email';
      case 'exact_phone':
        return 'Matching Phone';
      case 'exact_name_in_school':
        return 'Exact Normalized Name in School';
      default:
        return `Similar Name in School (${Math.round((match.similarity || 0) * 100)}%)`;
    }
  }

  function renderDuplicateMatches(matches, canConfirmDuplicate) {
    if (!duplicatePanel) return;
    duplicatePanel.innerHTML = '';
    if (!matches || matches.length === 0) {
      duplicatePanel.textContent = 'Duplicate screening passed: no matching teacher records found.';
      duplicatePanel.className = 'alert alert-success';
      return;
    }

    const title = document.createElement('strong');
    title.textContent = `Potential duplicate teacher match(es) detected (${matches.length}):`;
    duplicatePanel.appendChild(title);

    const list = document.createElement('ul');
    for (const m of matches) {
      const li = document.createElement('li');
      const tscLabel = m.tsc_number ? ` [TSC: ${m.tsc_number}]` : '';
      const contactBits = [m.phone, m.email].filter(Boolean).join(', ');
      const contactLabel = contactBits ? ` (${contactBits})` : '';
      li.textContent = `${m.full_name}${tscLabel}${contactLabel} — ${m.school_name} (${m.county_name}) · ${formatMatchLabel(m)}`;
      list.appendChild(li);
    }
    duplicatePanel.appendChild(list);

    if (canConfirmDuplicate) {
      const confirmBtn = document.createElement('button');
      confirmBtn.type = 'button';
      confirmBtn.className = 'btn btn-primary';
      confirmBtn.textContent = 'Confirm & Register Distinct Teacher';
      confirmBtn.addEventListener('click', () => {
        allowConfirmedDuplicate = true;
        createForm?.requestSubmit();
      });
      duplicatePanel.appendChild(confirmBtn);
    }

    duplicatePanel.className = 'alert alert-warning';
  }

  function getCreatePayload() {
    const formData = new FormData(createForm);
    return {
      school_id: Number(formData.get('school_id')),
      full_name: formData.get('full_name'),
      tsc_number: formData.get('tsc_number'),
      phone: formData.get('phone'),
      email: formData.get('email'),
      teaching_grades: formData.get('teaching_grades'),
      subject_area: formData.get('subject_area'),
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
      clearDuplicatePanel();
      const payload = getCreatePayload();
      if (!payload.full_name || !String(payload.full_name).trim()) {
        showFeedback('Enter a teacher name before running duplicate screening.', true);
        return;
      }
      const res = await apiRequest('/api/v1/teachers/screen-duplicates', 'POST', createForm.dataset.csrf, {
        school_id: payload.school_id || null,
        full_name: payload.full_name,
        tsc_number: payload.tsc_number,
        phone: payload.phone,
        email: payload.email
      });
      if (!res) return;
      if (!res.ok) {
        showFeedback(res.data?.error?.message || 'Duplicate screening failed.', true);
        return;
      }
      const matches = res.data?.data?.matches || [];
      const hasTscConflict = Boolean(res.data?.data?.has_tsc_conflict);
      renderDuplicateMatches(matches, matches.length > 0 && !hasTscConflict);
    });
  }

  if (createForm) {
    createForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const payload = getCreatePayload();
      const res = await apiRequest('/api/v1/teachers', 'POST', createForm.dataset.csrf, payload);
      allowConfirmedDuplicate = false;
      if (!res) return;
      if (!res.ok) {
        showFeedback(res.data?.error?.message || 'Failed to register teacher.', true);
        if (res.data?.error?.code === 'POTENTIAL_DUPLICATE_TEACHER') {
          renderDuplicateMatches(res.data.error.details || [], true);
        } else if (res.data?.error?.code === 'DUPLICATE_TSC_NUMBER') {
          renderDuplicateMatches(res.data.error.details || [], false);
        }
        return;
      }
      window.location.reload();
    });
  }

  document.querySelectorAll('.js-save-teacher').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const teacherId = btn.dataset.teacherId;
      const nameInput = document.querySelector(`.js-teacher-name[data-teacher-id="${teacherId}"]`);
      const tscInput = document.querySelector(`.js-teacher-tsc[data-teacher-id="${teacherId}"]`);
      const phoneInput = document.querySelector(`.js-teacher-phone[data-teacher-id="${teacherId}"]`);
      const schoolSelect = document.querySelector(`.js-teacher-school[data-teacher-id="${teacherId}"]`);

      const res = await apiRequest(`/api/v1/teachers/${teacherId}`, 'PATCH', btn.dataset.csrf, {
        full_name: nameInput?.value,
        tsc_number: tscInput?.value,
        phone: phoneInput?.value,
        school_id: schoolSelect ? Number(schoolSelect.value) : undefined
      });
      if (!res) return;
      if (!res.ok) {
        showFeedback(res.data?.error?.message || 'Failed to update teacher.', true);
        return;
      }
      window.location.reload();
    });
  });

  document.querySelectorAll('.js-toggle-teacher').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const teacherId = btn.dataset.teacherId;
      const nextActive = btn.dataset.nextActive === '1';
      const res = await apiRequest(`/api/v1/teachers/${teacherId}`, 'PATCH', btn.dataset.csrf, {
        is_active: nextActive
      });
      if (!res) return;
      if (!res.ok) {
        showFeedback(res.data?.error?.message || 'Failed to update teacher status.', true);
        return;
      }
      window.location.reload();
    });
  });
})();
