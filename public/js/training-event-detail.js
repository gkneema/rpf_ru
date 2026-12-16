(function () {
  const feedback = document.getElementById('event-detail-feedback');
  const updateForm = document.getElementById('update-event-form');
  const quickAddRoomForm = document.getElementById('quick-add-room-form');
  const importForm = document.getElementById('import-invitations-form');
  const importFeedback = document.getElementById('import-invitations-feedback');
  const importResultBox = document.getElementById('import-invitations-result');
  const inviteForm = document.getElementById('invite-teachers-form');
  const pageEventId = updateForm?.dataset.eventId || importForm?.dataset.eventId || '';

  function appendAttendanceCta(container, evId) {
    if (!container || !evId) return;
    const link = document.createElement('a');
    link.href = `/training-events/${evId}/attendance`;
    link.className = 'btn btn-primary';
    link.textContent = 'Go to Attendance & Room Assignment';
    const wrapper = document.createElement('div');
    wrapper.className = 'pill-list';
    wrapper.appendChild(link);
    container.appendChild(wrapper);
  }

  function showFeedback(message, isError, scroll = true, withAttendanceCta = false) {
    if (feedback) {
      feedback.textContent = message;
      feedback.className = isError ? 'alert alert-error' : 'alert alert-success';
      if (withAttendanceCta && !isError && pageEventId) {
        appendAttendanceCta(feedback, pageEventId);
      }
      if (scroll) feedback.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }

  function showImportFeedback(message, isError, withAttendanceCta = false) {
    if (!importFeedback) return;
    importFeedback.textContent = message;
    importFeedback.className = isError ? 'alert alert-error' : 'alert alert-success';
    if (withAttendanceCta && !isError && pageEventId) {
      appendAttendanceCta(importFeedback, pageEventId);
    }
  }

  const flashKey = pageEventId ? `rpf_import_flash_${pageEventId}` : '';
  if (flashKey) {
    try {
      const savedFlash = window.sessionStorage.getItem(flashKey);
      if (savedFlash) {
        window.sessionStorage.removeItem(flashKey);
        const parsed = JSON.parse(savedFlash);
        if (parsed?.message) {
          showFeedback(parsed.message, Boolean(parsed.isError), false, true);
          showImportFeedback(parsed.message, Boolean(parsed.isError), true);
        }
      }
    } catch (_err) {
      // Ignore unavailable storage
    }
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
        showFeedback(data?.error?.message || 'Request failed.', true);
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

  function renderImportResult(summary) {
    if (!importResultBox || !summary) return;
    importResultBox.className = '';
    importResultBox.textContent = '';

    const banner = document.createElement('div');
    banner.className = summary.error_count > 0 ? 'alert alert-error' : 'alert alert-success';
    const extraSchoolNote = summary.created_schools > 0 ? `, ${summary.created_schools} new school(s) registered` : '';
    banner.textContent =
      `${summary.mode === 'dry_run' ? 'Dry run preview' : 'Import complete'}: ` +
      `${summary.invited} invited, ${summary.created_teachers} new teacher(s) registered${extraSchoolNote}, ` +
      `${summary.already_invited} already invited, ${summary.error_count} error(s) out of ${summary.total_rows} row(s).`;
    importResultBox.appendChild(banner);

    if (Array.isArray(summary.rows) && summary.rows.length > 0) {
      const wrap = document.createElement('div');
      wrap.className = 'table-wrap';
      const table = document.createElement('table');
      table.className = 'responsive-table';
      const thead = document.createElement('thead');
      thead.innerHTML = '<tr><th>Row</th><th>Teacher</th><th>Outcome</th><th>Details</th></tr>';
      table.appendChild(thead);
      const tbody = document.createElement('tbody');
      for (const r of summary.rows) {
        const tr = document.createElement('tr');
        const cells = [
          String(r.rowNumber),
          String(r.teacher_name || ''),
          String(r.action || ''),
          String(r.message || '')
        ];
        cells.forEach((text) => {
          const td = document.createElement('td');
          td.textContent = text;
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      wrap.appendChild(table);
      importResultBox.appendChild(wrap);
    }

    if (summary.mode === 'commit' && (summary.invited > 0 || summary.created_teachers > 0)) {
      const actionBar = document.createElement('div');
      actionBar.className = 'pill-list';
      const refreshBtn = document.createElement('button');
      refreshBtn.type = 'button';
      refreshBtn.className = 'btn btn-primary';
      refreshBtn.textContent = 'Refresh Invited Teachers List';
      refreshBtn.addEventListener('click', () => window.location.reload());
      actionBar.appendChild(refreshBtn);
      importResultBox.appendChild(actionBar);
    }
  }

  if (updateForm) {
    updateForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const eventId = updateForm.dataset.eventId;
      const isPlanned = updateForm.dataset.planned === '1';
      const fd = new FormData(updateForm);
      const payload = {
        title: fd.get('title'),
        venue: fd.get('venue'),
        status: fd.get('status'),
        qualifying_days_required: Number(fd.get('qualifying_days_required') || 1),
        notes: fd.get('notes') || ''
      };
      if (isPlanned) {
        if (fd.get('county_id')) payload.county_id = Number(fd.get('county_id'));
        payload.school_category_id = fd.get('school_category_id') ? Number(fd.get('school_category_id')) : null;
        if (fd.get('event_type')) payload.event_type = fd.get('event_type');
        payload.parent_initial_event_id = fd.get('parent_initial_event_id')
          ? Number(fd.get('parent_initial_event_id'))
          : null;
        if (fd.get('start_date')) payload.start_date = fd.get('start_date');
        if (fd.get('end_date')) payload.end_date = fd.get('end_date');
      }

      const data = await apiRequest(`/api/v1/training-events/${eventId}`, 'PATCH', updateForm.dataset.csrf, payload);
      if (data) window.location.reload();
    });
  }

  document.querySelectorAll('.js-save-room').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const eventId = btn.dataset.eventId;
      const roomId = btn.dataset.roomId;
      const nameInput = document.querySelector(`.js-edit-room-name[data-room-id="${roomId}"]`);
      const capInput = document.querySelector(`.js-edit-room-capacity[data-room-id="${roomId}"]`);
      const data = await apiRequest(
        `/api/v1/logistics/events/${eventId}/rooms/${roomId}`,
        'PATCH',
        btn.dataset.csrf,
        {
          room_name: nameInput?.value,
          capacity: Number(capInput?.value || 0)
        }
      );
      if (data) window.location.reload();
    });
  });

  if (quickAddRoomForm) {
    quickAddRoomForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const eventId = quickAddRoomForm.dataset.eventId;
      const fd = new FormData(quickAddRoomForm);
      const data = await apiRequest(
        `/api/v1/logistics/events/${eventId}/rooms`,
        'POST',
        quickAddRoomForm.dataset.csrf,
        {
          room_name: fd.get('room_name'),
          capacity: Number(fd.get('capacity') || 0),
          school_category_id: fd.get('school_category_id') ? Number(fd.get('school_category_id')) : null
        }
      );
      if (data) window.location.reload();
    });
  }

  if (importForm) {
    importForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const eventId = importForm.dataset.eventId;
      const fileInput = importForm.querySelector('input[type="file"]');
      if (!fileInput || !fileInput.files || !fileInput.files[0]) {
        showFeedback('Select an .xlsx or .csv file first.', true);
        return;
      }
      const fd = new FormData(importForm);
      window.RpfUi?.startLoading();
      try {
        const res = await fetch(`/api/v1/training-events/${eventId}/invitations/import`, {
          method: 'POST',
          headers: {
            'x-csrf-token': importForm.dataset.csrf || ''
          },
          body: fd
        });
        const body = await res.json();
        window.RpfUi?.doneLoading();
        if (!res.ok) {
          const errMsg = body?.error?.message || 'Spreadsheet import failed.';
          showFeedback(errMsg, true);
          showImportFeedback(errMsg, true);
          return;
        }
        const s = body.data;
        const schoolNote = s.created_schools > 0 ? `, ${s.created_schools} new school(s) registered` : '';
        const summaryMsg =
          `${s.mode === 'dry_run' ? 'Dry run preview' : 'Upload successful'}: ` +
          `${s.invited} invited teacher(s) added, ${s.created_teachers} new teacher(s) registered${schoolNote}, ` +
          `${s.already_invited} already invited, ${s.error_count} error(s) out of ${s.total_rows} row(s).`;

        renderImportResult(s);
        showImportFeedback(summaryMsg, s.error_count > 0);
        showFeedback(summaryMsg, s.error_count > 0, false);

        if (s.mode === 'commit' && s.error_count === 0) {
          if (flashKey) {
            try {
              window.sessionStorage.setItem(flashKey, JSON.stringify({ message: summaryMsg, isError: false }));
            } catch (_err) {
              // Ignore unavailable storage
            }
          }
          window.location.reload();
        } else {
          importFeedback?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        }
      } catch (_err) {
        window.RpfUi?.doneLoading();
        showFeedback('Network error uploading spreadsheet.', true);
        showImportFeedback('Network error uploading spreadsheet.', true);
      }
    });
  }

  if (inviteForm) {
    inviteForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const eventId = inviteForm.dataset.eventId;
      const checked = [...inviteForm.querySelectorAll('input[name="teacher_ids"]:checked')].map((el) =>
        Number(el.value)
      );
      if (checked.length === 0) {
        showFeedback('Select at least one teacher to invite.', true);
        return;
      }
      const data = await apiRequest(
        `/api/v1/training-events/${eventId}/invitations`,
        'POST',
        inviteForm.dataset.csrf,
        { teacher_ids: checked }
      );
      if (data) window.location.reload();
    });
  }

  document.querySelectorAll('.js-invitation-status').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const eventId = btn.dataset.eventId;
      const invitationId = btn.dataset.invitationId;
      const status = btn.dataset.status;
      const data = await apiRequest(
        `/api/v1/training-events/${eventId}/invitations/${invitationId}`,
        'PATCH',
        btn.dataset.csrf,
        { invitation_status: status }
      );
      if (data) window.location.reload();
    });
  });
})();
