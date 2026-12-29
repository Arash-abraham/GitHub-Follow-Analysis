(function () {
  'use strict';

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

  const tokenStatusBox = document.getElementById('token-status-box');
  const tokenInput = document.getElementById('token-input');
  const toggleTokenBtn = document.getElementById('toggle-token-btn');
  const saveTokenBtn = document.getElementById('save-token-btn');
  const clearTokenBtn = document.getElementById('clear-token-btn');

  const showProfileBtn = document.getElementById('show-profile-btn');
  const batchSizeInput = document.getElementById('batch-size');
  const batchDelayInput = document.getElementById('batch-delay');
  const unfollowDelayInput = document.getElementById('unfollow-delay');
  const tabDelayInput = document.getElementById('tab-delay');
  const savePrefsBtn = document.getElementById('save-prefs-btn');
  const resetPrefsBtn = document.getElementById('reset-prefs-btn');
  const prefsSavedMsg = document.getElementById('prefs-saved-msg');

  function formatRateSuffix(rateLimit) {
    if (!rateLimit || typeof rateLimit.remaining !== 'number') return '';
    const resetPart = rateLimit.reset
      ? `, resets at ${new Date(rateLimit.reset * 1000).toLocaleTimeString()}`
      : '';
    return ` — Rate Limit: ${rateLimit.remaining.toLocaleString()} / ${(rateLimit.limit || 0).toLocaleString()} remaining${resetPart}`;
  }

  function renderValidationStatus(v) {
    const rateSuffix = formatRateSuffix(v.rateLimit);
    tokenStatusBox.className = 'status-banner';
    if (!v.hasToken) {
      tokenStatusBox.classList.add('warn');
      tokenStatusBox.textContent =
        `No Personal Access Token configured (read-only mode, 60 requests/hr)${rateSuffix}.`;
      return;
    }
    if (!v.valid) {
      tokenStatusBox.classList.add('err');
      tokenStatusBox.textContent =
        `Invalid token: ${v.error || 'Authentication failed'}${rateSuffix}.`;
      return;
    }
    if (!v.hasFollowScope) {
      tokenStatusBox.classList.add('warn');
      tokenStatusBox.textContent =
        `Authenticated as @${v.user.login}, but missing the "user:follow" scope. Follow/Unfollow actions require "user:follow"${rateSuffix}.`;
      return;
    }
    tokenStatusBox.classList.add('ok');
    const typeLabel = v.tokenType === 'fine-grained' ? 'Fine-grained token' : 'Classic token';
    tokenStatusBox.textContent =
      `Authenticated as @${v.user.login} (${typeLabel})${rateSuffix}.`;
  }

  toggleTokenBtn.addEventListener('click', () => {
    const hidden = tokenInput.type === 'password';
    tokenInput.type = hidden ? 'text' : 'password';
    toggleTokenBtn.textContent = hidden ? 'Hide' : 'Show';
  });

  saveTokenBtn.addEventListener('click', async () => {
    const candidate = tokenInput.value.trim();
    saveTokenBtn.disabled = true;
    saveTokenBtn.textContent = 'Verifying...';
    try {
      const checkResp = await sendBg({
        type: 'GHFA_VALIDATE_TOKEN',
        token: candidate,
      });
      const v = checkResp.validation;
      if (candidate && !v.valid) {
        renderValidationStatus(v);
        return;
      }
      await sendBg({
        type: 'GHFA_SAVE_SETTINGS',
        settings: { githubToken: candidate },
      });
      renderValidationStatus(v);
    } catch (error) {
      tokenStatusBox.className = 'status-banner err';
      tokenStatusBox.textContent = error.message || 'Failed to verify token.';
    } finally {
      saveTokenBtn.disabled = false;
      saveTokenBtn.textContent = 'Save & Verify Token';
    }
  });

  clearTokenBtn.addEventListener('click', async () => {
    tokenInput.value = '';
    await sendBg({
      type: 'GHFA_SAVE_SETTINGS',
      settings: { githubToken: '' },
    });
    const checkResp = await sendBg({ type: 'GHFA_VALIDATE_TOKEN', token: '' });
    renderValidationStatus(checkResp.validation);
  });

  function showSavedNotice(text) {
    prefsSavedMsg.textContent = text || 'Preferences saved!';
    prefsSavedMsg.hidden = false;
    setTimeout(() => {
      prefsSavedMsg.hidden = true;
    }, 3000);
  }

  savePrefsBtn.addEventListener('click', async () => {
    const res = await sendBg({
      type: 'GHFA_SAVE_SETTINGS',
      settings: {
        showProfileButton: showProfileBtn.checked,
        batchSize: Number(batchSizeInput.value),
        batchDelayMs: Number(batchDelayInput.value),
        unfollowDelayMs: Number(unfollowDelayInput.value),
        tabDelayMs: Number(tabDelayInput.value),
      },
    });
    applySettingsToInputs(res.settings);
    showSavedNotice('Preferences saved!');
  });

  resetPrefsBtn.addEventListener('click', async () => {
    const res = await sendBg({
      type: 'GHFA_SAVE_SETTINGS',
      settings: {
        showProfileButton: true,
        batchSize: 10,
        batchDelayMs: 200,
        unfollowDelayMs: 300,
        tabDelayMs: 180,
      },
    });
    applySettingsToInputs(res.settings);
    showSavedNotice('Defaults restored!');
  });

  function applySettingsToInputs(s) {
    showProfileBtn.checked = s.showProfileButton !== false;
    batchSizeInput.value = String(s.batchSize ?? 10);
    batchDelayInput.value = String(s.batchDelayMs ?? 200);
    unfollowDelayInput.value = String(s.unfollowDelayMs ?? 300);
    tabDelayInput.value = String(s.tabDelayMs ?? 180);
  }

  (async function init() {
    try {
      const settingsResp = await sendBg({ type: 'GHFA_GET_SETTINGS' });
      tokenInput.value = settingsResp.settings.githubToken || '';
      applySettingsToInputs(settingsResp.settings);

      const valResp = await sendBg({ type: 'GHFA_VALIDATE_TOKEN' });
      renderValidationStatus(valResp.validation);
    } catch (error) {
      tokenStatusBox.className = 'status-banner err';
      tokenStatusBox.textContent = error.message || 'Could not load extension settings.';
    }
  })();
})();
