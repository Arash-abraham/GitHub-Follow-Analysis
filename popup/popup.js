(function () {
  'use strict';

  const RESERVED_PATHS = new Set([
    'orgs', 'settings', 'explore', 'features', 'topics', 'marketplace',
    'login', 'join', 'about', 'pricing', 'sponsors', 'trending',
    'collections', 'events', 'notifications', 'pulls', 'issues',
    'search', 'new', 'organizations', 'users', 'apps', 'codespaces',
    'copilot', 'discussions', 'stars', 'watching', 'enterprise',
    'enterprises', 'team', 'teams', 'security', 'readme',
    'customer-stories', 'site', 'contact', 'logout', 'sessions',
    'password_reset', 'signup', 'account', 'dashboard', 'feed',
    'home', 'gists', 'import',
  ]);

  function isValidUsername(candidate) {
    if (!candidate || typeof candidate !== 'string') return false;
    const clean = candidate.trim().replace(/^@/, '');
    if (!clean || RESERVED_PATHS.has(clean.toLowerCase())) return false;
    return /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(clean);
  }

  function extractUsernameFromUrl(url) {
    if (!url || typeof url !== 'string') return null;
    const match = url.match(/^https?:\/\/github\.com\/([^/?#]+)/i);
    if (!match || !match[1]) return null;
    try {
      const candidate = decodeURIComponent(match[1]);
      return isValidUsername(candidate) ? candidate : null;
    } catch {
      return null;
    }
  }

  function sendBg(payload) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(payload, (response) => {
        const err = chrome.runtime.lastError;
        if (err) {
          reject(new Error(err.message));
          return;
        }
        if (!response || !response.ok) {
          reject(new Error((response && response.error) || 'Extension error'));
          return;
        }
        resolve(response);
      });
    });
  }

  const usernameInput = document.getElementById('username-input');
  const quickChips = document.getElementById('quick-chips');
  const analyzePrimaryBtn = document.getElementById('analyze-primary-btn');
  const openDashboardBtn = document.getElementById('open-dashboard-btn');
  const launchError = document.getElementById('launch-error');

  const openOptionsBtn = document.getElementById('open-options-btn');
  const toggleTokenEditorBtn = document.getElementById('toggle-token-editor-btn');
  const authDot = document.getElementById('auth-dot');
  const authText = document.getElementById('auth-text');
  const rateLabel = document.getElementById('rate-label');
  const rateReset = document.getElementById('rate-reset');
  const rateBar = document.getElementById('rate-bar');

  const tokenEditor = document.getElementById('token-editor');
  const tokenInput = document.getElementById('token-input');
  const showTokenBtn = document.getElementById('show-token-btn');
  const saveTokenBtn = document.getElementById('save-token-btn');
  const clearTokenBtn = document.getElementById('clear-token-btn');
  const tokenFeedback = document.getElementById('token-feedback');
  const profileBtnToggle = document.getElementById('profile-btn-toggle');

  let activeGitHubTab = null;
  let detectedTabUsername = null;
  let authenticatedLogin = null;

  function renderChips() {
    quickChips.textContent = '';
    const items = [];
    if (detectedTabUsername) {
      items.push({ label: `Tab: @${detectedTabUsername}`, value: detectedTabUsername });
    }
    if (
      authenticatedLogin &&
      (!detectedTabUsername ||
        authenticatedLogin.toLowerCase() !== detectedTabUsername.toLowerCase())
    ) {
      items.push({ label: `Me: @${authenticatedLogin}`, value: authenticatedLogin });
    }

    if (items.length === 0) {
      quickChips.hidden = true;
      return;
    }

    quickChips.hidden = false;
    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chip';
      btn.textContent = item.label;
      btn.addEventListener('click', () => {
        usernameInput.value = item.value;
        launchError.hidden = true;
      });
      quickChips.appendChild(btn);
    }
  }

  function renderRateLimit(rateLimit) {
    if (!rateLimit || typeof rateLimit.remaining !== 'number') {
      rateLabel.textContent = 'Rate Limit: --';
      rateReset.textContent = '';
      rateBar.style.width = '0%';
      return;
    }
    const limit = rateLimit.limit || 60;
    const remaining = rateLimit.remaining;
    const pct = Math.max(0, Math.min(100, (remaining / limit) * 100));
    rateLabel.textContent = `${remaining.toLocaleString()} / ${limit.toLocaleString()} remaining`;
    rateReset.textContent = rateLimit.reset
      ? `Resets ${new Date(rateLimit.reset * 1000).toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
        })}`
      : '';
    rateBar.style.width = `${pct}%`;
    rateBar.classList.remove('warn', 'err');
    if (remaining === 0) rateBar.classList.add('err');
    else if (pct < 15) rateBar.classList.add('warn');
  }

  function applyValidationUI(v) {
    renderRateLimit(v.rateLimit);
    authDot.classList.remove('ok', 'warn', 'err');
    if (!v.hasToken) {
      authenticatedLogin = null;
      authDot.classList.add('warn');
      authText.textContent = 'No token set (60 req/hr, read-only)';
      toggleTokenEditorBtn.textContent = 'Set Token';
    } else if (!v.valid) {
      authenticatedLogin = null;
      authDot.classList.add('err');
      authText.textContent = `Invalid token (${v.error || 'Unauthorized'})`;
      toggleTokenEditorBtn.textContent = 'Fix Token';
    } else {
      authenticatedLogin = v.user.login;
      if (!v.hasFollowScope) {
        authDot.classList.add('warn');
        authText.textContent = `@${v.user.login} (missing user:follow scope)`;
      } else {
        authDot.classList.add('ok');
        authText.textContent = `Authenticated as @${v.user.login}`;
      }
      toggleTokenEditorBtn.textContent = 'Edit Token';
      if (!usernameInput.value.trim()) {
        usernameInput.value = v.user.login;
      }
    }
    renderChips();
  }

  function showTokenFeedback(message, type) {
    tokenFeedback.hidden = false;
    tokenFeedback.className = `inline-msg ${type || ''}`;
    tokenFeedback.textContent = message;
  }

  function getTargetUsername() {
    const raw = usernameInput.value.trim().replace(/^@/, '');
    if (!raw) {
      launchError.hidden = false;
      launchError.textContent = 'Please enter a GitHub username first.';
      usernameInput.focus();
      return null;
    }
    if (!isValidUsername(raw)) {
      launchError.hidden = false;
      launchError.textContent = `"${raw}" is not a valid GitHub username.`;
      usernameInput.focus();
      return null;
    }
    launchError.hidden = true;
    return raw;
  }

  analyzePrimaryBtn.addEventListener('click', async () => {
    const target = getTargetUsername();
    if (!target) return;
    analyzePrimaryBtn.disabled = true;
    try {
      if (activeGitHubTab && activeGitHubTab.id) {
        await sendBg({
          type: 'GHFA_LAUNCH_ON_TAB',
          tabId: activeGitHubTab.id,
          username: target,
        });
      } else {
        await sendBg({
          type: 'GHFA_OPEN_DASHBOARD',
          username: target,
        });
      }
      window.close();
    } catch (error) {
      launchError.hidden = false;
      launchError.textContent = error.message || 'Could not launch analyzer.';
      analyzePrimaryBtn.disabled = false;
    }
  });

  openDashboardBtn.addEventListener('click', async () => {
    const raw = usernameInput.value.trim().replace(/^@/, '');
    const valid = isValidUsername(raw) ? raw : '';
    await sendBg({ type: 'GHFA_OPEN_DASHBOARD', username: valid });
    window.close();
  });

  usernameInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      analyzePrimaryBtn.click();
    }
  });

  openOptionsBtn.addEventListener('click', async () => {
    await sendBg({ type: 'GHFA_OPEN_OPTIONS' });
    window.close();
  });

  toggleTokenEditorBtn.addEventListener('click', () => {
    tokenEditor.hidden = !tokenEditor.hidden;
    if (!tokenEditor.hidden) {
      tokenInput.focus();
    }
  });

  showTokenBtn.addEventListener('click', () => {
    const isHidden = tokenInput.type === 'password';
    tokenInput.type = isHidden ? 'text' : 'password';
    showTokenBtn.textContent = isHidden ? 'Hide' : 'Show';
  });

  saveTokenBtn.addEventListener('click', async () => {
    const candidate = tokenInput.value.trim();
    saveTokenBtn.disabled = true;
    saveTokenBtn.textContent = 'Verifying...';
    tokenFeedback.hidden = true;
    try {
      const checkResp = await sendBg({
        type: 'GHFA_VALIDATE_TOKEN',
        token: candidate,
      });
      const v = checkResp.validation;
      if (candidate && !v.valid) {
        showTokenFeedback(`Token rejected: ${v.error || 'Invalid token'}`, 'error');
        applyValidationUI(v);
        return;
      }
      await sendBg({
        type: 'GHFA_SAVE_SETTINGS',
        settings: { githubToken: candidate },
      });
      applyValidationUI(v);
      if (!candidate) {
        showTokenFeedback('Token cleared.', 'warn');
      } else if (!v.hasFollowScope) {
        showTokenFeedback(
          'Saved, but "user:follow" scope is missing. Follow/Unfollow will require that scope.',
          'warn'
        );
      } else {
        showTokenFeedback(`Token saved! Signed in as @${v.user.login}.`, 'ok');
        tokenEditor.hidden = true;
      }
    } catch (error) {
      showTokenFeedback(error.message || 'Verification failed.', 'error');
    } finally {
      saveTokenBtn.disabled = false;
      saveTokenBtn.textContent = 'Save & Verify';
    }
  });

  clearTokenBtn.addEventListener('click', async () => {
    tokenInput.value = '';
    await sendBg({
      type: 'GHFA_SAVE_SETTINGS',
      settings: { githubToken: '' },
    });
    const checkResp = await sendBg({ type: 'GHFA_VALIDATE_TOKEN', token: '' });
    applyValidationUI(checkResp.validation);
    showTokenFeedback('Personal Access Token removed.', 'warn');
  });

  profileBtnToggle.addEventListener('change', async () => {
    await sendBg({
      type: 'GHFA_SAVE_SETTINGS',
      settings: { showProfileButton: profileBtnToggle.checked },
    });
  });

  // Initialize Popup
  (async function init() {
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const currentTab = tabs && tabs[0];
      if (currentTab && currentTab.url && /^https:\/\/github\.com\//i.test(currentTab.url)) {
        activeGitHubTab = currentTab;
        detectedTabUsername = extractUsernameFromUrl(currentTab.url);
        analyzePrimaryBtn.textContent = 'Analyze on GitHub Page';
        if (detectedTabUsername) {
          usernameInput.value = detectedTabUsername;
        }
      } else {
        analyzePrimaryBtn.textContent = 'Open Follow Analyzer';
      }

      const settingsResp = await sendBg({ type: 'GHFA_GET_SETTINGS' });
      const { settings, rateLimit } = settingsResp;
      tokenInput.value = settings.githubToken || '';
      profileBtnToggle.checked = settings.showProfileButton !== false;
      if (rateLimit) renderRateLimit(rateLimit);
      if (!settings.githubToken) {
        tokenEditor.hidden = false;
      }

      renderChips();

      const valResp = await sendBg({ type: 'GHFA_VALIDATE_TOKEN' });
      applyValidationUI(valResp.validation);
    } catch (error) {
      authDot.classList.add('err');
      authText.textContent = error.message || 'Initialization failed';
    }
  })();
})();
