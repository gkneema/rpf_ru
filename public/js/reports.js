(function () {
  const form = document.getElementById('create-report-form');
  const feedback = document.getElementById('reports-feedback');

  function showFeedback(message, isError) {
    if (!feedback) return;
    feedback.textContent = message;
    feedback.className = isError ? 'alert alert-error' : 'alert alert-success';
  }

  if (form) {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      window.RpfUi?.startLoading();
      const fd = new FormData(form);
      try {
        const res = await fetch('/api/v1/reports', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-csrf-token': form.dataset.csrf || ''
          },
          body: JSON.stringify({
            report_type: fd.get('report_type'),
            county_id: Number(fd.get('county_id')),
            title: fd.get('title'),
            narrative_summary: fd.get('narrative_summary')
          })
        });
        const data = await res.json();
        if (!res.ok) {
          showFeedback(data?.error?.message || 'Failed to create report draft.', true);
          window.RpfUi?.doneLoading();
          return;
        }
        window.location.href = `/reports/${data.data.id}`;
      } catch (_err) {
        showFeedback('Network error creating report draft.', true);
        window.RpfUi?.doneLoading();
      }
    });
  }
})();
