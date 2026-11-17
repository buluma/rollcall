/* global getCookieValue, fetchJson, getStoredToken, clearStoredToken, updateSidebarJobsIndicator, resyncStoredToken, refreshStorageStats, wireSidebarToggle, closeMobileSidebarDrawer */
'use strict';

// Shared by every standalone page. Page-specific data loading stays in app.js/person.js.
(function () {
  const authActionBtn = document.getElementById('auth-action-btn');
  const authDialog = document.getElementById('auth-dialog');
  const authForm = document.getElementById('auth-form');
  const authPasswordInput = document.getElementById('auth-password');
  const authStatusEl = document.getElementById('auth-status');
  const authLoginBtn = document.getElementById('auth-login-btn');
  const authCancelBtn = document.getElementById('auth-cancel-btn');
  let authDialogPromise = null;
  let browserAuthConfigured = false;
  let browserAuthenticated = false;
  let authVia = null;

  function notifyAuthLost() {
    try {
      window.localStorage.setItem('rollcall-auth-event', `${Date.now()}-${Math.random()}`);
    } catch {
      // Other tabs recheck when they become visible.
    }
  }

  function setAuthActionLabel(label) {
    const labelEl = authActionBtn?.querySelector('.sidebar-label');
    if (labelEl) labelEl.textContent = label;
    if (authActionBtn) authActionBtn.setAttribute('aria-label', label);
  }

  async function fetchAuthStatus() {
    if (!authActionBtn) return { configured: false, authenticated: false };
    // Send the stored token too, so the status reflects what fetchJson() actually
    // authenticates with rather than only the password session.
    const token = getStoredToken();
    const response = await fetch('/api/auth/status', {
      credentials: 'same-origin',
      headers: token ? { 'X-Indexer-Token': token } : {},
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const status = await response.json();
    // With browser password auth on, the session is the browser's only credential:
    // drop any token left from before it was configured, then re-check without it.
    if (status.configured === true && token) {
      clearStoredToken();
      return fetchAuthStatus();
    }
    browserAuthConfigured = status.configured === true;
    browserAuthenticated = status.authenticated === true;
    document.documentElement.classList.toggle(
      'auth-pending',
      Boolean((status.required ?? status.configured) && !status.authenticated),
    );
    authVia = status.via || null;
    authActionBtn.hidden = !browserAuthConfigured && authVia !== 'token';
    authActionBtn.title =
      authVia === 'token' ? 'Signed in with the API token stored in this browser' : '';
    setAuthActionLabel(
      authVia === 'token' ? 'Forget token' : browserAuthenticated ? 'Sign out' : 'Sign in',
    );
    return status;
  }

  function showAuthDialog() {
    if (!authDialog || !authForm) return Promise.resolve(null);
    if (authDialogPromise) return authDialogPromise;
    authDialogPromise = fetchAuthStatus()
      .then((status) => {
        if (status.authenticated) return true;
        if (!status.configured) return null;
        authDialog.hidden = false;
        authStatusEl.textContent = '';
        authPasswordInput.value = '';
        authPasswordInput.focus();
        return new Promise((resolve) => {
          const finish = (result) => {
            authDialog.hidden = true;
            authForm.onsubmit = null;
            authCancelBtn.onclick = null;
            resolve(result);
          };
          authCancelBtn.onclick = () => finish(false);
          authForm.onsubmit = async (event) => {
            event.preventDefault();
            authLoginBtn.disabled = true;
            authStatusEl.textContent = 'Signing in…';
            try {
              const response = await fetch('/api/auth/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ password: authPasswordInput.value }),
                credentials: 'same-origin',
              });
              const body = await response.json().catch(() => ({}));
              if (!response.ok) throw new Error(body.error || 'Sign-in failed');
              browserAuthenticated = true;
              document.documentElement.classList.remove('auth-pending');
              setAuthActionLabel('Sign out');
              finish(true);
            } catch (error) {
              authStatusEl.textContent = error.message || 'Sign-in failed';
            } finally {
              authLoginBtn.disabled = false;
            }
          };
        });
      })
      .catch(() => null)
      .finally(() => {
        authDialogPromise = null;
      });
    return authDialogPromise;
  }

  window.showAuthDialog = showAuthDialog;

  authActionBtn?.addEventListener('click', async () => {
    try {
      const status = await fetchAuthStatus();
      if (!status.authenticated) {
        await showAuthDialog();
        return;
      }
      if (status.via === 'token') {
        clearStoredToken();
        notifyAuthLost();
        window.location.reload();
        return;
      }
      const csrf = getCookieValue('rollcall_csrf');
      const response = await fetch('/api/auth/logout', {
        method: 'POST',
        headers: csrf ? { 'X-Rollcall-CSRF': csrf } : {},
        credentials: 'same-origin',
      });
      if (!response.ok) throw new Error('Sign-out failed');
      notifyAuthLost();
      browserAuthenticated = false;
      setAuthActionLabel('Sign in');
      window.location.reload();
    } catch (error) {
      if (authStatusEl) authStatusEl.textContent = error.message || 'Authentication failed';
    }
  });

  async function refreshCounts() {
    try {
      const counts = await fetchJson('/api/sidebar-counts');
      if (document.documentElement.classList.contains('auth-pending')) {
        await fetchAuthStatus();
        if (document.documentElement.classList.contains('auth-pending')) return;
      }
      let total = 0;
      for (const [name, label] of [
        ['unknown', 'unknown people'],
        ['review', 'quality-review items'],
        ['inbox', 'unreviewed Library items'],
      ]) {
        if (!Number.isFinite(counts[name])) continue;
        total += counts[name];
        // The visible #review-count badge is the combined total set below.
        if (name === 'review') continue;
        const badge = document.getElementById(`${name}-count`);
        if (!badge) continue;
        badge.textContent = String(counts[name]);
        badge.hidden = counts[name] === 0;
        badge.setAttribute('aria-label', `${counts[name]} ${label}`);
      }
      const reviewBadge = document.getElementById('review-count');
      if (reviewBadge) {
        reviewBadge.textContent = String(total);
        reviewBadge.hidden = total === 0;
        reviewBadge.setAttribute('aria-label', `${total} items to review`);
      }
    } catch {
      /* Keep the last successful count during a transient failure. */
    }
  }

  window.addEventListener('inbox-reviewed', refreshCounts);

  let statusRequest = null;
  function refreshStatus() {
    if (!statusRequest)
      statusRequest = readStatus().finally(() => {
        statusRequest = null;
      });
    return statusRequest;
  }

  async function readStatus() {
    const details = document.getElementById('system-status-details');
    const text = document.getElementById('system-status-text');
    const bar = document.getElementById('status-bar');
    if (!details || !bar) return null;
    try {
      // Background polling must not open a sign-in dialog on a signed-out page.
      const headers = getStoredToken() ? { 'X-Indexer-Token': getStoredToken() } : {};
      const response = await fetch('/api/media/index-status', {
        headers,
        credentials: 'same-origin',
      });
      if (response.status === 401) {
        const health = await fetch('/health').then((response) => response.json());
        details.dataset.state = health.ok ? 'healthy' : 'error';
        if (text) text.textContent = details.dataset.state;
        bar.classList.toggle('error', !health.ok);
        bar.textContent = health.ok
          ? 'Service healthy · Sign in for indexing details'
          : 'Service unavailable';
        updateSidebarJobsIndicator(null);
        return null;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const status = await response.json();
      details.dataset.state = status.error ? 'warning' : 'healthy';
      if (text) text.textContent = details.dataset.state;
      bar.classList.remove('error');
      bar.textContent = [
        `sidecar: ${status.sidecar}`,
        `model: ${status.model}`,
        status.running ? `indexing: ${status.done}/${status.total} (${status.phase})` : 'idle',
        ...(status.error ? [`last error: ${status.error}`] : []),
      ].join(' · ');
      updateSidebarJobsIndicator(status);
      return status;
    } catch (error) {
      details.dataset.state = 'error';
      if (text) text.textContent = 'error';
      bar.classList.add('error');
      bar.textContent = `Status unavailable: ${error.message}`;
      updateSidebarJobsIndicator(null);
      return null;
    }
  }

  document.querySelectorAll('.sidebar-nav [data-tab]').forEach((item) => {
    item.addEventListener('click', () => {
      closeMobileSidebarDrawer();
      if (item.dataset.tab === 'photos') {
        window.location.href = '/library';
        return;
      }
      if (typeof window.switchTab === 'function') window.switchTab(item.dataset.tab);
      else
        window.location.href =
          item.dataset.tab === 'people' ? '/' : `/?tab=${encodeURIComponent(item.dataset.tab)}`;
    });
  });
  if (!document.getElementById('add-media-dialog')) {
    document.getElementById('add-media-btn')?.addEventListener('click', () => {
      window.location.href = '/?tab=photos&addMedia=1';
    });
  }
  window.rollcallSidebar = { fetchAuthStatus, refreshStatus, refreshCounts };
  wireSidebarToggle();
  resyncStoredToken();
  fetchAuthStatus().catch(() => {});
  refreshCounts();
  refreshStatus();
  refreshStorageStats();
  let timer = null;
  function startPolling() {
    if (timer !== null) return;
    timer = setInterval(() => {
      if (document.hidden) return;
      refreshCounts();
      refreshStatus();
    }, 15000);
  }
  startPolling();
  window.addEventListener('pagehide', () => {
    clearInterval(timer);
    timer = null;
  });
  window.addEventListener('pageshow', (event) => {
    startPolling();
    if (!event.persisted) return;
    resyncStoredToken();
    fetchAuthStatus().catch(() => {});
    refreshCounts();
    refreshStatus();
    refreshStorageStats();
  });
})();
