(function () {
  const prefersReducedMotion =
    window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const progressBar = document.getElementById('page-progress');
  let progressTimer = null;

  function startLoading() {
    if (!progressBar) return;
    clearTimeout(progressTimer);
    progressBar.classList.remove('is-done');
    progressBar.classList.add('is-active');
  }

  function doneLoading() {
    if (!progressBar) return;
    progressBar.classList.remove('is-active');
    progressBar.classList.add('is-done');
    progressTimer = setTimeout(() => {
      progressBar.classList.remove('is-done');
    }, 300);
  }

  // Smooth prefetching of internal navigation links on hover / touch
  const prefetched = new Set();
  function prefetchUrl(url) {
    if (!url || prefetched.has(url)) return;
    prefetched.add(url);
    const link = document.createElement('link');
    link.rel = 'prefetch';
    link.href = url;
    document.head.appendChild(link);
  }

  document.addEventListener(
    'pointerenter',
    (e) => {
      const anchor = e.target && e.target.closest ? e.target.closest('a[href]') : null;
      if (!anchor) return;
      if (anchor.origin === window.location.origin && anchor.pathname !== window.location.pathname) {
        prefetchUrl(anchor.href);
      }
    },
    true
  );

  document.addEventListener('click', (e) => {
    const anchor = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!anchor) return;
    if (
      anchor.origin === window.location.origin &&
      !anchor.hasAttribute('download') &&
      anchor.target !== '_blank' &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.shiftKey
    ) {
      startLoading();
    }
  });

  document.addEventListener('submit', () => {
    startLoading();
  });

  window.addEventListener('pageshow', () => {
    doneLoading();
  });

  // Mobile navigation drawer toggle
  const navToggle = document.getElementById('nav-toggle');
  const navDrawer = document.getElementById('nav-drawer');
  if (navToggle && navDrawer) {
    navToggle.addEventListener('click', () => {
      const isOpen = navDrawer.classList.toggle('is-open');
      navToggle.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    });
  }

  // Grouped dropdown menus (Registers, Operations, Admin, Account)
  const navGroups = Array.from(document.querySelectorAll('.nav-group'));
  function closeAllNavGroups(except = null) {
    navGroups.forEach((group) => {
      if (group === except) return;
      group.classList.remove('is-open');
      const trigger = group.querySelector('.nav-group-trigger');
      if (trigger) trigger.setAttribute('aria-expanded', 'false');
    });
  }

  navGroups.forEach((group) => {
    const trigger = group.querySelector('.nav-group-trigger');
    if (!trigger) return;
    trigger.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = !group.classList.contains('is-open');
      closeAllNavGroups(willOpen ? group : null);
      group.classList.toggle('is-open', willOpen);
      trigger.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    });
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest || !e.target.closest('.nav-group')) {
      closeAllNavGroups();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeAllNavGroups();
    }
  });

  // Animated numeric counter
  function animateCounter(el) {
    const rawTarget = Number(el.dataset.countTo || 0);
    const suffix = el.dataset.countSuffix || '';
    const decimals = Number(el.dataset.countDecimals || 0);

    if (prefersReducedMotion) {
      el.textContent = rawTarget.toFixed(decimals) + suffix;
      return;
    }

    const duration = 550;
    const start = performance.now();

    function frame(now) {
      const elapsed = now - start;
      const t = Math.min(1, elapsed / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      const current = rawTarget * eased;
      el.textContent =
        (decimals > 0 ? current.toFixed(decimals) : Math.round(current).toLocaleString()) + suffix;
      if (t < 1) {
        requestAnimationFrame(frame);
      } else {
        el.textContent =
          (decimals > 0 ? rawTarget.toFixed(decimals) : rawTarget.toLocaleString()) + suffix;
      }
    }

    requestAnimationFrame(frame);
  }

  function animateVisualsInside(container) {
    container.querySelectorAll('[data-count-to]').forEach((counter) => {
      if (counter.dataset.counted === '1') return;
      counter.dataset.counted = '1';
      animateCounter(counter);
    });

    container.querySelectorAll('[data-progress-pct]').forEach((bar) => {
      const pct = Math.max(0, Math.min(100, Number(bar.dataset.progressPct || 0)));
      bar.style.width = `${pct}%`;
    });

    container.querySelectorAll('[data-ring-pct]').forEach((ring) => {
      const pct = Math.max(0, Math.min(100, Number(ring.dataset.ringPct || 0)));
      const circumference = Number(ring.dataset.ringCirc || 251.2);
      ring.style.strokeDashoffset = String(circumference * (1 - pct / 100));
    });
  }

  // Bidirectional scroll reveals (animates smoothly on scroll down & scroll up)
  const revealNodes = Array.from(document.querySelectorAll('.reveal'));
  if (!prefersReducedMotion && 'IntersectionObserver' in window && revealNodes.length > 0) {
    document.documentElement.classList.add('motion-ready');

    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add('is-visible');
            animateVisualsInside(entry.target);
          } else if (entry.target.offsetHeight < window.innerHeight * 1.5) {
            entry.target.classList.remove('is-visible');
            entry.target.querySelectorAll('[data-count-to]').forEach((c) => {
              delete c.dataset.counted;
            });
            entry.target.querySelectorAll('[data-progress-pct]').forEach((bar) => {
              bar.style.width = '0%';
            });
          }
        });
      },
      { threshold: 0, rootMargin: '0px 0px -8px 0px' }
    );

    revealNodes.forEach((node) => {
      const rect = node.getBoundingClientRect();
      if (rect.top < window.innerHeight && rect.bottom > 0) {
        node.classList.add('is-visible');
        animateVisualsInside(node);
      }
      observer.observe(node);
    });
  } else {
    revealNodes.forEach((node) => {
      node.classList.add('is-visible');
      animateVisualsInside(node);
    });
  }

  // Also animate any standalone counters/charts not wrapped in .reveal
  document.querySelectorAll('[data-count-to]').forEach((el) => {
    if (!el.closest('.reveal')) {
      animateCounter(el);
    }
  });

  // Shared Chart.js animation defaults for Phase 15+ charts
  window.RpfUi = {
    startLoading,
    doneLoading,
    animateCounter,
    chartDefaults: {
      animationDuration: prefersReducedMotion ? 0 : 750,
      colors: ['#a10e83', '#482e82', '#F59E0B', '#059669', '#0284c7']
    }
  };
})();
