// CSP-safe theme bootstrapper: syncs stored light/dark override with <meta name="color-scheme">.
(function initTheme() {
  const STORAGE_KEY = 'maia_work_theme';
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (!meta) return;

  function apply(value) {
    meta.content = value === 'light' || value === 'dark' ? value : 'light dark';
  }

  try {
    apply(localStorage.getItem(STORAGE_KEY));
  } catch {
    apply(null);
  }

  window.addEventListener('storage', (event) => {
    if (event.key === STORAGE_KEY) apply(event.newValue);
  });
})();
