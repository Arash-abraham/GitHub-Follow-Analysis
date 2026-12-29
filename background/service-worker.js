'use strict';

const DEFAULT_SETTINGS = {
  githubToken: '',
  showProfileButton: true,
  batchSize: 10,
  batchDelayMs: 200,
  tabDelayMs: 180,
  unfollowDelayMs: 300,
};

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

let lastRateLimit = null;

function extractUsernameFromUrl(urlString) {
  if (!urlString || typeof urlString !== 'string') return null;
  const match = urlString.match(/^https?:\/\/github\.com\/([^/?#]+)/i);
  if (!match || !match[1]) return null;
  let candidate;
  try {
    candidate = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  if (RESERVED_PATHS.has(candidate.toLowerCase())) return null;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(candidate)) return null;
  return candidate;
}

async function getSettings() {
  const stored = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  return {
    githubToken: typeof stored.githubToken === 'string' ? stored.githubToken.trim() : DEFAULT_SETTINGS.githubToken,
    showProfileButton:
      typeof stored.showProfileButton === 'boolean'
        ? stored.showProfileButton
        : DEFAULT_SETTINGS.showProfileButton,
    batchSize: clampInt(stored.batchSize, 1, 50, DEFAULT_SETTINGS.batchSize),
    batchDelayMs: clampInt(stored.batchDelayMs, 0, 5000, DEFAULT_SETTINGS.batchDelayMs),
    tabDelayMs: clampInt(stored.tabDelayMs, 0, 3000, DEFAULT_SETTINGS.tabDelayMs),
    unfollowDelayMs: clampInt(stored.unfollowDelayMs, 50, 5000, DEFAULT_SETTINGS.unfollowDelayMs),
  };
}

function clampInt(value, min, max, fallback) {
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function setupContextMenu() {
  chrome.contextMenus.removeAll(() => {
    void chrome.runtime.lastError;
    chrome.contextMenus.create(
      {
        id: 'ghfa-analyze-follows',
        title: 'Analyze GitHub Follows',
        contexts: ['page', 'link'],
        documentUrlPatterns: ['https://github.com/*'],
      },
      () => {
        void chrome.runtime.lastError;
      }
    );
  });
}

chrome.runtime.onInstalled.addListener(async () => {
  const current = await chrome.storage.local.get(Object.keys(DEFAULT_SETTINGS));
  const patch = {};
  for (const [key, defaultValue] of Object.entries(DEFAULT_SETTINGS)) {
    if (current[key] === undefined) {
      patch[key] = defaultValue;
    }
  }
  if (Object.keys(patch).length > 0) {
    await chrome.storage.local.set(patch);
  }
  setupContextMenu();
});

chrome.runtime.onStartup.addListener(() => {
  setupContextMenu();
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== 'ghfa-analyze-follows') return;
  const targetUsername =
    extractUsernameFromUrl(info.linkUrl) ||
    extractUsernameFromUrl(info.pageUrl) ||
    (tab && extractUsernameFromUrl(tab.url));

  if (tab && tab.id && tab.url && /^https:\/\/github\.com\//i.test(tab.url)) {
    await ensureContentScriptAndLaunch(tab.id, targetUsername || '');
  } else {
    await openDashboardTab(targetUsername || '');
  }
});

async function openDashboardTab(username) {
  const base = chrome.runtime.getURL('dashboard/dashboard.html');
  const url = username ? `${base}?user=${encodeURIComponent(username)}` : base;
  await chrome.tabs.create({ url, active: true });
}

async function ensureContentScriptAndLaunch(tabId, username) {
  try {
    await chrome.tabs.sendMessage(tabId, {
      type: 'GHFA_LAUNCH_MODAL',
      username: username || '',
    });
    return { launched: 'modal' };
  } catch {
    // Content script was not yet injected (e.g. tab existed before extension install).
    try {
      await chrome.scripting.insertCSS({
        target: { tabId },
        files: ['content/content.css'],
      });
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['shared/analyzer-ui.js', 'content/content.js'],
      });
      await chrome.tabs.sendMessage(tabId, {
        type: 'GHFA_LAUNCH_MODAL',
        username: username || '',
      });
      return { launched: 'modal' };
    } catch {
      await openDashboardTab(username || '');
      return { launched: 'dashboard' };
    }
  }
}

function parseRateLimitHeaders(headers) {
  const limitRaw = headers.get('X-RateLimit-Limit');
  const remainingRaw = headers.get('X-RateLimit-Remaining');
  const resetRaw = headers.get('X-RateLimit-Reset');
  if (limitRaw === null && remainingRaw === null) return null;
  const info = {
    limit: limitRaw !== null ? Number(limitRaw) : null,
    remaining: remainingRaw !== null ? Number(remainingRaw) : null,
    reset: resetRaw !== null ? Number(resetRaw) : null,
    updatedAt: Date.now(),
  };
  lastRateLimit = info;
  return info;
}

async function performGitHubRequest({ endpoint, method = 'GET', tokenOverride }) {
  let url;
  if (typeof endpoint !== 'string' || !endpoint) {
    throw new Error('Invalid GitHub API endpoint.');
  }
  if (endpoint.startsWith('https://api.github.com/')) {
    url = endpoint;
  } else if (endpoint.startsWith('/')) {
    url = `https://api.github.com${endpoint}`;
  } else {
    throw new Error('Only https://api.github.com endpoints are permitted.');
  }

  const settings = await getSettings();
  const token =
    typeof tokenOverride === 'string' ? tokenOverride.trim() : settings.githubToken;

  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (method.toUpperCase() === 'PUT') {
    headers['Content-Length'] = '0';
  }

  const response = await fetch(url, {
    method: method.toUpperCase(),
    headers,
  });

  const rateLimit = parseRateLimitHeaders(response.headers);
  const link = response.headers.get('Link') || '';
  const scopesHeader = response.headers.get('X-OAuth-Scopes');

  let data = null;
  if (response.status !== 204) {
    const contentType = response.headers.get('Content-Type') || '';
    if (contentType.includes('application/json')) {
      try {
        data = await response.json();
      } catch {
        data = null;
      }
    }
  }

  return {
    ok: response.ok,
    status: response.status,
    data,
    hasToken: Boolean(token),
    headers: {
      link,
      scopes: scopesHeader,
      rateLimit: rateLimit || lastRateLimit,
    },
  };
}

async function validateToken(tokenParam) {
  const settings = await getSettings();
  const token =
    typeof tokenParam === 'string' ? tokenParam.trim() : settings.githubToken;

  const rateResponse = await performGitHubRequest({
    endpoint: '/rate_limit',
    method: 'GET',
    tokenOverride: token,
  });

  const coreRate =
    (rateResponse.data &&
      rateResponse.data.resources &&
      rateResponse.data.resources.core) ||
    rateResponse.headers.rateLimit ||
    null;

  if (coreRate && typeof coreRate.limit === 'number') {
    lastRateLimit = {
      limit: coreRate.limit,
      remaining: coreRate.remaining,
      reset: coreRate.reset,
      updatedAt: Date.now(),
    };
  }

  if (!token) {
    return {
      hasToken: false,
      valid: false,
      user: null,
      tokenType: null,
      scopes: [],
      hasFollowScope: false,
      rateLimit: lastRateLimit,
    };
  }

  const userResponse = await performGitHubRequest({
    endpoint: '/user',
    method: 'GET',
    tokenOverride: token,
  });

  if (!userResponse.ok || !userResponse.data) {
    const message =
      (userResponse.data && userResponse.data.message) ||
      `HTTP ${userResponse.status}`;
    return {
      hasToken: true,
      valid: false,
      user: null,
      tokenType: null,
      scopes: [],
      hasFollowScope: false,
      rateLimit: lastRateLimit,
      error: message,
    };
  }

  const rawScopes = userResponse.headers.scopes;
  const isClassic = rawScopes !== null;
  const scopes = isClassic
    ? rawScopes
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  const hasFollowScope = isClassic
    ? scopes.includes('user') || scopes.includes('user:follow')
    : true; // Fine-grained tokens manage Followers permissions without X-OAuth-Scopes header

  return {
    hasToken: true,
    valid: true,
    user: {
      login: userResponse.data.login,
      name: userResponse.data.name || '',
      avatarUrl: userResponse.data.avatar_url || '',
      htmlUrl: userResponse.data.html_url || `https://github.com/${userResponse.data.login}`,
      followers: userResponse.data.followers ?? 0,
      following: userResponse.data.following ?? 0,
    },
    tokenType: isClassic ? 'classic' : 'fine-grained',
    scopes,
    hasFollowScope,
    rateLimit: lastRateLimit,
  };
}

async function openSelectedTabs(urls, delayMs) {
  if (!Array.isArray(urls) || urls.length === 0) {
    return { opened: 0, skipped: 0 };
  }
  const safeDelay = clampInt(delayMs, 0, 3000, DEFAULT_SETTINGS.tabDelayMs);
  let opened = 0;
  let skipped = 0;
  for (let i = 0; i < urls.length; i++) {
    const url = urls[i];
    if (typeof url === 'string' && /^https:\/\/github\.com\//i.test(url)) {
      await chrome.tabs.create({ url, active: false });
      opened++;
    } else {
      skipped++;
    }
    if (i < urls.length - 1 && safeDelay > 0) {
      await new Promise((resolve) => setTimeout(resolve, safeDelay));
    }
  }
  return { opened, skipped };
}

async function broadcastSettingsUpdated(settings) {
  try {
    const tabs = await chrome.tabs.query({ url: 'https://github.com/*' });
    for (const tab of tabs) {
      if (!tab.id) continue;
      chrome.tabs.sendMessage(tab.id, { type: 'GHFA_SETTINGS_UPDATED', settings }).catch(() => {});
    }
  } catch {
    // Ignore if no matching tabs
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return false;

  (async () => {
    switch (message.type) {
      case 'GHFA_GET_SETTINGS': {
        const settings = await getSettings();
        return { ok: true, settings, rateLimit: lastRateLimit };
      }

      case 'GHFA_SAVE_SETTINGS': {
        const incoming = message.settings || {};
        const current = await getSettings();
        const next = {
          githubToken:
            typeof incoming.githubToken === 'string'
              ? incoming.githubToken.trim()
              : current.githubToken,
          showProfileButton:
            typeof incoming.showProfileButton === 'boolean'
              ? incoming.showProfileButton
              : current.showProfileButton,
          batchSize:
            incoming.batchSize !== undefined
              ? clampInt(incoming.batchSize, 1, 50, current.batchSize)
              : current.batchSize,
          batchDelayMs:
            incoming.batchDelayMs !== undefined
              ? clampInt(incoming.batchDelayMs, 0, 5000, current.batchDelayMs)
              : current.batchDelayMs,
          tabDelayMs:
            incoming.tabDelayMs !== undefined
              ? clampInt(incoming.tabDelayMs, 0, 3000, current.tabDelayMs)
              : current.tabDelayMs,
          unfollowDelayMs:
            incoming.unfollowDelayMs !== undefined
              ? clampInt(incoming.unfollowDelayMs, 50, 5000, current.unfollowDelayMs)
              : current.unfollowDelayMs,
        };
        await chrome.storage.local.set(next);
        await broadcastSettingsUpdated(next);
        return { ok: true, settings: next };
      }

      case 'GHFA_API_REQUEST': {
        const result = await performGitHubRequest({
          endpoint: message.endpoint,
          method: message.method || 'GET',
          tokenOverride: message.tokenOverride,
        });
        return { ok: true, response: result };
      }

      case 'GHFA_VALIDATE_TOKEN': {
        const validation = await validateToken(message.token);
        return { ok: true, validation };
      }

      case 'GHFA_OPEN_TABS': {
        const settings = await getSettings();
        const result = await openSelectedTabs(
          message.urls,
          message.delayMs ?? settings.tabDelayMs
        );
        return { ok: true, result };
      }

      case 'GHFA_LAUNCH_ON_TAB': {
        if (message.tabId) {
          const res = await ensureContentScriptAndLaunch(
            message.tabId,
            message.username || ''
          );
          return { ok: true, ...res };
        }
        await openDashboardTab(message.username || '');
        return { ok: true, launched: 'dashboard' };
      }

      case 'GHFA_OPEN_DASHBOARD': {
        await openDashboardTab(message.username || '');
        return { ok: true };
      }

      case 'GHFA_OPEN_OPTIONS': {
        await chrome.runtime.openOptionsPage();
        return { ok: true };
      }

      default:
        return { ok: false, error: `Unknown message type: ${message.type}` };
    }
  })()
    .then(sendResponse)
    .catch((error) => {
      sendResponse({
        ok: false,
        error: error && error.message ? error.message : String(error),
      });
    });

  return true;
});
