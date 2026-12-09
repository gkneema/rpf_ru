(function () {
  const form = document.getElementById('evidence-upload-form');
  const feedback = document.getElementById('evidence-feedback');

  function showFeedback(message, isError) {
    if (!feedback) return;
    feedback.textContent = message;
    feedback.className = isError ? 'alert alert-error' : 'alert alert-success';
  }

  if (form) {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const filesInput = document.getElementById('evidence_files');
      const descInput = document.getElementById('evidence_description');
      if (!filesInput?.files?.length) {
        showFeedback('Select at least one file to upload.', true);
        return;
      }

      const body = new FormData();
      for (const file of filesInput.files) {
        body.append('files', file);
      }
      if (descInput?.value) {
        body.append('description', descInput.value);
      }

      window.RpfUi?.startLoading();
      try {
        const res = await fetch(
          `/api/v1/evidence/${encodeURIComponent(form.dataset.entityType)}/${encodeURIComponent(form.dataset.entityId)}`,
          {
            method: 'POST',
            headers: {
              'x-csrf-token': form.dataset.csrf || ''
            },
            body
          }
        );
        const data = await res.json();
        if (!res.ok) {
          showFeedback(data?.error?.message || 'Failed to upload evidence.', true);
          window.RpfUi?.doneLoading();
          return;
        }
        window.location.reload();
      } catch (_err) {
        showFeedback('Network error uploading evidence.', true);
        window.RpfUi?.doneLoading();
      }
    });
  }

  document.querySelectorAll('.js-remove-evidence').forEach((btn) => {
    btn.addEventListener('click', async () => {
      window.RpfUi?.startLoading();
      try {
        const res = await fetch(`/api/v1/evidence/${btn.dataset.docId}`, {
          method: 'DELETE',
          headers: {
            'x-csrf-token': btn.dataset.csrf || ''
          }
        });
        const data = await res.json();
        if (!res.ok) {
          showFeedback(data?.error?.message || 'Failed to remove document.', true);
          window.RpfUi?.doneLoading();
          return;
        }
        window.location.reload();
      } catch (_err) {
        showFeedback('Network error removing document.', true);
        window.RpfUi?.doneLoading();
      }
    });
  });
})();
