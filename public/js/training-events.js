(function () {
  const form = document.getElementById('create-event-form');
  const feedback = document.getElementById('training-events-feedback');
  const roomsList = document.getElementById('event-rooms-list');
  const addRoomBtn = document.getElementById('add-room-row-btn');
  const resetRoomsBtn = document.getElementById('reset-default-rooms-btn');
  const totalCapEl = document.getElementById('rooms-total-capacity');

  const DEFAULT_ROOMS = [
    { room_name: 'Room 1', capacity: 50 },
    { room_name: 'Room 2', capacity: 50 },
    { room_name: 'Room 3', capacity: 46 }
  ];

  function showFeedback(message, isError) {
    if (!feedback) return;
    feedback.textContent = message;
    feedback.className = isError ? 'alert alert-error' : 'alert alert-success';
  }

  function updateTotalCapacity() {
    if (!roomsList || !totalCapEl) return;
    let total = 0;
    roomsList.querySelectorAll('.js-room-capacity').forEach((input) => {
      const val = Number.parseInt(input.value, 10);
      if (Number.isInteger(val) && val > 0) total += val;
    });
    totalCapEl.textContent = String(total);
  }

  function createRoomRowElement(name, capacity) {
    const row = document.createElement('div');
    row.className = 'room-builder-row';

    const nameWrap = document.createElement('div');
    const nameLabel = document.createElement('label');
    nameLabel.textContent = 'Room Name';
    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'js-room-name';
    nameInput.value = name;
    nameInput.required = true;
    nameInput.maxLength = 120;
    nameWrap.appendChild(nameLabel);
    nameWrap.appendChild(nameInput);

    const capWrap = document.createElement('div');
    const capLabel = document.createElement('label');
    capLabel.textContent = 'Capacity (People)';
    const capInput = document.createElement('input');
    capInput.type = 'number';
    capInput.className = 'js-room-capacity';
    capInput.min = '1';
    capInput.max = '10000';
    capInput.value = String(capacity);
    capInput.required = true;
    capWrap.appendChild(capLabel);
    capWrap.appendChild(capInput);

    const actionWrap = document.createElement('div');
    actionWrap.className = 'room-row-actions';
    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'btn btn-secondary js-remove-room';
    removeBtn.textContent = 'Remove';
    actionWrap.appendChild(removeBtn);

    row.appendChild(nameWrap);
    row.appendChild(capWrap);
    row.appendChild(actionWrap);
    return row;
  }

  if (roomsList) {
    roomsList.addEventListener('input', (e) => {
      if (e.target && e.target.classList && e.target.classList.contains('js-room-capacity')) {
        updateTotalCapacity();
      }
    });

    roomsList.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('.js-remove-room') : null;
      if (!btn) return;
      const row = btn.closest('.room-builder-row');
      if (row) {
        row.remove();
        updateTotalCapacity();
      }
    });
  }

  if (addRoomBtn && roomsList) {
    addRoomBtn.addEventListener('click', () => {
      const nextNum = roomsList.querySelectorAll('.room-builder-row').length + 1;
      roomsList.appendChild(createRoomRowElement(`Room ${nextNum}`, 40));
      updateTotalCapacity();
    });
  }

  if (resetRoomsBtn && roomsList) {
    resetRoomsBtn.addEventListener('click', () => {
      roomsList.innerHTML = '';
      for (const rm of DEFAULT_ROOMS) {
        roomsList.appendChild(createRoomRowElement(rm.room_name, rm.capacity));
      }
      updateTotalCapacity();
    });
  }

  if (form) {
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      window.RpfUi?.startLoading();
      const fd = new FormData(form);
      const parentRaw = String(fd.get('parent_initial_event_id') || '').trim();
      const catRaw = String(fd.get('school_category_id') || '').trim();

      const rooms = [];
      if (roomsList) {
        roomsList.querySelectorAll('.room-builder-row').forEach((row) => {
          const roomName = String(row.querySelector('.js-room-name')?.value || '').trim();
          const capacity = Number.parseInt(row.querySelector('.js-room-capacity')?.value || '0', 10);
          if (roomName) {
            rooms.push({ room_name: roomName, capacity });
          }
        });
      }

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
        notes: fd.get('notes'),
        rooms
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
