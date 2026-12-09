(function () {
  const filterForm = document.getElementById('dashboard-filter-form');
  const modeBadge = document.getElementById('dashboard-mode-badge');
  const charts = {};

  const PALETTE = {
    maroon: '#a10e83',
    maroonSoft: 'rgba(161, 14, 131, 0.72)',
    purple: '#482e82',
    purpleSoft: 'rgba(72, 46, 130, 0.72)',
    gold: '#F59E0B',
    goldSoft: 'rgba(245, 158, 11, 0.78)',
    teal: '#0f766e',
    slate: '#94a3b8'
  };

  function destroyChart(key) {
    if (charts[key]) {
      charts[key].destroy();
      charts[key] = null;
    }
  }

  function updateKpiCards(summary) {
    if (modeBadge) {
      modeBadge.textContent =
        summary.mode === 'official' ? 'Official Approved Metrics Only' : 'Provisional Operational Metrics';
      modeBadge.className = summary.mode === 'official' ? 'badge badge-success' : 'badge badge-info';
    }

    for (const ind of summary.indicators || []) {
      const card = document.querySelector(`[data-indicator-code="${ind.code}"]`);
      if (!card) continue;
      const valEl = card.querySelector('.js-ind-actual');
      const barEl = card.querySelector('.js-ind-bar');
      const metaEl = card.querySelector('.js-ind-meta');

      if (valEl) valEl.textContent = String(ind.actual);
      if (barEl) {
        const pct = ind.attainment_pct !== null ? Math.min(100, Math.round(ind.attainment_pct)) : 0;
        barEl.style.width = `${pct}%`;
      }
      if (metaEl) {
        metaEl.textContent = `Target: ${ind.target_value !== null ? ind.target_value : 'Unconfirmed'} · Attainment: ${ind.attainment_label}`;
      }
    }
  }

  function renderCharts(summary) {
    if (typeof window.Chart !== 'function') return;

    // 1. Indicators vs Targets
    const indCtx = document.getElementById('chart-indicators');
    if (indCtx) {
      destroyChart('indicators');
      const labels = (summary.indicators || []).map((i) => i.label);
      const actuals = (summary.indicators || []).map((i) => i.actual);
      const targets = (summary.indicators || []).map((i) => i.target_value ?? 0);

      charts.indicators = new window.Chart(indCtx, {
        type: 'bar',
        data: {
          labels,
          datasets: [
            {
              label: summary.mode === 'official' ? 'Official Approved' : 'Provisional Actual',
              data: actuals,
              backgroundColor: PALETTE.maroonSoft,
              borderRadius: 6
            },
            {
              label: 'Target',
              data: targets,
              backgroundColor: PALETTE.goldSoft,
              borderRadius: 6
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          scales: { y: { beginAtZero: true } }
        }
      });
    }

    // 2. County Comparison
    const countyCtx = document.getElementById('chart-counties');
    if (countyCtx) {
      destroyChart('counties');
      const rows = summary.by_county || [];
      charts.counties = new window.Chart(countyCtx, {
        type: 'bar',
        data: {
          labels: rows.map((r) => r.county_name),
          datasets: [
            { label: 'Initial Trained', data: rows.map((r) => r.teachers_initial_trained), backgroundColor: PALETTE.maroonSoft },
            { label: 'Review Trained', data: rows.map((r) => r.teachers_review_trained), backgroundColor: PALETTE.purpleSoft },
            { label: 'Schools Visited', data: rows.map((r) => r.schools_visited), backgroundColor: PALETTE.goldSoft },
            { label: 'Cascaded', data: rows.map((r) => r.teachers_cascaded), backgroundColor: PALETTE.teal }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          scales: { y: { beginAtZero: true } }
        }
      });
    }

    // 3. School Category Breakdown
    const catCtx = document.getElementById('chart-categories');
    if (catCtx) {
      destroyChart('categories');
      const rows = summary.by_category || [];
      const totals = rows.map(
        (r) => r.teachers_initial_trained + r.teachers_review_trained + r.teachers_cascaded
      );
      charts.categories = new window.Chart(catCtx, {
        type: 'doughnut',
        data: {
          labels: rows.map((r) => r.category_name),
          datasets: [
            {
              data: totals.some((v) => v > 0) ? totals : rows.map(() => 0),
              backgroundColor: [PALETTE.maroon, PALETTE.purple, PALETTE.gold, PALETTE.teal, PALETTE.slate]
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false
        }
      });
    }

    // 4. Report Workflow Pipeline
    const pipeCtx = document.getElementById('chart-pipeline');
    if (pipeCtx) {
      destroyChart('pipeline');
      const p = summary.report_pipeline || {};
      charts.pipeline = new window.Chart(pipeCtx, {
        type: 'doughnut',
        data: {
          labels: ['Draft', 'Pending Approval', 'Correction Required', 'Resubmitted', 'Approved'],
          datasets: [
            {
              data: [
                p.Draft || 0,
                p['Submitted - Pending Approval'] || 0,
                p['Correction Required'] || 0,
                p.Resubmitted || 0,
                p.Approved || 0
              ],
              backgroundColor: [PALETTE.slate, PALETTE.gold, '#dc2626', PALETTE.purple, PALETTE.teal]
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false
        }
      });
    }
  }

  function syncExportLinks(params) {
    document.querySelectorAll('[data-export-format]').forEach((link) => {
      const fmt = link.dataset.exportFormat;
      if (!fmt) return;
      const exportParams = new URLSearchParams(params.toString());
      exportParams.set('format', fmt);
      link.setAttribute('href', `/api/v1/exports/dashboard?${exportParams.toString()}`);
    });
  }

  async function loadSummary() {
    if (!filterForm) return;
    const fd = new FormData(filterForm);
    const params = new URLSearchParams();
    const mode = fd.get('mode') || filterForm.dataset.defaultMode || 'official';
    params.set('mode', String(mode));
    if (fd.get('county_id')) params.set('county_id', String(fd.get('county_id')));
    if (fd.get('school_category_id')) params.set('school_category_id', String(fd.get('school_category_id')));
    syncExportLinks(params);

    window.RpfUi?.startLoading();
    try {
      const res = await fetch(`/api/v1/dashboard/summary?${params.toString()}`);
      const body = await res.json();
      window.RpfUi?.doneLoading();
      if (!res.ok) return;
      updateKpiCards(body.data);
      renderCharts(body.data);
    } catch (_err) {
      window.RpfUi?.doneLoading();
    }
  }

  if (filterForm) {
    filterForm.addEventListener('submit', (event) => {
      event.preventDefault();
      loadSummary();
    });
    window.addEventListener('DOMContentLoaded', () => {
      loadSummary();
    });
  }
})();
