(function () {
  const form = document.getElementById('create-visit-form');
  const feedback = document.getElementById('visits-feedback');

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
      const payload = {
        school_id: Number(fd.get('school_id')),
        visit_date: fd.get('visit_date'),
        purpose: fd.get('purpose'),
        implementation_status: fd.get('implementation_status'),
        observations: fd.get('observations'),
        recommendations: fd.get('recommendations'),
        is_exception: fd.get('is_exception') === 'true',
        exception_reason: fd.get('exception_reason') || ''
      };

      try {
        const res = await fetch('/api/v1/visits', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-csrf-token': form.dataset.csrf || ''
          },
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!res.ok) {
          showFeedback(data?.error?.message || 'Failed to record school visit.', true);
          window.RpfUi?.doneLoading();
          return;
        }
        window.location.href = `/visits/${data.data.id}`;
      } catch (_err) {
        showFeedback('Network error recording school visit.', true);
        window.RpfUi?.doneLoading();
      }
    });
  }
})();
