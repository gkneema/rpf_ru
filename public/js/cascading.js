(function () {
  const form = document.getElementById('create-cascading-form');
  const feedback = document.getElementById('cascading-feedback');
  const dupPanel = document.getElementById('cascading-duplicate-panel');
  let confirmDuplicate = false;

  function showFeedback(message, isError) {
    if (!feedback) return;
    feedback.textContent = message;
    feedback.className = isError ? 'alert alert-error' : 'alert alert-success';
  }

  function renderDuplicateWarning(matches) {
    if (!dupPanel) return;
    dupPanel.innerHTML = '';
    const title = document.createElement('strong');
    title.textContent = 'Same-day cascading session already recorded:';
    dupPanel.appendChild(title);

    const list = document.createElement('ul');
    for (const m of matches || []) {
      const li = document.createElement('li');
      li.textContent = `#${m.id} (${m.session_date}) — ${m.conducting_teacher_name} at ${m.school_name}: ${m.topics_covered}`;
      list.appendChild(li);
    }
    dupPanel.appendChild(list);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-primary';
    btn.textContent = 'Confirm & Record Flagged Session (Requires Rationale Above)';
    btn.addEventListener('click', () => {
      confirmDuplicate = true;
      form?.requestSubmit();
    });
    dupPanel.appendChild(btn);
    dupPanel.className = 'alert alert-warning';
  }

  if (form) {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      window.RpfUi?.startLoading();
      const fd = new FormData(form);
      const payload = {
        conducting_teacher_id: Number(fd.get('conducting_teacher_id')),
        session_date: fd.get('session_date'),
        topics_covered: fd.get('topics_covered'),
        reported_participant_count: Number(fd.get('reported_participant_count') || 0),
        notes: fd.get('notes'),
        confirm_duplicate: confirmDuplicate,
        duplicate_flag_reason: fd.get('duplicate_flag_reason') || ''
      };
      confirmDuplicate = false;

      try {
        const res = await fetch('/api/v1/cascading', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-csrf-token': form.dataset.csrf || ''
          },
          body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (!res.ok) {
          showFeedback(data?.error?.message || 'Failed to record cascading session.', true);
          if (data?.error?.code === 'POTENTIAL_DUPLICATE_SESSION') {
            renderDuplicateWarning(data.error.details || []);
          }
          window.RpfUi?.doneLoading();
          return;
        }
        window.location.href = `/cascading/${data.data.id}`;
      } catch (_err) {
        showFeedback('Network error recording cascading session.', true);
        window.RpfUi?.doneLoading();
      }
    });
  }
})();
