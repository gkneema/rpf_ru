(function () {
  const form = document.getElementById('create-event-form');
  const feedback = document.getElementById('training-events-feedback');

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
      const parentRaw = String(fd.get('parent_initial_event_id') || '').trim();
      const catRaw = String(fd.get('school_category_id') || '').trim();

      const payload = {
        event_type: fd.get('event_type'),
        parent_initial_event_id: parentRaw ? Number(parentRaw) : null,
        county_id: Number(fd.get('county_id')),
        school_category_id: catRaw ? Number(catRaw) : null,
        title: fd.get('title'),
        venue: fd.get('venue'),
        start_date: fd.get('start_date'),
        end_date: fd.get('end_date'),
        qualifying_days_required: Number(fd.get('qualifying_days_required') || 1),
        notes: fd.get('notes')
      };

      try {
        const res = await fetch('/api/v1/training-events', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-csrf-token': form.dataset.csrf || ''
          },
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!res.ok) {
          showFeedback(data?.error?.message || 'Failed to create training event.', true);
          window.RpfUi?.doneLoading();
          return;
        }
        window.location.href = `/training-events/${data.data.id}`;
      } catch (_err) {
        showFeedback('Network error creating training event.', true);
        window.RpfUi?.doneLoading();
      }
    });
  }
})();
