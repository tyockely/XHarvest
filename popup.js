/**
 * X-Vault Popup Script
 * Displays last 10 downloaded videos with folder reveal (browser.downloads.show)
 * and persists filename template + auto-select highest quality settings.
 * Uses safe DOM APIs only (zero innerHTML for strict Mozilla AMO linter compliance).
 */
(function () {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const api =
    typeof browser !== 'undefined'
      ? browser
      : typeof chrome !== 'undefined' && chrome.runtime
        ? chrome
        : window.parent && window.parent.browser;
  const { buildFilename, formatBytes, DEFAULT_TEMPLATE } = window.XVaultFilename;

  const autoHighestToggle = document.getElementById('autoHighestToggle');
  const templateButtons = Array.from(document.querySelectorAll('.tpl-btn'));
  const templatePreview = document.getElementById('templatePreview');
  const historyList = document.getElementById('historyList');
  const historyCount = document.getElementById('historyCount');
  const clearHistoryBtn = document.getElementById('clearHistoryBtn');

  let currentSettings = {
    filenameTemplate: DEFAULT_TEMPLATE,
    autoSelectHighest: true
  };

  function svgEl(tag, attrs = {}, children = []) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v != null) node.setAttribute(k, String(v));
    }
    for (const child of children) {
      if (child) node.appendChild(child);
    }
    return node;
  }

  function createPlaySvg() {
    return svgEl(
      'svg',
      {
        width: '18',
        height: '18',
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '1.8',
        'aria-hidden': 'true'
      },
      [svgEl('polygon', { points: '5 3 19 12 5 21 5 3' })]
    );
  }

  function createFolderSvg() {
    return svgEl('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, [
      svgEl('path', {
        d: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z'
      })
    ]);
  }

  function formatRelativeTime(timestamp) {
    if (!timestamp) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
    if (diffSec < 60) return 'Just now';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
    const d = new Date(timestamp);
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  function renderSettings(settings) {
    currentSettings = { ...currentSettings, ...settings };
    autoHighestToggle.checked = Boolean(currentSettings.autoSelectHighest);

    templateButtons.forEach((btn) => {
      const isMatch = btn.dataset.template === currentSettings.filenameTemplate;
      btn.classList.toggle('active', isMatch);
      btn.setAttribute('aria-checked', String(isMatch));
    });

    const sample = buildFilename({
      author: 'nasa',
      tweetId: '1847291047',
      resolution: '1280x720',
      template: currentSettings.filenameTemplate
    });
    templatePreview.textContent = `Preview: ${sample}`;
  }

  function renderEmptyHistory() {
    const empty = document.createElement('div');
    empty.className = 'empty-state';

    const title = document.createElement('p');
    title.className = 'empty-title';
    title.textContent = 'No videos saved yet';

    const desc = document.createElement('p');
    desc.className = 'empty-desc';
    desc.textContent = 'Click the download icon on any video post on x.com or twitter.com.';

    empty.append(title, desc);
    historyList.replaceChildren(empty);
  }

  function renderHistory(items) {
    const list = Array.isArray(items) ? items.slice(0, 10) : [];
    historyCount.textContent = String(list.length);
    clearHistoryBtn.hidden = list.length === 0;

    if (list.length === 0) {
      renderEmptyHistory();
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const item of list) {
      const row = document.createElement('div');
      row.className = 'history-item';

      const thumb = document.createElement('div');
      thumb.className = 'thumb';
      if (item.thumbnail && /^https?:|^data:image\//i.test(item.thumbnail)) {
        const img = document.createElement('img');
        img.src = item.thumbnail;
        img.alt = '';
        thumb.appendChild(img);
      } else {
        thumb.appendChild(createPlaySvg());
      }

      const meta = document.createElement('div');
      meta.className = 'item-meta';

      const top = document.createElement('div');
      top.className = 'item-top';

      const handle = document.createElement('span');
      handle.className = 'item-handle';
      handle.textContent = `@${(item.author || 'x_user').replace(/^@/, '')}`;

      const badge = document.createElement('span');
      badge.className = 'res-badge';
      badge.textContent = item.resolution || 'MP4';

      top.append(handle, badge);

      const sub = document.createElement('div');
      sub.className = 'item-sub';
      const parts = [
        formatRelativeTime(item.timestamp),
        item.sizeBytes ? formatBytes(item.sizeBytes) : '',
        item.filename || ''
      ].filter(Boolean);
      sub.textContent = parts.join(' · ');
      sub.title = item.filename || '';

      meta.append(top, sub);

      const folderBtn = document.createElement('button');
      folderBtn.type = 'button';
      folderBtn.className = 'folder-btn';
      folderBtn.title = 'Open containing folder';
      folderBtn.setAttribute('aria-label', `Show ${item.filename || 'video'} in folder`);
      folderBtn.appendChild(createFolderSvg());
      folderBtn.addEventListener('click', async () => {
        if (item.downloadId == null) return;
        try {
          if (api.downloads && typeof api.downloads.show === 'function') {
            await api.downloads.show(item.downloadId);
          } else {
            await api.runtime.sendMessage({
              type: 'XVAULT_SHOW_DOWNLOAD',
              downloadId: item.downloadId
            });
          }
        } catch {
          // Download may have been moved or removed from disk
        }
      });

      row.append(thumb, meta, folderBtn);
      fragment.appendChild(row);
    }

    historyList.replaceChildren(fragment);
  }

  async function saveSetting(partial) {
    renderSettings(partial);
    try {
      await api.runtime.sendMessage({
        type: 'XVAULT_SAVE_SETTINGS',
        settings: partial
      });
    } catch {
      if (api.storage && api.storage.local) {
        await api.storage.local.set({ settings: { ...currentSettings, ...partial } });
      }
    }
  }

  autoHighestToggle.addEventListener('change', () => {
    saveSetting({ autoSelectHighest: autoHighestToggle.checked });
  });

  templateButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const tpl = btn.dataset.template;
      if (tpl) saveSetting({ filenameTemplate: tpl });
    });
  });

  clearHistoryBtn.addEventListener('click', async () => {
    await api.runtime.sendMessage({ type: 'XVAULT_CLEAR_HISTORY' });
    renderHistory([]);
  });

  async function init() {
    try {
      const res = await api.runtime.sendMessage({ type: 'XVAULT_GET_HISTORY' });
      if (res && res.ok) {
        renderSettings(res.settings || {});
        renderHistory(res.history || []);
      }
    } catch {
      renderSettings(currentSettings);
      renderHistory([]);
    }
  }

  init();
})();
