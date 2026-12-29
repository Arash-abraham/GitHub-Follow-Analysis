(function () {
  'use strict';

  if (window.GHFollowAnalyzer) return;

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

  const DEFAULT_AVATAR_DATA_URI =
    'data:image/svg+xml;utf8,' +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" fill="#21262d"/><circle cx="24" cy="18" r="8" fill="#484f58"/><path d="M10 42c0-7.7 6.3-14 14-14s14 6.3 14 14" fill="#484f58"/></svg>'
    );

  function isValidUsername(candidate) {
    if (!candidate || typeof candidate !== 'string') return false;
    const trimmed = candidate.trim();
    if (!trimmed || RESERVED_PATHS.has(trimmed.toLowerCase())) return false;
    return /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(trimmed);
  }

  function extractUsername(urlString) {
    const target = typeof urlString === 'string' ? urlString : window.location.href;
    const match = target.match(/^https?:\/\/github\.com\/([^/?#]+)/i);
    if (!match || !match[1]) return null;
    let candidate;
    try {
      candidate = decodeURIComponent(match[1]);
    } catch {
      return null;
    }
    return isValidUsername(candidate) ? candidate : null;
  }

  function sendBgMessage(payload) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage(payload, (response) => {
          const err = chrome.runtime.lastError;
          if (err) {
            reject(new Error(err.message || 'Extension background communication failed.'));
            return;
          }
          if (!response || !response.ok) {
            reject(new Error((response && response.error) || 'Extension request failed.'));
            return;
          }
          resolve(response);
        });
      } catch (error) {
        reject(error);
      }
    });
  }

  function showToast(message, type = '') {
    const element = document.createElement('div');
    element.className = 'owf-toast' + (type ? ' ' + type : '');
    element.textContent = message;
    document.body.appendChild(element);
    setTimeout(() => element.remove(), 4200);
  }

  function createSliderSvg() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.5');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('aria-hidden', 'true');

    const lines = [
      ['2', '4', '14', '4'],
      ['2', '8', '14', '8'],
      ['2', '12', '14', '12'],
    ];
    for (const [x1, y1, x2, y2] of lines) {
      const line = document.createElementNS(ns, 'line');
      line.setAttribute('x1', x1);
      line.setAttribute('y1', y1);
      line.setAttribute('x2', x2);
      line.setAttribute('y2', y2);
      svg.appendChild(line);
    }

    const circles = [
      ['5', '4'],
      ['11', '8'],
      ['7', '12'],
    ];
    for (const [cx, cy] of circles) {
      const circle = document.createElementNS(ns, 'circle');
      circle.setAttribute('cx', cx);
      circle.setAttribute('cy', cy);
      circle.setAttribute('r', '1.75');
      circle.setAttribute('fill', 'currentColor');
      circle.setAttribute('stroke', 'none');
      svg.appendChild(circle);
    }
    return svg;
  }

  function downloadBlob(filename, content, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function escapeCsvCell(value) {
    const str = value === null || value === undefined ? '' : String(value);
    if (/[",\r\n]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  }

  // ============================================================
  // CORE ANALYZER INSTANCE
  // ============================================================

  let activeAbortController = null;
  let activeCleanup = null;

  function closeExistingOverlay() {
    if (activeAbortController) {
      activeAbortController.abort();
      activeAbortController = null;
    }
    if (activeCleanup) {
      activeCleanup();
      activeCleanup = null;
    }
    const prev = document.getElementById('owf-overlay');
    if (prev) prev.remove();
  }

  async function createAnalyzerInstance({ standaloneContainer = null, initialUsername = '' }) {
    if (!standaloneContainer) {
      closeExistingOverlay();
    } else {
      if (activeAbortController) activeAbortController.abort();
      standaloneContainer.textContent = '';
    }

    let abortController = new AbortController();
    activeAbortController = abortController;

    const settingsResp = await sendBgMessage({ type: 'GHFA_GET_SETTINGS' });
    let settings = settingsResp.settings;
    let latestRateLimit = settingsResp.rateLimit || null;
    let authenticatedUser = null;

    // Build Root DOM
    let overlay = null;
    const modal = document.createElement('div');
    modal.id = 'owf-modal';
    if (standaloneContainer) {
      modal.classList.add('owf-standalone');
      standaloneContainer.appendChild(modal);
    } else {
      overlay = document.createElement('div');
      overlay.id = 'owf-overlay';
      overlay.appendChild(modal);
      document.body.appendChild(overlay);
    }

    function cleanupModal() {
      if (abortController) abortController.abort();
      document.removeEventListener('keydown', onEscapeKey);
      if (overlay) overlay.remove();
      if (activeCleanup === cleanupModal) activeCleanup = null;
    }

    function onEscapeKey(event) {
      if (event.key === 'Escape' && !standaloneContainer) {
        cleanupModal();
      }
    }

    if (!standaloneContainer) {
      activeCleanup = cleanupModal;
      document.addEventListener('keydown', onEscapeKey);
      overlay.addEventListener('click', (event) => {
        if (event.target === overlay) cleanupModal();
      });
    }

    // Header
    const header = document.createElement('div');
    header.id = 'owf-header';

    const headerLeft = document.createElement('div');
    headerLeft.className = 'owf-header-left';

    const title = document.createElement('h2');
    title.textContent = 'Follow analysis';
    headerLeft.appendChild(title);

    const userPill = document.createElement('a');
    userPill.className = 'owf-user-pill';
    userPill.target = '_blank';
    userPill.rel = 'noopener';
    userPill.style.display = 'none';
    headerLeft.appendChild(userPill);

    const switchUserBtn = document.createElement('button');
    switchUserBtn.type = 'button';
    switchUserBtn.className = 'owf-icon-btn';
    switchUserBtn.textContent = 'Switch User';
    switchUserBtn.title = 'Analyze another GitHub username';
    headerLeft.appendChild(switchUserBtn);

    header.appendChild(headerLeft);

    const headerRight = document.createElement('div');
    headerRight.className = 'owf-header-right';

    const ratePill = document.createElement('span');
    ratePill.className = 'owf-rate-pill';
    ratePill.textContent = 'API: --';
    ratePill.title = 'GitHub REST API remaining requests';
    headerRight.appendChild(ratePill);

    const tokenBtn = document.createElement('button');
    tokenBtn.type = 'button';
    tokenBtn.className = 'owf-icon-btn';
    headerRight.appendChild(tokenBtn);

    const refreshBtn = document.createElement('button');
    refreshBtn.type = 'button';
    refreshBtn.className = 'owf-icon-btn';
    refreshBtn.textContent = '\u21BB Refresh';
    refreshBtn.title = 'Re-run follow analysis';
    headerRight.appendChild(refreshBtn);

    if (!standaloneContainer) {
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.id = 'owf-close';
      closeBtn.textContent = '\u2715';
      closeBtn.title = 'Close (Esc)';
      closeBtn.addEventListener('click', cleanupModal);
      headerRight.appendChild(closeBtn);
    }

    header.appendChild(headerRight);
    modal.appendChild(header);

    // Subheader Bar 1: Switch Target Username
    const userBar = document.createElement('div');
    userBar.className = 'owf-subheader-bar';
    const userInput = document.createElement('input');
    userInput.type = 'text';
    userInput.placeholder = 'Enter GitHub username (e.g. torvalds)';
    const userGoBtn = document.createElement('button');
    userGoBtn.type = 'button';
    userGoBtn.className = 'owf-btn primary';
    userGoBtn.textContent = 'Analyze';
    userBar.appendChild(userInput);
    userBar.appendChild(userGoBtn);
    modal.appendChild(userBar);

    // Subheader Bar 2: Inline Personal Access Token Config
    const tokenBar = document.createElement('div');
    tokenBar.className = 'owf-subheader-bar';
    const tokenInput = document.createElement('input');
    tokenInput.type = 'password';
    tokenInput.placeholder = 'ghp_... or github_pat_... (Personal Access Token with user:follow)';
    tokenInput.value = settings.githubToken || '';

    const toggleMaskBtn = document.createElement('button');
    toggleMaskBtn.type = 'button';
    toggleMaskBtn.className = 'owf-btn';
    toggleMaskBtn.textContent = 'Show';
    toggleMaskBtn.addEventListener('click', () => {
      const hidden = tokenInput.type === 'password';
      tokenInput.type = hidden ? 'text' : 'password';
      toggleMaskBtn.textContent = hidden ? 'Hide' : 'Show';
    });

    const saveTokenBtn = document.createElement('button');
    saveTokenBtn.type = 'button';
    saveTokenBtn.className = 'owf-btn primary';
    saveTokenBtn.textContent = 'Save Token';

    const clearTokenBtn = document.createElement('button');
    clearTokenBtn.type = 'button';
    clearTokenBtn.className = 'owf-btn';
    clearTokenBtn.textContent = 'Clear';

    const tokenHint = document.createElement('div');
    tokenHint.className = 'owf-subheader-hint';
    tokenHint.appendChild(
      document.createTextNode(
        'Stored locally in your browser only. Required for Follow/Unfollow actions and 5,000 req/hr rate limit. '
      )
    );
    const createTokenLink = document.createElement('a');
    createTokenLink.href =
      'https://github.com/settings/tokens/new?description=GitHub%20Follow%20Analysis&scopes=user:follow';
    createTokenLink.target = '_blank';
    createTokenLink.rel = 'noopener';
    createTokenLink.textContent = 'Create a GitHub Token (user:follow) \u2197';
    tokenHint.appendChild(createTokenLink);

    tokenBar.appendChild(tokenInput);
    tokenBar.appendChild(toggleMaskBtn);
    tokenBar.appendChild(saveTokenBtn);
    tokenBar.appendChild(clearTokenBtn);
    tokenBar.appendChild(tokenHint);
    modal.appendChild(tokenBar);

    // Notice Banner (when analyzing someone else's account)
    const noticeBanner = document.createElement('div');
    noticeBanner.className = 'owf-notice-banner';
    noticeBanner.style.display = 'none';
    modal.appendChild(noticeBanner);

    // Dynamic Body Container
    const bodyContainer = document.createElement('div');
    bodyContainer.style.display = 'flex';
    bodyContainer.style.flexDirection = 'column';
    bodyContainer.style.flex = '1';
    bodyContainer.style.minHeight = '0';
    modal.appendChild(bodyContainer);

    function updateRatePill(rate) {
      if (!rate || typeof rate.remaining !== 'number') return;
      latestRateLimit = rate;
      ratePill.textContent = `API: ${rate.remaining.toLocaleString()} / ${(rate.limit || 0).toLocaleString()}`;
      ratePill.classList.remove('ok', 'warn', 'danger');
      if (rate.remaining === 0) {
        ratePill.classList.add('danger');
      } else if (rate.limit && rate.remaining / rate.limit < 0.15) {
        ratePill.classList.add('warn');
      } else {
        ratePill.classList.add('ok');
      }
      if (rate.reset) {
        const resetStr = new Date(rate.reset * 1000).toLocaleTimeString();
        ratePill.title = `Remaining GitHub API calls. Resets at ${resetStr}.`;
      }
    }

    function updateTokenBtnState() {
      const has = Boolean(settings.githubToken);
      tokenBtn.classList.toggle('has-token', has);
      if (has && authenticatedUser) {
        tokenBtn.textContent = `Token: @${authenticatedUser.login}`;
        tokenBtn.title = `Authenticated as @${authenticatedUser.login}. Click to update token.`;
      } else if (has) {
        tokenBtn.textContent = 'Token \u2713';
        tokenBtn.title = 'Personal Access Token configured. Click to edit.';
      } else {
        tokenBtn.textContent = 'Set Token';
        tokenBtn.title = 'Add a GitHub Personal Access Token for 5,000 req/hr & Follow/Unfollow';
      }
    }

    updateRatePill(latestRateLimit);
    updateTokenBtnState();

    switchUserBtn.addEventListener('click', () => {
      tokenBar.classList.remove('open');
      userBar.classList.toggle('open');
      if (userBar.classList.contains('open')) {
        userInput.focus();
        userInput.select();
      }
    });

    tokenBtn.addEventListener('click', () => {
      userBar.classList.remove('open');
      tokenBar.classList.toggle('open');
      if (tokenBar.classList.contains('open')) {
        tokenInput.focus();
      }
    });

    async function refreshTokenValidation() {
      try {
        const res = await sendBgMessage({ type: 'GHFA_VALIDATE_TOKEN' });
        if (res.validation) {
          if (res.validation.rateLimit) updateRatePill(res.validation.rateLimit);
          authenticatedUser = res.validation.valid ? res.validation.user : null;
          updateTokenBtnState();
          updateAccountNotice();
          if (res.validation.hasToken && !res.validation.valid) {
            showToast(`Saved token is invalid: ${res.validation.error || 'Unauthorized'}`, 'warn');
          } else if (res.validation.valid && !res.validation.hasFollowScope) {
            showToast(
              'Note: Your token is missing the "user:follow" scope needed for Follow/Unfollow.',
              'warn'
            );
          }
        }
      } catch {
        // Non-fatal
      }
    }

    saveTokenBtn.addEventListener('click', async () => {
      const candidate = tokenInput.value.trim();
      saveTokenBtn.disabled = true;
      saveTokenBtn.textContent = 'Verifying...';
      try {
        if (candidate) {
          const check = await sendBgMessage({
            type: 'GHFA_VALIDATE_TOKEN',
            token: candidate,
          });
          if (!check.validation.valid) {
            showToast(
              `Invalid GitHub token (${check.validation.error || 'Authentication failed'}).`,
              'error'
            );
            saveTokenBtn.disabled = false;
            saveTokenBtn.textContent = 'Save Token';
            return;
          }
          authenticatedUser = check.validation.user;
          if (check.validation.rateLimit) updateRatePill(check.validation.rateLimit);
          if (!check.validation.hasFollowScope) {
            showToast(
              'Token saved, but "user:follow" scope was not detected. Follow/Unfollow may fail.',
              'warn'
            );
          } else {
            showToast(`Authenticated as @${authenticatedUser.login}`);
          }
        } else {
          authenticatedUser = null;
          showToast('Token cleared.');
        }

        const saved = await sendBgMessage({
          type: 'GHFA_SAVE_SETTINGS',
          settings: { githubToken: candidate },
        });
        settings = saved.settings;
        updateTokenBtnState();
        updateAccountNotice();
        tokenBar.classList.remove('open');
      } catch (error) {
        showToast(error.message || 'Failed to save token.', 'error');
      } finally {
        saveTokenBtn.disabled = false;
        saveTokenBtn.textContent = 'Save Token';
      }
    });

    clearTokenBtn.addEventListener('click', async () => {
      tokenInput.value = '';
      authenticatedUser = null;
      const saved = await sendBgMessage({
        type: 'GHFA_SAVE_SETTINGS',
        settings: { githubToken: '' },
      });
      settings = saved.settings;
      updateTokenBtnState();
      updateAccountNotice();
      await refreshTokenValidation();
      showToast('Personal Access Token removed.');
    });

    // API Helpers bound to this modal instance
    async function apiCall(endpoint, method = 'GET') {
      const result = await sendBgMessage({
        type: 'GHFA_API_REQUEST',
        endpoint,
        method,
      });
      const resp = result.response;
      if (resp.headers && resp.headers.rateLimit) {
        updateRatePill(resp.headers.rateLimit);
      }
      return resp;
    }

    function assertNotRateLimited(resp) {
      if (resp.status !== 403 && resp.status !== 429) return;
      const rl = resp.headers && resp.headers.rateLimit;
      if (!rl || rl.remaining !== 0) return;
      const resetTime = rl.reset
        ? new Date(Number(rl.reset) * 1000).toLocaleTimeString('en-US')
        : 'unknown';
      if (!settings.githubToken) {
        tokenBar.classList.add('open');
      }
      throw new Error(
        `GitHub API rate limit exceeded (resets at ${resetTime}). Click "Set Token" above to raise the limit to 5,000/hr.`
      );
    }

    async function getAllPages(username, endpoint, onProgress, signal) {
      const results = [];
      let page = 1;
      while (true) {
        if (signal && signal.aborted) throw new DOMException('Aborted', 'AbortError');
        const path = `/users/${encodeURIComponent(username)}/${endpoint}?page=${page}&per_page=100`;
        const resp = await apiCall(path, 'GET');
        if (!resp.ok) {
          assertNotRateLimited(resp);
          if (resp.status === 404) {
            throw new Error(`GitHub user "@${username}" was not found.`);
          }
          throw new Error(`Failed to fetch ${endpoint} (page ${page}): HTTP ${resp.status}`);
        }
        const data = resp.data;
        if (!Array.isArray(data) || data.length === 0) break;
        for (const item of data) {
          if (item && item.login) results.push(item.login);
        }
        if (onProgress) onProgress(page, results.length);
        const linkHeader = (resp.headers && resp.headers.link) || '';
        if (!linkHeader || !/rel="next"/.test(linkHeader)) break;
        page++;
      }
      return results;
    }

    async function fetchProfile(username) {
      const resp = await apiCall(`/users/${encodeURIComponent(username)}`, 'GET');
      if (!resp.ok) {
        if (resp.status === 404) return { login: username, error: 'Profile not found' };
        assertNotRateLimited(resp);
        return { login: username, error: `HTTP ${resp.status}` };
      }
      const data = resp.data || {};
      return {
        login: data.login || username,
        type: data.type || 'User',
        name: data.name || '',
        avatar: data.avatar_url || '',
        bio: data.bio || '',
        company: data.company || '',
        location: data.location || '',
        publicRepos: data.public_repos ?? 0,
        followers: data.followers ?? 0,
        following: data.following ?? 0,
        htmlUrl: data.html_url || `https://github.com/${username}`,
      };
    }

    async function unfollowUser(username) {
      if (!settings.githubToken) {
        tokenBar.classList.add('open');
        tokenInput.focus();
        throw new Error('Set a Personal Access Token (with user:follow scope) above first.');
      }
      const resp = await apiCall(`/user/following/${encodeURIComponent(username)}`, 'DELETE');
      if (resp.status === 204) return true;
      if (resp.status === 404) {
        throw new Error('Account not found, or token lacks the user:follow scope.');
      }
      if (resp.status === 401 || resp.status === 403) {
        assertNotRateLimited(resp);
        throw new Error('Authentication failed. Ensure your token is valid and has user:follow.');
      }
      throw new Error(`Unfollow failed: HTTP ${resp.status}`);
    }

    async function followUser(username) {
      if (!settings.githubToken) {
        tokenBar.classList.add('open');
        tokenInput.focus();
        throw new Error('Set a Personal Access Token (with user:follow scope) above first.');
      }
      const resp = await apiCall(`/user/following/${encodeURIComponent(username)}`, 'PUT');
      if (resp.status === 204) return true;
      if (resp.status === 401 || resp.status === 403) {
        assertNotRateLimited(resp);
        throw new Error('Authentication failed. Ensure your token is valid and has user:follow.');
      }
      throw new Error(`Follow failed: HTTP ${resp.status}`);
    }

    function showConfirmDialog({ heading, bodyText, confirmLabel, isDanger }) {
      return new Promise((resolve) => {
        const backdrop = document.createElement('div');
        backdrop.className = 'owf-confirm-backdrop';

        const box = document.createElement('div');
        box.className = 'owf-confirm-box';

        const h3 = document.createElement('h3');
        h3.textContent = heading;
        box.appendChild(h3);

        const p = document.createElement('p');
        p.textContent = bodyText;
        box.appendChild(p);

        const actions = document.createElement('div');
        actions.className = 'owf-confirm-actions';

        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'owf-btn';
        cancelBtn.textContent = 'Cancel';

        const okBtn = document.createElement('button');
        okBtn.type = 'button';
        okBtn.className = isDanger ? 'owf-btn danger' : 'owf-btn primary';
        okBtn.style.fontSize = '13px';
        okBtn.style.padding = '7px 14px';
        okBtn.textContent = confirmLabel;

        cancelBtn.addEventListener('click', () => {
          backdrop.remove();
          resolve(false);
        });
        okBtn.addEventListener('click', () => {
          backdrop.remove();
          resolve(true);
        });
        backdrop.addEventListener('click', (e) => {
          if (e.target === backdrop) {
            backdrop.remove();
            resolve(false);
          }
        });

        actions.appendChild(cancelBtn);
        actions.appendChild(okBtn);
        box.appendChild(actions);
        backdrop.appendChild(box);
        modal.appendChild(backdrop);
        okBtn.focus();
      });
    }

    // Current analyzed target
    let currentUsername = '';

    function updateAccountNotice() {
      if (
        currentUsername &&
        authenticatedUser &&
        authenticatedUser.login &&
        currentUsername.toLowerCase() !== authenticatedUser.login.toLowerCase()
      ) {
        noticeBanner.style.display = 'flex';
        noticeBanner.textContent =
          `Viewing @${currentUsername}'s connections. Follow/Unfollow actions execute on your authenticated account (@${authenticatedUser.login}).`;
      } else {
        noticeBanner.style.display = 'none';
      }
    }

    function renderPromptForUsername(message = '') {
      bodyContainer.textContent = '';
      userBar.classList.add('open');

      const state = document.createElement('div');
      state.className = 'owf-init-state';

      const heading = document.createElement('div');
      heading.className = 'owf-init-title';
      heading.textContent = 'Enter a GitHub username to analyze';
      state.appendChild(heading);

      const sub = document.createElement('div');
      sub.className = 'owf-init-sub';
      sub.textContent =
        message ||
        'Type any GitHub username in the input bar above (or visit a GitHub profile page) to compare followers and following.';
      state.appendChild(sub);

      if (authenticatedUser && authenticatedUser.login) {
        const myBtn = document.createElement('button');
        myBtn.type = 'button';
        myBtn.className = 'owf-btn primary';
        myBtn.textContent = `Analyze My Account (@${authenticatedUser.login})`;
        myBtn.addEventListener('click', () => runAnalysis(authenticatedUser.login));
        state.appendChild(myBtn);
      }

      bodyContainer.appendChild(state);
      userInput.focus();
    }

    // Build a Panel (Not following back / Not followed back / Mutuals)
    function buildPanel({ mode, exportSlug, users, profilesMap, tabElement, isActive }) {
      const panel = document.createElement('div');
      panel.className = 'owf-panel' + (isActive ? ' active' : '');

      // Toolbar
      const toolbar = document.createElement('div');
      toolbar.className = 'owf-toolbar';

      const searchInput = document.createElement('input');
      searchInput.className = 'owf-search';
      searchInput.type = 'text';
      searchInput.placeholder = 'Search by username, name, bio, company, or location';
      toolbar.appendChild(searchInput);

      const filterButton = document.createElement('button');
      filterButton.className = 'owf-btn';
      filterButton.type = 'button';
      filterButton.setAttribute('aria-label', 'Filter & Sort');
      filterButton.title = 'Filter & Sort accounts';
      filterButton.appendChild(createSliderSvg());
      const filterBadge = document.createElement('span');
      filterBadge.className = 'owf-filter-badge';
      filterBadge.style.display = 'none';
      filterButton.appendChild(filterBadge);
      toolbar.appendChild(filterButton);

      const selectAllButton = document.createElement('button');
      selectAllButton.type = 'button';
      selectAllButton.className = 'owf-btn';
      selectAllButton.textContent = 'Select All';
      toolbar.appendChild(selectAllButton);

      const selectNoneButton = document.createElement('button');
      selectNoneButton.type = 'button';
      selectNoneButton.className = 'owf-btn';
      selectNoneButton.textContent = 'Clear';
      toolbar.appendChild(selectNoneButton);

      const exportCsvBtn = document.createElement('button');
      exportCsvBtn.type = 'button';
      exportCsvBtn.className = 'owf-btn';
      exportCsvBtn.textContent = 'CSV';
      exportCsvBtn.title = 'Export visible (or selected) accounts to CSV';
      toolbar.appendChild(exportCsvBtn);

      panel.appendChild(toolbar);

      // Filter & Sort Drawer
      const filterDrawer = document.createElement('div');
      filterDrawer.className = 'owf-filter-drawer';

      const row1 = document.createElement('div');
      row1.className = 'owf-filter-row';

      // Sort Select
      const sortField = document.createElement('div');
      sortField.className = 'owf-filter-field';
      const sortLabel = document.createElement('label');
      sortLabel.textContent = 'Sort By';
      const sortSelect = document.createElement('select');
      const sortOptions = [
        ['login-asc', 'Username (A \u2192 Z)'],
        ['login-desc', 'Username (Z \u2192 A)'],
        ['followers-desc', 'Followers (High \u2192 Low)'],
        ['followers-asc', 'Followers (Low \u2192 High)'],
        ['following-desc', 'Following (High \u2192 Low)'],
        ['following-asc', 'Following (Low \u2192 High)'],
        ['repos-desc', 'Public Repos (High \u2192 Low)'],
        ['repos-asc', 'Public Repos (Low \u2192 High)'],
      ];
      for (const [val, text] of sortOptions) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = text;
        sortSelect.appendChild(opt);
      }
      sortField.appendChild(sortLabel);
      sortField.appendChild(sortSelect);
      row1.appendChild(sortField);

      // Account Type Select
      const typeField = document.createElement('div');
      typeField.className = 'owf-filter-field';
      const typeLabel = document.createElement('label');
      typeLabel.textContent = 'Account Type';
      const typeSelect = document.createElement('select');
      for (const [val, text] of [
        ['all', 'All Accounts'],
        ['user', 'Users Only (Hide Orgs)'],
        ['org', 'Organizations Only'],
      ]) {
        const opt = document.createElement('option');
        opt.value = val;
        opt.textContent = text;
        typeSelect.appendChild(opt);
      }
      typeField.appendChild(typeLabel);
      typeField.appendChild(typeSelect);
      row1.appendChild(typeField);

      // Min Followers
      const minFollowersField = document.createElement('div');
      minFollowersField.className = 'owf-filter-field';
      const minFollowersLabel = document.createElement('label');
      minFollowersLabel.textContent = 'Min Followers';
      const minFollowersInput = document.createElement('input');
      minFollowersInput.type = 'number';
      minFollowersInput.min = '0';
      minFollowersInput.placeholder = '0';
      minFollowersField.appendChild(minFollowersLabel);
      minFollowersField.appendChild(minFollowersInput);
      row1.appendChild(minFollowersField);

      // Max Followers
      const maxFollowersField = document.createElement('div');
      maxFollowersField.className = 'owf-filter-field';
      const maxFollowersLabel = document.createElement('label');
      maxFollowersLabel.textContent = 'Max Followers';
      const maxFollowersInput = document.createElement('input');
      maxFollowersInput.type = 'number';
      maxFollowersInput.min = '0';
      maxFollowersInput.placeholder = 'Any';
      maxFollowersField.appendChild(maxFollowersLabel);
      maxFollowersField.appendChild(maxFollowersInput);
      row1.appendChild(maxFollowersField);

      // Min Repos
      const minReposField = document.createElement('div');
      minReposField.className = 'owf-filter-field';
      const minReposLabel = document.createElement('label');
      minReposLabel.textContent = 'Min Repos';
      const minReposInput = document.createElement('input');
      minReposInput.type = 'number';
      minReposInput.min = '0';
      minReposInput.placeholder = '0';
      minReposField.appendChild(minReposLabel);
      minReposField.appendChild(minReposInput);
      row1.appendChild(minReposField);

      filterDrawer.appendChild(row1);

      // Row 2: Checkboxes + Reset
      const row2 = document.createElement('div');
      row2.className = 'owf-filter-row';

      const checksWrap = document.createElement('div');
      checksWrap.className = 'owf-filter-checks';

      function makeCheck(text) {
        const lbl = document.createElement('label');
        lbl.className = 'owf-check-label';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        lbl.appendChild(cb);
        lbl.appendChild(document.createTextNode(text));
        checksWrap.appendChild(lbl);
        return cb;
      }

      const hasBioCheck = makeCheck('Has Bio');
      const hasLocationCheck = makeCheck('Has Location');
      const hasCompanyCheck = makeCheck('Has Company');

      row2.appendChild(checksWrap);

      const resetFiltersBtn = document.createElement('button');
      resetFiltersBtn.type = 'button';
      resetFiltersBtn.className = 'owf-btn';
      resetFiltersBtn.style.padding = '5px 10px';
      resetFiltersBtn.style.fontSize = '12px';
      resetFiltersBtn.textContent = 'Reset Filters';
      row2.appendChild(resetFiltersBtn);

      filterDrawer.appendChild(row2);
      panel.appendChild(filterDrawer);

      filterButton.addEventListener('click', () => {
        filterDrawer.classList.toggle('open');
      });

      // Progress bar
      const progressContainer = document.createElement('div');
      progressContainer.className = 'owf-progress';
      const progressBar = document.createElement('div');
      progressBar.className = 'owf-progress-bar';
      progressContainer.appendChild(progressBar);
      panel.appendChild(progressContainer);

      // List
      const list = document.createElement('div');
      list.className = 'owf-list';
      panel.appendChild(list);

      // Footer
      const footer = document.createElement('div');
      footer.className = 'owf-footer';
      const countLabel = document.createElement('div');
      countLabel.className = 'owf-count';
      footer.appendChild(countLabel);

      const footerActions = document.createElement('div');
      footerActions.className = 'owf-footer-actions';

      const stopBulkBtn = document.createElement('button');
      stopBulkBtn.type = 'button';
      stopBulkBtn.className = 'owf-btn';
      stopBulkBtn.textContent = 'Stop';
      stopBulkBtn.style.display = 'none';
      footerActions.appendChild(stopBulkBtn);

      const actionButton = document.createElement('button');
      actionButton.type = 'button';
      actionButton.className = mode === 'unfollow' ? 'owf-btn danger-outline' : 'owf-btn success-outline';
      actionButton.disabled = true;
      footerActions.appendChild(actionButton);

      const openButton = document.createElement('button');
      openButton.type = 'button';
      openButton.className = 'owf-btn primary';
      openButton.textContent = 'Open Selected';
      openButton.disabled = true;
      footerActions.appendChild(openButton);

      footer.appendChild(footerActions);
      panel.appendChild(footer);

      // Panel State
      const selectedSet = new Set();
      const removedSet = new Set();
      let isBulkRunning = false;
      let stopBulkRequested = false;

      function getActiveUsers() {
        return users.filter((u) => !removedSet.has(u));
      }

      function getFilterCriteria() {
        const minF = minFollowersInput.value !== '' ? Number(minFollowersInput.value) : null;
        const maxF = maxFollowersInput.value !== '' ? Number(maxFollowersInput.value) : null;
        const minR = minReposInput.value !== '' ? Number(minReposInput.value) : null;
        return {
          query: searchInput.value.trim().toLowerCase(),
          sortBy: sortSelect.value,
          accountType: typeSelect.value,
          minFollowers: minF !== null && !Number.isNaN(minF) ? minF : null,
          maxFollowers: maxF !== null && !Number.isNaN(maxF) ? maxF : null,
          minRepos: minR !== null && !Number.isNaN(minR) ? minR : null,
          hasBio: hasBioCheck.checked,
          hasLocation: hasLocationCheck.checked,
          hasCompany: hasCompanyCheck.checked,
        };
      }

      function countActiveFilters(c) {
        let n = 0;
        if (c.sortBy !== 'login-asc') n++;
        if (c.accountType !== 'all') n++;
        if (c.minFollowers !== null) n++;
        if (c.maxFollowers !== null) n++;
        if (c.minRepos !== null) n++;
        if (c.hasBio) n++;
        if (c.hasLocation) n++;
        if (c.hasCompany) n++;
        return n;
      }

      function getFilteredAndSortedUsers() {
        const c = getFilterCriteria();
        const activeCount = countActiveFilters(c);
        filterButton.classList.toggle('active-filter', activeCount > 0 || filterDrawer.classList.contains('open'));
        if (activeCount > 0) {
          filterBadge.style.display = 'inline-block';
          filterBadge.textContent = String(activeCount);
        } else {
          filterBadge.style.display = 'none';
        }

        const matched = [];
        for (const username of getActiveUsers()) {
          const p = profilesMap.get(username) || { login: username, loading: true };
          if (c.query) {
            const haystack = `${username} ${p.name || ''} ${p.bio || ''} ${p.company || ''} ${p.location || ''}`.toLowerCase();
            if (!haystack.includes(c.query)) continue;
          }
          if (!p.loading && !p.error) {
            if (c.accountType === 'user' && p.type === 'Organization') continue;
            if (c.accountType === 'org' && p.type !== 'Organization') continue;
            if (c.minFollowers !== null && (p.followers ?? 0) < c.minFollowers) continue;
            if (c.maxFollowers !== null && (p.followers ?? 0) > c.maxFollowers) continue;
            if (c.minRepos !== null && (p.publicRepos ?? 0) < c.minRepos) continue;
            if (c.hasBio && !p.bio) continue;
            if (c.hasLocation && !p.location) continue;
            if (c.hasCompany && !p.company) continue;
          } else if (
            c.accountType !== 'all' ||
            c.minFollowers !== null ||
            c.maxFollowers !== null ||
            c.minRepos !== null ||
            c.hasBio ||
            c.hasLocation ||
            c.hasCompany
          ) {
            // Hide unloaded profiles until fetched when strict profile filters are active
            continue;
          }
          matched.push(username);
        }

        matched.sort((a, b) => {
          const pa = profilesMap.get(a) || {};
          const pb = profilesMap.get(b) || {};
          switch (c.sortBy) {
            case 'login-desc':
              return b.localeCompare(a, 'en', { sensitivity: 'base' });
            case 'followers-desc':
              return (pb.followers ?? -1) - (pa.followers ?? -1) || a.localeCompare(b, 'en', { sensitivity: 'base' });
            case 'followers-asc':
              return (pa.followers ?? Number.MAX_SAFE_INTEGER) - (pb.followers ?? Number.MAX_SAFE_INTEGER) || a.localeCompare(b, 'en', { sensitivity: 'base' });
            case 'following-desc':
              return (pb.following ?? -1) - (pa.following ?? -1) || a.localeCompare(b, 'en', { sensitivity: 'base' });
            case 'following-asc':
              return (pa.following ?? Number.MAX_SAFE_INTEGER) - (pb.following ?? Number.MAX_SAFE_INTEGER) || a.localeCompare(b, 'en', { sensitivity: 'base' });
            case 'repos-desc':
              return (pb.publicRepos ?? -1) - (pa.publicRepos ?? -1) || a.localeCompare(b, 'en', { sensitivity: 'base' });
            case 'repos-asc':
              return (pa.publicRepos ?? Number.MAX_SAFE_INTEGER) - (pb.publicRepos ?? Number.MAX_SAFE_INTEGER) || a.localeCompare(b, 'en', { sensitivity: 'base' });
            case 'login-asc':
            default:
              return a.localeCompare(b, 'en', { sensitivity: 'base' });
          }
        });

        return matched;
      }

      function createMetaSpan(label, value) {
        const span = document.createElement('span');
        span.appendChild(document.createTextNode(`${label}: `));
        const strong = document.createElement('strong');
        strong.textContent = typeof value === 'number' ? value.toLocaleString() : String(value);
        span.appendChild(strong);
        return span;
      }

      function createMetaTextSpan(label, value) {
        const span = document.createElement('span');
        span.textContent = `${label}: ${value}`;
        return span;
      }

      let lastVisibleCount = users.length;

      function updateCountLabel() {
        let selectedCount = 0;
        for (const u of selectedSet) {
          if (!removedSet.has(u)) selectedCount++;
        }
        const activeTotal = getActiveUsers().length;
        if (!isBulkRunning) {
          if (lastVisibleCount !== activeTotal) {
            countLabel.textContent = `Selected: ${selectedCount} of ${activeTotal} (showing ${lastVisibleCount})`;
          } else {
            countLabel.textContent = `Selected: ${selectedCount} of ${activeTotal}`;
          }
        }

        const busy = isBulkRunning;
        openButton.disabled = selectedCount === 0 || busy;
        openButton.textContent = selectedCount > 0 ? `Open ${selectedCount} Tab(s)` : 'Open Selected';
        actionButton.disabled = selectedCount === 0 || busy;
        if (!busy) {
          if (mode === 'unfollow') {
            actionButton.textContent = selectedCount > 0 ? `Unfollow ${selectedCount}` : 'Unfollow Selected';
          } else {
            actionButton.textContent = selectedCount > 0 ? `Follow ${selectedCount}` : 'Follow Selected';
          }
        }
        if (tabElement) {
          const badge = tabElement.querySelector('.owf-tab-count');
          if (badge) badge.textContent = String(activeTotal);
        }
      }

      function renderList() {
        const prevScrollTop = list.scrollTop;
        list.textContent = '';

        const visibleUsers = getFilteredAndSortedUsers();
        lastVisibleCount = visibleUsers.length;

        for (const username of visibleUsers) {
          const profile = profilesMap.get(username) || { login: username, loading: true };

          const card = document.createElement('div');
          card.className = 'owf-card' + (selectedSet.has(username) ? ' selected' : '');
          card.dataset.username = username;

          const checkbox = document.createElement('input');
          checkbox.type = 'checkbox';
          checkbox.checked = selectedSet.has(username);
          checkbox.addEventListener('click', (event) => event.stopPropagation());
          checkbox.addEventListener('change', () => {
            if (checkbox.checked) selectedSet.add(username);
            else selectedSet.delete(username);
            card.classList.toggle('selected', checkbox.checked);
            updateCountLabel();
          });
          card.appendChild(checkbox);

          const avatar = document.createElement('img');
          avatar.className = 'owf-avatar';
          avatar.src = profile.avatar || DEFAULT_AVATAR_DATA_URI;
          avatar.alt = username;
          avatar.loading = 'lazy';
          avatar.addEventListener('error', () => {
            if (avatar.src !== DEFAULT_AVATAR_DATA_URI) {
              avatar.src = DEFAULT_AVATAR_DATA_URI;
            }
          });
          card.appendChild(avatar);

          const info = document.createElement('div');
          info.className = 'owf-info';

          const loginRow = document.createElement('div');
          loginRow.className = 'owf-login-row';

          const loginLink = document.createElement('a');
          loginLink.className = 'owf-login';
          loginLink.href = profile.htmlUrl || `https://github.com/${username}`;
          loginLink.target = '_blank';
          loginLink.rel = 'noopener';
          loginLink.textContent = username;
          loginLink.addEventListener('click', (event) => event.stopPropagation());
          loginRow.appendChild(loginLink);

          if (profile.type === 'Organization') {
            const orgBadge = document.createElement('span');
            orgBadge.className = 'owf-badge-org';
            orgBadge.textContent = 'Org';
            orgBadge.title = 'GitHub Organization account (organizations do not follow users back)';
            loginRow.appendChild(orgBadge);
          }

          info.appendChild(loginRow);

          if (profile.loading) {
            const loading = document.createElement('div');
            loading.className = 'owf-loading';
            loading.textContent = 'Loading profile...';
            info.appendChild(loading);
          } else if (profile.error) {
            const error = document.createElement('div');
            error.className = 'owf-loading';
            error.textContent = profile.error;
            info.appendChild(error);
          } else {
            if (profile.name) {
              const nameElement = document.createElement('div');
              nameElement.className = 'owf-name';
              nameElement.textContent = profile.name;
              info.appendChild(nameElement);
            }
            if (profile.bio) {
              const bioElement = document.createElement('div');
              bioElement.className = 'owf-bio';
              bioElement.textContent = profile.bio;
              info.appendChild(bioElement);
            }
            const meta = document.createElement('div');
            meta.className = 'owf-meta';
            meta.appendChild(createMetaSpan('Repos', profile.publicRepos ?? 0));
            meta.appendChild(createMetaSpan('Followers', profile.followers ?? 0));
            meta.appendChild(createMetaSpan('Following', profile.following ?? 0));
            if (profile.location) meta.appendChild(createMetaTextSpan('Location', profile.location));
            if (profile.company) meta.appendChild(createMetaTextSpan('Company', profile.company));
            info.appendChild(meta);
          }

          card.appendChild(info);

          const actions = document.createElement('div');
          actions.className = 'owf-actions';
          const singleButton = document.createElement('button');
          singleButton.type = 'button';
          singleButton.className = mode === 'unfollow' ? 'owf-btn danger' : 'owf-btn follow-action';
          singleButton.textContent = mode === 'unfollow' ? 'Unfollow' : 'Follow';
          singleButton.title = settings.githubToken
            ? mode === 'unfollow'
              ? 'Unfollow this account via GitHub API'
              : 'Follow this account via GitHub API'
            : 'Click to set a Personal Access Token (user:follow) and perform this action';
          singleButton.addEventListener('click', async (event) => {
            event.stopPropagation();
            singleButton.disabled = true;
            singleButton.textContent = '...';
            try {
              if (mode === 'unfollow') await unfollowUser(username);
              else await followUser(username);
              removedSet.add(username);
              selectedSet.delete(username);
              showToast(`${mode === 'unfollow' ? 'Unfollowed' : 'Followed'} @${username}`);
              renderList();
            } catch (error) {
              showToast(error.message || 'Action failed', 'error');
              singleButton.disabled = false;
              singleButton.textContent = mode === 'unfollow' ? 'Unfollow' : 'Follow';
            }
          });
          actions.appendChild(singleButton);
          card.appendChild(actions);

          card.addEventListener('click', (event) => {
            if (
              event.target.closest('a') ||
              event.target.closest('button') ||
              event.target === checkbox
            ) {
              return;
            }
            checkbox.checked = !checkbox.checked;
            if (checkbox.checked) selectedSet.add(username);
            else selectedSet.delete(username);
            card.classList.toggle('selected', checkbox.checked);
            updateCountLabel();
          });

          list.appendChild(card);
        }

        if (visibleUsers.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'owf-empty';
          const hasAnyActiveUsers = getActiveUsers().length > 0;
          empty.textContent = hasAnyActiveUsers
            ? 'No accounts match your current search or filter settings.'
            : exportSlug === 'mutuals'
            ? 'No mutual connections found.'
            : mode === 'unfollow'
            ? 'Everyone you follow follows you back!'
            : 'You follow back all of your followers!';
          list.appendChild(empty);
        }

        list.scrollTop = prevScrollTop;
        updateCountLabel();
      }

      // Filter / Search listeners
      const onFilterChanged = () => renderList();
      searchInput.addEventListener('input', onFilterChanged);
      sortSelect.addEventListener('change', onFilterChanged);
      typeSelect.addEventListener('change', onFilterChanged);
      minFollowersInput.addEventListener('input', onFilterChanged);
      maxFollowersInput.addEventListener('input', onFilterChanged);
      minReposInput.addEventListener('input', onFilterChanged);
      hasBioCheck.addEventListener('change', onFilterChanged);
      hasLocationCheck.addEventListener('change', onFilterChanged);
      hasCompanyCheck.addEventListener('change', onFilterChanged);

      resetFiltersBtn.addEventListener('click', () => {
        sortSelect.value = 'login-asc';
        typeSelect.value = 'all';
        minFollowersInput.value = '';
        maxFollowersInput.value = '';
        minReposInput.value = '';
        hasBioCheck.checked = false;
        hasLocationCheck.checked = false;
        hasCompanyCheck.checked = false;
        renderList();
      });

      selectAllButton.addEventListener('click', () => {
        for (const username of getFilteredAndSortedUsers()) {
          selectedSet.add(username);
        }
        renderList();
      });

      selectNoneButton.addEventListener('click', () => {
        selectedSet.clear();
        renderList();
      });

      exportCsvBtn.addEventListener('click', () => {
        const visible = getFilteredAndSortedUsers();
        const selectedVisible = visible.filter((u) => selectedSet.has(u));
        const targetList = selectedVisible.length > 0 ? selectedVisible : visible;
        if (targetList.length === 0) {
          showToast('No accounts to export.', 'warn');
          return;
        }
        const headers = [
          'username',
          'type',
          'name',
          'followers',
          'following',
          'public_repos',
          'location',
          'company',
          'bio',
          'url',
        ];
        const rows = [headers.join(',')];
        for (const u of targetList) {
          const p = profilesMap.get(u) || { login: u };
          rows.push(
            [
              p.login || u,
              p.type || '',
              p.name || '',
              p.followers ?? '',
              p.following ?? '',
              p.publicRepos ?? '',
              p.location || '',
              p.company || '',
              p.bio || '',
              p.htmlUrl || `https://github.com/${u}`,
            ]
              .map(escapeCsvCell)
              .join(',')
          );
        }
        const safeUser = currentUsername || 'github';
        downloadBlob(
          `github-${exportSlug}-${safeUser}.csv`,
          rows.join('\r\n'),
          'text/csv;charset=utf-8'
        );
        showToast(`Exported ${targetList.length} account(s) to CSV.`);
      });

      openButton.addEventListener('click', async () => {
        const selected = getFilteredAndSortedUsers().filter((u) => selectedSet.has(u));
        const fallbackAllSelected = getActiveUsers().filter((u) => selectedSet.has(u));
        const targets = selected.length > 0 ? selected : fallbackAllSelected;
        if (targets.length === 0) return;

        const urls = targets.map((u) => {
          const p = profilesMap.get(u);
          return p && p.htmlUrl ? p.htmlUrl : `https://github.com/${u}`;
        });

        openButton.disabled = true;
        openButton.textContent = 'Opening...';
        try {
          const res = await sendBgMessage({
            type: 'GHFA_OPEN_TABS',
            urls,
            delayMs: settings.tabDelayMs,
          });
          showToast(`Opened ${res.result.opened} profile tab(s).`);
        } catch {
          // Fallback if background tabs API unavailable
          let opened = 0;
          for (const url of urls) {
            if (window.open(url, '_blank')) opened++;
          }
          showToast(`Opened ${opened} tab(s).`);
        } finally {
          openButton.disabled = false;
          updateCountLabel();
        }
      });

      stopBulkBtn.addEventListener('click', () => {
        stopBulkRequested = true;
        stopBulkBtn.disabled = true;
        stopBulkBtn.textContent = 'Stopping...';
      });

      actionButton.addEventListener('click', async () => {
        if (isBulkRunning) return;
        if (!settings.githubToken) {
          tokenBar.classList.add('open');
          tokenInput.focus();
          showToast('Please save a GitHub Personal Access Token (user:follow) first.', 'warn');
          return;
        }

        const selected = getActiveUsers().filter((u) => selectedSet.has(u));
        if (selected.length === 0) return;

        const verb = mode === 'unfollow' ? 'Unfollow' : 'Follow';
        const confirmed = await showConfirmDialog({
          heading: `${verb} ${selected.length} GitHub account(s)?`,
          bodyText: `This will ${verb.toLowerCase()} ${selected.length} selected account(s) using your GitHub Personal Access Token.`,
          confirmLabel: `${verb} ${selected.length}`,
          isDanger: mode === 'unfollow',
        });
        if (!confirmed) return;

        isBulkRunning = true;
        stopBulkRequested = false;
        stopBulkBtn.style.display = 'inline-flex';
        stopBulkBtn.disabled = false;
        stopBulkBtn.textContent = 'Stop';
        actionButton.disabled = true;
        openButton.disabled = true;
        actionButton.textContent = `${verb}ing...`;

        let succeeded = 0;
        let failed = 0;

        for (let index = 0; index < selected.length; index++) {
          if (stopBulkRequested || abortController.signal.aborted) break;
          const username = selected[index];
          try {
            if (mode === 'unfollow') await unfollowUser(username);
            else await followUser(username);
            succeeded++;
            removedSet.add(username);
            selectedSet.delete(username);
          } catch (error) {
            failed++;
            console.warn(`[GitHub Follow Analysis] ${verb} failed for ${username}:`, error);
          }
          countLabel.textContent = `${verb}ing ${index + 1} of ${selected.length} (ok: ${succeeded}, failed: ${failed})`;
          renderList();
          if (index < selected.length - 1 && !stopBulkRequested) {
            await new Promise((resolve) => setTimeout(resolve, settings.unfollowDelayMs));
          }
        }

        const wasStopped = stopBulkRequested;
        isBulkRunning = false;
        stopBulkRequested = false;
        stopBulkBtn.style.display = 'none';
        renderList();

        if (wasStopped) {
          showToast(`Stopped. ${verb}ed ${succeeded} account(s).`, 'warn');
        } else if (failed === 0) {
          showToast(`${verb}ed ${succeeded} account(s).`);
        } else {
          showToast(`${verb}ed ${succeeded}, failed ${failed}. Check console for details.`, 'warn');
        }
      });

      renderList();

      return {
        panel,
        setProgress(loaded, total) {
          progressBar.style.width = (total > 0 ? (loaded / total) * 100 : 100) + '%';
        },
        refreshView() {
          renderList();
        },
      };
    }

    async function loadProfilesInBatches(usernames, profilesMap, onBatchDone, signal) {
      const total = usernames.length;
      if (total === 0) {
        onBatchDone(0, 0, 0);
        return;
      }
      let loaded = 0;
      let failed = 0;
      const batchSize = settings.batchSize || 10;
      const batchDelay = settings.batchDelayMs ?? 200;

      for (let index = 0; index < total; index += batchSize) {
        if (signal && signal.aborted) return;
        const batch = usernames.slice(index, index + batchSize);
        const results = await Promise.allSettled(batch.map((name) => fetchProfile(name)));
        if (signal && signal.aborted) return;

        results.forEach((result, offset) => {
          const name = batch[offset];
          if (result.status === 'fulfilled') {
            profilesMap.set(name, result.value);
            if (result.value && result.value.error) failed++;
            else loaded++;
          } else {
            profilesMap.set(name, { login: name, error: 'Failed to fetch profile' });
            failed++;
          }
        });

        onBatchDone(loaded, failed, total);

        if (index + batchSize < total) {
          await new Promise((resolve) => setTimeout(resolve, batchDelay));
        }
      }
    }

    async function runAnalysis(targetUsername) {
      const cleanUser = (targetUsername || '').trim().replace(/^@/, '');
      if (!isValidUsername(cleanUser)) {
        renderPromptForUsername(
          cleanUser
            ? `"${cleanUser}" is not a valid GitHub username.`
            : 'Navigate to a GitHub profile page or enter any GitHub username above.'
        );
        return;
      }

      if (abortController) abortController.abort();
      abortController = new AbortController();
      activeAbortController = abortController;
      const { signal } = abortController;

      currentUsername = cleanUser;
      userInput.value = cleanUser;
      userBar.classList.remove('open');

      userPill.style.display = 'inline-flex';
      userPill.href = `https://github.com/${encodeURIComponent(cleanUser)}`;
      userPill.textContent = `@${cleanUser}`;
      updateAccountNotice();

      // Render Loading State
      bodyContainer.textContent = '';
      const loader = document.createElement('div');
      loader.className = 'owf-init-state';
      const spinner = document.createElement('div');
      spinner.className = 'owf-spinner';
      const loadTitle = document.createElement('div');
      loadTitle.className = 'owf-init-title';
      loadTitle.textContent = `Analyzing @${cleanUser}...`;
      const loadSub = document.createElement('div');
      loadSub.className = 'owf-init-sub';
      loadSub.textContent = 'Fetching following list...';
      loader.appendChild(spinner);
      loader.appendChild(loadTitle);
      loader.appendChild(loadSub);
      bodyContainer.appendChild(loader);

      try {
        // Refresh latest settings before running
        const latestSettingsResp = await sendBgMessage({ type: 'GHFA_GET_SETTINGS' });
        settings = latestSettingsResp.settings;
        tokenInput.value = settings.githubToken || '';
        updateTokenBtnState();

        const following = await getAllPages(
          cleanUser,
          'following',
          (page, count) => {
            loadSub.textContent = `Fetching following... page ${page} (${count.toLocaleString()} accounts)`;
          },
          signal
        );

        loadSub.textContent = `Fetching followers... (found ${following.length.toLocaleString()} following)`;

        const followers = await getAllPages(
          cleanUser,
          'followers',
          (page, count) => {
            loadSub.textContent = `Fetching followers... page ${page} (${count.toLocaleString()} accounts)`;
          },
          signal
        );

        if (signal.aborted) return;

        const followingSet = new Set(following.map((n) => n.toLowerCase()));
        const followersSet = new Set(followers.map((n) => n.toLowerCase()));

        const notFollowingBack = following
          .filter((name) => !followersSet.has(name.toLowerCase()))
          .sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));

        const notFollowedBack = followers
          .filter((name) => !followingSet.has(name.toLowerCase()))
          .sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));

        const mutuals = following
          .filter((name) => followersSet.has(name.toLowerCase()))
          .sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));

        // Render Tabs + Panels
        bodyContainer.textContent = '';

        const tabsBar = document.createElement('div');
        tabsBar.id = 'owf-tabs';

        const tabsLeft = document.createElement('div');
        tabsLeft.className = 'owf-tabs-left';

        function makeTab(label, count, isActive) {
          const tab = document.createElement('button');
          tab.type = 'button';
          tab.className = 'owf-tab' + (isActive ? ' active' : '');
          const labelSpan = document.createElement('span');
          labelSpan.textContent = label;
          tab.appendChild(labelSpan);
          const countSpan = document.createElement('span');
          countSpan.className = 'owf-tab-count';
          countSpan.textContent = String(count);
          tab.appendChild(countSpan);
          return tab;
        }

        const tab1 = makeTab('Not following back', notFollowingBack.length, true);
        const tab2 = makeTab('Not followed back', notFollowedBack.length, false);
        const tab3 = makeTab('Mutuals', mutuals.length, false);

        tabsLeft.appendChild(tab1);
        tabsLeft.appendChild(tab2);
        tabsLeft.appendChild(tab3);
        tabsBar.appendChild(tabsLeft);

        const summaryRight = document.createElement('div');
        summaryRight.className = 'owf-tabs-summary';

        const sumFollowing = document.createElement('span');
        sumFollowing.appendChild(document.createTextNode('Following: '));
        const sfStrong = document.createElement('strong');
        sfStrong.textContent = following.length.toLocaleString();
        sumFollowing.appendChild(sfStrong);

        const sumFollowers = document.createElement('span');
        sumFollowers.appendChild(document.createTextNode('Followers: '));
        const sflStrong = document.createElement('strong');
        sflStrong.textContent = followers.length.toLocaleString();
        sumFollowers.appendChild(sflStrong);

        summaryRight.appendChild(sumFollowing);
        summaryRight.appendChild(sumFollowers);
        tabsBar.appendChild(summaryRight);

        bodyContainer.appendChild(tabsBar);

        const profilesMap = new Map();
        const primaryUsers = Array.from(new Set([...notFollowingBack, ...notFollowedBack]));
        for (const name of primaryUsers) {
          profilesMap.set(name, { login: name, loading: true });
        }
        for (const name of mutuals) {
          if (!profilesMap.has(name)) {
            profilesMap.set(name, { login: name, loading: true });
          }
        }

        const panel1 = buildPanel({
          mode: 'unfollow',
          exportSlug: 'not-following-back',
          users: notFollowingBack,
          profilesMap,
          tabElement: tab1,
          isActive: true,
        });
        const panel2 = buildPanel({
          mode: 'follow',
          exportSlug: 'not-followed-back',
          users: notFollowedBack,
          profilesMap,
          tabElement: tab2,
          isActive: false,
        });
        const panel3 = buildPanel({
          mode: 'unfollow',
          exportSlug: 'mutuals',
          users: mutuals,
          profilesMap,
          tabElement: tab3,
          isActive: false,
        });

        bodyContainer.appendChild(panel1.panel);
        bodyContainer.appendChild(panel2.panel);
        bodyContainer.appendChild(panel3.panel);

        let mutualsFetchStarted = false;

        function activateTab(index) {
          tab1.classList.toggle('active', index === 1);
          tab2.classList.toggle('active', index === 2);
          tab3.classList.toggle('active', index === 3);
          panel1.panel.classList.toggle('active', index === 1);
          panel2.panel.classList.toggle('active', index === 2);
          panel3.panel.classList.toggle('active', index === 3);

          // Lazy-load Mutuals profiles only when the Mutuals tab is opened
          if (index === 3 && !mutualsFetchStarted) {
            mutualsFetchStarted = true;
            const unloadedMutuals = mutuals.filter((u) => {
              const p = profilesMap.get(u);
              return !p || p.loading;
            });
            loadProfilesInBatches(
              unloadedMutuals,
              profilesMap,
              (loaded, failed, total) => {
                panel3.setProgress(loaded + failed, total);
                panel3.refreshView();
              },
              signal
            );
          }
        }

        tab1.addEventListener('click', () => activateTab(1));
        tab2.addEventListener('click', () => activateTab(2));
        tab3.addEventListener('click', () => activateTab(3));

        // Load full profiles for one-way lists
        await loadProfilesInBatches(
          primaryUsers,
          profilesMap,
          (loaded, failed, total) => {
            panel1.setProgress(loaded + failed, total);
            panel2.setProgress(loaded + failed, total);
            panel1.refreshView();
            panel2.refreshView();
          },
          signal
        );
      } catch (error) {
        if (error && error.name === 'AbortError') return;
        bodyContainer.textContent = '';
        const errState = document.createElement('div');
        errState.className = 'owf-init-state';

        const errTitle = document.createElement('div');
        errTitle.className = 'owf-init-title';
        errTitle.style.color = '#f85149';
        errTitle.textContent = 'Analysis could not be completed';
        errState.appendChild(errTitle);

        const errSub = document.createElement('div');
        errSub.className = 'owf-init-sub';
        errSub.textContent = error && error.message ? error.message : 'An unexpected error occurred.';
        errState.appendChild(errSub);

        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'owf-btn primary';
        retryBtn.textContent = 'Retry';
        retryBtn.addEventListener('click', () => runAnalysis(currentUsername));
        errState.appendChild(retryBtn);

        bodyContainer.appendChild(errState);
      }
    }

    userGoBtn.addEventListener('click', () => {
      runAnalysis(userInput.value);
    });
    userInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        runAnalysis(userInput.value);
      }
    });
    refreshBtn.addEventListener('click', () => {
      if (currentUsername) runAnalysis(currentUsername);
      else if (userInput.value.trim()) runAnalysis(userInput.value);
    });

    // Validate token in background to populate authenticatedUser & rate limit
    refreshTokenValidation().then(() => {
      const candidate =
        (initialUsername || '').trim() ||
        (!standaloneContainer ? extractUsername() : '') ||
        (authenticatedUser && authenticatedUser.login ? authenticatedUser.login : '');
      if (candidate) {
        runAnalysis(candidate);
      } else {
        renderPromptForUsername();
      }
    });
  }

  window.GHFollowAnalyzer = {
    extractUsername,
    isValidUsername,
    launchModal(username = '') {
      return createAnalyzerInstance({
        standaloneContainer: null,
        initialUsername: username,
      });
    },
    mountStandalone(containerElement, username = '') {
      return createAnalyzerInstance({
        standaloneContainer: containerElement,
        initialUsername: username,
      });
    },
  };
})();
