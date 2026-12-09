(function () {
  const form = document.getElementById('bulk-import-form');
  const feedback = document.getElementById('imports-feedback');
  const resultsSection = document.getElementById('import-results-section');
  const resultsHeading = document.getElementById('import-results-heading');
  const resultsSummary = document.getElementById('import-results-summary');
  const resultsTbody = document.getElementById('import-results-tbody');

  function showFeedback(message, isError) {
    if (!feedback) return;
    feedback.textContent = message;
    feedback.className = isError ? 'alert alert-error' : 'alert alert-success';
  }

  function renderBatchResult(batch) {
    if (!resultsSection || !resultsTbody || !resultsSummary) return;
    resultsSection.classList.remove('hidden');
    resultsHeading.textContent = `Batch #${batch.id} — ${batch.import_type} (${batch.mode})`;

    resultsSummary.innerHTML = '';
    const badges = [
      `Total: ${batch.total_rows}`,
      `Created/Would Create: ${batch.created_count}`,
      `Updated/Would Update: ${batch.updated_count}`,
      `Skipped: ${batch.skipped_count}`,
      `Errors: ${batch.error_count}`,
      `Status: ${batch.status}`
    ];
    for (const label of badges) {
      const span = document.createElement('span');
      span.className = 'badge badge-info';
      span.textContent = label;
      resultsSummary.appendChild(span);
    }

    resultsTbody.innerHTML = '';
    for (const row of batch.rows || []) {
      const tr = document.createElement('tr');
      const rowNum = row.rowNumber ?? row.row_number;
      const msg = row.errorMessage ?? row.error_message ?? 'OK';
      const entityId = row.entityId ?? row.entity_id;

      const tdRow = document.createElement('td');
      tdRow.dataset.label = 'Row #';
      tdRow.textContent = String(rowNum);

      const tdAction = document.createElement('td');
      tdAction.dataset.label = 'Outcome';
      const badge = document.createElement('span');
      badge.className =
        row.action === 'error'
          ? 'badge badge-muted'
          : row.action === 'created' || row.action === 'updated'
            ? 'badge badge-success'
            : 'badge badge-info';
      badge.textContent = row.action;
      tdAction.appendChild(badge);

      const tdMsg = document.createElement('td');
      tdMsg.dataset.label = 'Details / Message';
      tdMsg.textContent = msg;

      const tdId = document.createElement('td');
      tdId.dataset.label = 'Record ID';
      tdId.textContent = entityId ? `#${entityId}` : '—';

      tr.append(tdRow, tdAction, tdMsg, tdId);
      resultsTbody.appendChild(tr);
    }
  }

  if (form) {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const fileInput = document.getElementById('import_file');
      const importType = document.getElementById('import_type')?.value || 'schools';
      const mode = document.getElementById('import_mode')?.value || 'dry_run';
      const updateExisting = document.getElementById('update_existing')?.value || 'false';

      if (!fileInput?.files?.[0]) {
        showFeedback('Please choose a .csv or .xlsx file first.', true);
        return;
      }

      const body = new FormData();
      body.append('file', fileInput.files[0]);
      body.append('mode', mode);
      body.append('update_existing', updateExisting);

      window.RpfUi?.startLoading();
      try {
        const res = await fetch(`/api/v1/imports/${encodeURIComponent(importType)}`, {
          method: 'POST',
          headers: {
            'x-csrf-token': form.dataset.csrf || ''
          },
          body
        });
        const data = await res.json();
        window.RpfUi?.doneLoading();

        if (!res.ok) {
          showFeedback(data?.error?.message || 'Import upload failed.', true);
          return;
        }
        const batch = data.data;
        showFeedback(
          `${batch.mode === 'commit' ? 'Import committed' : 'Dry-run preview completed'}: ${batch.created_count} created, ${batch.updated_count} updated, ${batch.skipped_count} skipped, ${batch.error_count} error(s).`,
          batch.error_count > 0 && batch.created_count === 0 && batch.updated_count === 0
        );
        renderBatchResult(batch);
      } catch (_err) {
        window.RpfUi?.doneLoading();
        showFeedback('Network error uploading import file.', true);
      }
    });
  }

  document.querySelectorAll('.js-inspect-import').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const importId = btn.dataset.importId;
      window.RpfUi?.startLoading();
      try {
        const res = await fetch(`/api/v1/imports/${importId}`);
        const data = await res.json();
        window.RpfUi?.doneLoading();
        if (!res.ok) {
          showFeedback(data?.error?.message || 'Failed to load batch details.', true);
          return;
        }
        renderBatchResult(data.data);
        resultsSection?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } catch (_err) {
        window.RpfUi?.doneLoading();
        showFeedback('Network error loading batch details.', true);
      }
    });
  });
})();
