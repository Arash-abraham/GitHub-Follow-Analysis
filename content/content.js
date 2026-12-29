(function () {
  'use strict';

  if (window.__ghfaContentScriptLoaded) return;
  window.__ghfaContentScriptLoaded = true;

  const BUTTON_WRAP_ID = 'ghfa-profile-sidebar-btn';
  let showProfileButton = true;

  function isUserProfilePathname() {
    const path = window.location.pathname;
    const match = path.match(/^\/([^/]+)\/?$/);
    if (!match || !match[1]) return null;
    let candidate;
    try {
      candidate = decodeURIComponent(match[1]);
    } catch {
      return null;
    }
    if (!window.GHFollowAnalyzer || !window.GHFollowAnalyzer.isValidUsername(candidate)) {
      return null;
    }
    return candidate;
  }

  function createArrowsIconSvg() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.5');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');

    const paths = [
      'M2.5 5.5h11',
      'M10.5 2.5l3 3-3 3',
      'M13.5 10.5h-11',
      'M5.5 7.5l-3 3 3 3',
    ];
    for (const d of paths) {
      const p = document.createElementNS(ns, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    return svg;
  }

  function removeProfileButton() {
    const existing = document.getElementById(BUTTON_WRAP_ID);
    if (existing) existing.remove();
  }

  function syncProfileButton() {
    if (!showProfileButton) {
      removeProfileButton();
      return;
    }

    const username = isUserProfilePathname();
    if (!username) {
      removeProfileButton();
      return;
    }

    const existing = document.getElementById(BUTTON_WRAP_ID);
    if (existing) {
      if (existing.dataset.username === username) return;
      existing.remove();
    }

    // Locate GitHub user profile sidebar followers/following block or editable profile area
    const followersLink = document.querySelector('a[href$="tab=followers"]');
    const editableArea = document.querySelector('.js-profile-editable-area');
    const vcardDetails = document.querySelector('.vcard-details');

    const anchorBlock =
      (followersLink && followersLink.closest('div.mb-3')) ||
      (followersLink && followersLink.parentElement) ||
      editableArea ||
      vcardDetails;

    if (!anchorBlock || !anchorBlock.parentElement) return;

    const wrap = document.createElement('div');
    wrap.id = BUTTON_WRAP_ID;
    wrap.className = 'ghfa-profile-btn-wrap';
    wrap.dataset.username = username;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ghfa-profile-btn';
    btn.appendChild(createArrowsIconSvg());
    const label = document.createElement('span');
    label.textContent = 'Follow Analysis';
    btn.appendChild(label);

    btn.addEventListener('click', () => {
      const target = isUserProfilePathname() || username;
      window.GHFollowAnalyzer.launchModal(target);
    });

    wrap.appendChild(btn);
    anchorBlock.insertAdjacentElement('afterend', wrap);
  }

  // Load initial setting for showProfileButton
  try {
    chrome.runtime.sendMessage({ type: 'GHFA_GET_SETTINGS' }, (response) => {
      if (!chrome.runtime.lastError && response && response.ok && response.settings) {
        showProfileButton = response.settings.showProfileButton !== false;
      }
      syncProfileButton();
    });
  } catch {
    syncProfileButton();
  }

  // Listen for SPA navigation events on GitHub
  document.addEventListener('turbo:load', syncProfileButton);
  document.addEventListener('pjax:end', syncProfileButton);
  window.addEventListener('popstate', syncProfileButton);

  let lastHref = window.location.href;
  let debounceTimer = null;
  const observer = new MutationObserver(() => {
    if (window.location.href !== lastHref || !document.getElementById(BUTTON_WRAP_ID)) {
      lastHref = window.location.href;
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(syncProfileButton, 200);
    }
  });
  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // Listen for messages from Popup / Background
  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message.type !== 'string') return false;

    if (message.type === 'GHFA_LAUNCH_MODAL') {
      window.GHFollowAnalyzer.launchModal(message.username || '');
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'GHFA_SETTINGS_UPDATED') {
      if (message.settings && typeof message.settings.showProfileButton === 'boolean') {
        showProfileButton = message.settings.showProfileButton;
        syncProfileButton();
      }
      sendResponse({ ok: true });
      return false;
    }

    if (message.type === 'GHFA_GET_PAGE_INFO') {
      sendResponse({
        ok: true,
        username: window.GHFollowAnalyzer.extractUsername(),
      });
      return false;
    }

    return false;
  });
})();
