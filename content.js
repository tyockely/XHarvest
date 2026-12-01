/**
 * X-Vault Content Script
 * - Performant MutationObserver for <article data-testid="tweet"> containing [data-testid="videoPlayer"]
 * - Native-feeling action bar download button matching Light / Dim / Lights-Out themes
 * - Compact Shadow DOM popover menu for resolution selection, URL copy, and live HLS remux progress
 * - Built with safe DOM APIs only (zero innerHTML assignments for strict Mozilla AMO linter compliance)
 */
(function () {
  'use strict';

  if (window.__xvaultContentInitialized) return;
  window.__xvaultContentInitialized = true;

  const api = typeof browser !== 'undefined' ? browser : chrome;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  /* =========================================================================
   * Safe DOM & SVG Helpers (AMO-compliant, zero innerHTML)
   * ========================================================================= */

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null) continue;
      if (k === 'className') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k === 'dataset') {
        for (const [dk, dv] of Object.entries(v)) node.dataset[dk] = String(dv);
      } else {
        node.setAttribute(k, String(v));
      }
    }
    for (const child of children) {
      if (child == null) continue;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
  }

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

  function createDownloadSvg(attrs = {}) {
    return svgEl('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true', ...attrs }, [
      svgEl('path', { d: 'M12 3v12.5m0 0l-4.75-4.75M12 15.5l4.75-4.75' }),
      svgEl('path', { d: 'M4.25 16.75v2a2 2 0 0 0 2 2h11.5a2 2 0 0 0 2-2v-2' })
    ]);
  }

  function createCopySvg() {
    return svgEl('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, [
      svgEl('rect', { x: '9', y: '9', width: '13', height: '13', rx: '2' }),
      svgEl('path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' })
    ]);
  }

  function createCheckSvg() {
    return svgEl('svg', { viewBox: '0 0 24 24', 'aria-hidden': 'true' }, [
      svgEl('path', { d: 'M20 6L9 17l-5-5' })
    ]);
  }

  function createCloseSvg() {
    return svgEl(
      'svg',
      {
        width: '16',
        height: '16',
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '2.2',
        'stroke-linecap': 'round',
        'aria-hidden': 'true'
      },
      [svgEl('path', { d: 'M18 6L6 18M6 6l12 12' })]
    );
  }

  /* =========================================================================
   * Theme Detection (Light / Dim / Lights-Out)
   * ========================================================================= */

  function detectTheme() {
    const bg =
      (document.body && getComputedStyle(document.body).backgroundColor) ||
      getComputedStyle(document.documentElement).backgroundColor ||
      '';
    const match = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
    if (!match) return 'lights-out';
    const r = parseInt(match[1], 10);
    const g = parseInt(match[2], 10);
    const b = parseInt(match[3], 10);
    if (r > 200 && g > 200 && b > 200) return 'light';
    if (r <= 12 && g <= 12 && b <= 12) return 'lights-out';
    return 'dim';
  }

  let currentTheme = detectTheme();

  function syncThemeAcrossUI() {
    const next = detectTheme();
    if (next === currentTheme) return;
    currentTheme = next;
    document.querySelectorAll('.xvault-download-btn').forEach((btn) => {
      btn.setAttribute('data-theme', currentTheme);
    });
    if (popoverState.card) {
      popoverState.card.setAttribute('data-theme', currentTheme);
    }
  }

  /* =========================================================================
   * Utilities
   * ========================================================================= */

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '';
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function extractMediaIdFromUrl(url) {
    if (!url) return null;
    const patterns = [
      /\/ext_tw_video_thumb\/(\d+)\//i,
      /\/amplify_video_thumb\/(\d+)\//i,
      /\/tweet_video_thumb\/([A-Za-z0-9_-]+)/i,
      /\/ext_tw_video\/(\d+)\//i,
      /\/amplify_video\/(\d+)\//i,
      /\/tweet_video\/([A-Za-z0-9_-]+)/i,
      /\/fixtures\/video\/([A-Za-z0-9_-]+)\//i
    ];
    for (const rx of patterns) {
      const m = url.match(rx);
      if (m && m[1]) return m[1];
    }
    return null;
  }

  function extractTweetMeta(article) {
    let author = 'x_user';
    let tweetId = article.dataset.tweetId || '';

    const statusLink = article.querySelector('a[href*="/status/"]');
    if (statusLink) {
      const href = statusLink.getAttribute('href') || '';
      const m = href.match(/\/([^/?#]+)\/status\/(\d+)/);
      if (m) {
        if (m[1] && m[1] !== 'i') author = m[1];
        if (m[2]) tweetId = m[2];
      }
    }

    if (author === 'x_user') {
      const userNameNode = article.querySelector('[data-testid="User-Name"]');
      if (userNameNode) {
        const handleMatch = userNameNode.textContent.match(/@([A-Za-z0-9_]+)/);
        if (handleMatch) author = handleMatch[1];
      }
    }

    const player = article.querySelector('[data-testid="videoPlayer"]');
    const video = player ? player.querySelector('video') : article.querySelector('video');
    const posterImg = player ? player.querySelector('img') : null;
    const poster = (video && video.poster) || (posterImg && posterImg.src) || '';

    let directMp4Url = '';
    if (video) {
      const candidate =
        video.currentSrc ||
        video.getAttribute('src') ||
        (video.querySelector('source') && video.querySelector('source').src) ||
        '';
      if (candidate && /^https?:\/\//i.test(candidate) && /\.mp4(\?|$)/i.test(candidate)) {
        directMp4Url = candidate;
      }
    }

    const mediaId =
      (player && player.dataset.mediaId) ||
      (video && video.dataset.mediaId) ||
      extractMediaIdFromUrl(poster) ||
      extractMediaIdFromUrl(directMp4Url) ||
      '';

    const duration = video && Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;

    return {
      author,
      tweetId: tweetId || mediaId || String(Date.now()),
      poster,
      mediaId,
      directMp4Url,
      duration,
      video,
      player
    };
  }

  async function triggerBriefMutedPreload(meta) {
    const video = meta.video;
    if (!video) return;

    video.dispatchEvent(new CustomEvent('xvault:preload', { bubbles: true, detail: { mediaId: meta.mediaId } }));

    const wasMuted = video.muted;
    const wasPaused = video.paused;
    const prevPreload = video.preload;

    try {
      video.muted = true;
      video.preload = 'auto';
      if (video.readyState === 0 && typeof video.load === 'function' && (video.src || video.querySelector('source'))) {
        video.load();
      }
      if (wasPaused && typeof video.play === 'function') {
        const playPromise = video.play();
        if (playPromise && typeof playPromise.then === 'function') {
          await playPromise.catch(() => {});
        }
        await new Promise((r) => setTimeout(r, 320));
        if (!video.paused && typeof video.pause === 'function') {
          video.pause();
        }
      }
    } catch {
      // Autoplay policies or unloaded MSE sources may reject; ignore gracefully
    } finally {
      video.muted = wasMuted;
      video.preload = prevPreload;
    }
  }

  async function copyTextToClipboard(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fallback below
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
    return ok;
  }

  /* =========================================================================
   * Shadow DOM Popover UI
   * ========================================================================= */

  const POPOVER_CSS = `
    :host {
      all: initial;
      position: fixed;
      top: 0;
      left: 0;
      width: 0;
      height: 0;
      z-index: 2147483647;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    }

    * {
      box-sizing: border-box;
    }

    .xv-card {
      position: fixed;
      width: 320px;
      max-width: calc(100vw - 16px);
      border-radius: 16px;
      overflow: hidden;
      opacity: 0;
      transform: translateY(4px) scale(0.98);
      transition: opacity 0.14s ease, transform 0.14s ease;
      pointer-events: auto;
      font-size: 13px;
      line-height: 1.35;
    }

    .xv-card.xv-visible {
      opacity: 1;
      transform: translateY(0) scale(1);
    }

    .xv-card[data-theme="lights-out"] {
      --bg: #000000;
      --bg-elev: #16181c;
      --bg-hover: #1d1f23;
      --border: #2f3336;
      --text: #e7e9ea;
      --muted: #71767b;
      --accent: #1d9bf0;
      --accent-soft: rgba(29, 155, 240, 0.14);
      --success: #00ba7c;
      --error: #f4212e;
      --shadow: 0 12px 36px rgba(255, 255, 255, 0.12), 0 0 0 1px rgba(255, 255, 255, 0.12);
    }

    .xv-card[data-theme="dim"] {
      --bg: #15202b;
      --bg-elev: #1e2732;
      --bg-hover: #273340;
      --border: #38444d;
      --text: #f7f9f9;
      --muted: #8b98a5;
      --accent: #1d9bf0;
      --accent-soft: rgba(29, 155, 240, 0.16);
      --success: #00ba7c;
      --error: #f4212e;
      --shadow: 0 12px 36px rgba(0, 0, 0, 0.45), 0 0 0 1px rgba(255, 255, 255, 0.12);
    }

    .xv-card[data-theme="light"] {
      --bg: #ffffff;
      --bg-elev: #f7f9f9;
      --bg-hover: #eff3f4;
      --border: #eff3f4;
      --text: #0f1419;
      --muted: #536471;
      --accent: #1d9bf0;
      --accent-soft: rgba(29, 155, 240, 0.12);
      --success: #00ba7c;
      --error: #f4212e;
      --shadow: 0 10px 32px rgba(15, 20, 25, 0.18), 0 0 0 1px rgba(15, 20, 25, 0.08);
    }

    .xv-card {
      background: var(--bg);
      color: var(--text);
      box-shadow: var(--shadow);
    }

    .xv-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 12px 14px;
      border-bottom: 1px solid var(--border);
    }

    .xv-brand {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }

    .xv-brand-badge {
      width: 24px;
      height: 24px;
      border-radius: 7px;
      background: var(--accent-soft);
      color: var(--accent);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }

    .xv-brand-badge svg {
      width: 14px;
      height: 14px;
      stroke: currentColor;
      fill: none;
      stroke-width: 2.2;
      stroke-linecap: round;
      stroke-linejoin: round;
    }

    .xv-title-wrap {
      display: flex;
      flex-direction: column;
      min-width: 0;
    }

    .xv-title {
      font-weight: 700;
      font-size: 13.5px;
      letter-spacing: -0.01em;
    }

    .xv-subtitle {
      font-size: 11.5px;
      color: var(--muted);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .xv-close {
      width: 28px;
      height: 28px;
      border: none;
      border-radius: 9999px;
      background: transparent;
      color: var(--muted);
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      transition: background-color 0.15s, color 0.15s;
    }

    .xv-close:hover {
      background: var(--bg-hover);
      color: var(--text);
    }

    .xv-body {
      padding: 10px 12px 12px;
      max-height: 360px;
      overflow-y: auto;
    }

    .xv-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .xv-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 9px 10px;
      border-radius: 12px;
      background: var(--bg-elev);
      border: 1px solid transparent;
      transition: background-color 0.15s, border-color 0.15s;
    }

    .xv-item:hover {
      background: var(--bg-hover);
    }

    .xv-item.xv-recommended {
      border-color: rgba(29, 155, 240, 0.45);
    }

    .xv-item-info {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
    }

    .xv-item-top {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }

    .xv-res-label {
      font-weight: 700;
      font-size: 13.5px;
      color: var(--text);
    }

    .xv-pill {
      font-size: 10px;
      font-weight: 700;
      padding: 1px 6px;
      border-radius: 999px;
      letter-spacing: 0.02em;
      text-transform: uppercase;
    }

    .xv-pill-best {
      background: var(--accent-soft);
      color: var(--accent);
    }

    .xv-pill-fmt {
      background: var(--bg);
      color: var(--muted);
      border: 1px solid var(--border);
    }

    .xv-item-meta {
      font-size: 11.5px;
      color: var(--muted);
    }

    .xv-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }

    .xv-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      height: 30px;
      border: none;
      border-radius: 9999px;
      font-size: 12px;
      font-weight: 700;
      cursor: pointer;
      transition: opacity 0.15s, background-color 0.15s, transform 0.1s;
    }

    .xv-btn:active {
      transform: scale(0.96);
    }

    .xv-btn:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }

    .xv-btn-primary {
      padding: 0 11px;
      background: var(--accent);
      color: #ffffff;
    }

    .xv-btn-primary:hover:not(:disabled) {
      opacity: 0.9;
    }

    .xv-btn-icon {
      width: 30px;
      padding: 0;
      background: var(--bg);
      color: var(--muted);
      border: 1px solid var(--border);
    }

    .xv-btn-icon:hover:not(:disabled) {
      color: var(--accent);
      border-color: var(--accent);
    }

    .xv-btn-icon.xv-copied {
      color: var(--success);
      border-color: var(--success);
    }

    .xv-btn svg {
      width: 14px;
      height: 14px;
      stroke: currentColor;
      fill: none;
      stroke-width: 2;
      stroke-linecap: round;
      stroke-linejoin: round;
    }

    .xv-detecting {
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
      padding: 20px 10px;
      gap: 10px;
    }

    .xv-spinner {
      width: 26px;
      height: 26px;
      border-radius: 50%;
      border: 2.5px solid var(--border);
      border-top-color: var(--accent);
      animation: xv-spin 0.75s linear infinite;
    }

    @keyframes xv-spin {
      to { transform: rotate(360deg); }
    }

    .xv-detecting-title {
      font-weight: 700;
      font-size: 13.5px;
    }

    .xv-detecting-desc {
      font-size: 12px;
      color: var(--muted);
      max-width: 240px;
    }

    .xv-progress-box {
      margin-top: 10px;
      padding: 10px;
      border-radius: 12px;
      background: var(--bg-elev);
      border: 1px solid var(--border);
      display: none;
      flex-direction: column;
      gap: 6px;
    }

    .xv-progress-box.xv-active {
      display: flex;
    }

    .xv-progress-top {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      font-size: 11.5px;
      font-weight: 600;
      min-width: 0;
    }

    .xv-progress-msg {
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .xv-progress-pct {
      flex-shrink: 0;
    }

    .xv-progress-bar-bg {
      height: 6px;
      border-radius: 999px;
      background: var(--border);
      overflow: hidden;
    }

    .xv-progress-bar-fill {
      height: 100%;
      width: 0%;
      border-radius: 999px;
      background: var(--accent);
      transition: width 0.18s ease;
    }

    .xv-progress-box[data-phase="done"] .xv-progress-bar-fill {
      background: var(--success);
    }

    .xv-progress-box[data-phase="done"] .xv-progress-msg {
      color: var(--success);
    }

    .xv-progress-box[data-phase="error"] .xv-progress-bar-fill {
      background: var(--error);
    }

    .xv-progress-box[data-phase="error"] .xv-progress-msg {
      color: var(--error);
    }
  `;

  const popoverState = {
    host: null,
    shadow: null,
    card: null,
    anchorBtn: null,
    article: null,
    meta: null,
    media: null,
    settings: { autoSelectHighest: true },
    activeDownloadKey: null,
    detectTimer: null,
    isOpen: false
  };

  function ensurePopoverHost() {
    if (popoverState.host && document.documentElement.contains(popoverState.host)) {
      return;
    }
    const host = document.createElement('div');
    host.id = 'xvault-popover-host';
    const shadow = host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = POPOVER_CSS;
    shadow.appendChild(style);

    const card = document.createElement('div');
    card.className = 'xv-card';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-label', 'X-Vault Video Downloader');
    card.setAttribute('data-theme', currentTheme);
    shadow.appendChild(card);

    document.documentElement.appendChild(host);
    popoverState.host = host;
    popoverState.shadow = shadow;
    popoverState.card = card;
  }

  function positionPopover(anchorBtn) {
    if (!popoverState.card || !anchorBtn) return;
    const rect = anchorBtn.getBoundingClientRect();
    const cardWidth = 320;
    const estHeight = popoverState.card.offsetHeight || 220;
    const margin = 10;

    let left = rect.left + rect.width / 2 - cardWidth / 2;
    left = Math.max(margin, Math.min(window.innerWidth - cardWidth - margin, left));

    let top = rect.bottom + 8;
    if (top + estHeight > window.innerHeight - margin && rect.top - estHeight - 8 > margin) {
      top = rect.top - estHeight - 8;
    } else {
      top = Math.max(margin, Math.min(window.innerHeight - estHeight - margin, top));
    }

    popoverState.card.style.left = `${Math.round(left)}px`;
    popoverState.card.style.top = `${Math.round(top)}px`;
  }

  function closePopover() {
    if (popoverState.detectTimer) {
      clearTimeout(popoverState.detectTimer);
      popoverState.detectTimer = null;
    }
    if (popoverState.anchorBtn) {
      popoverState.anchorBtn.setAttribute('aria-expanded', 'false');
    }
    if (popoverState.card) {
      popoverState.card.classList.remove('xv-visible');
      popoverState.card.style.display = 'none';
    }
    popoverState.isOpen = false;
    popoverState.anchorBtn = null;
  }

  function renderPopoverContent({ detecting = false, timedOut = false } = {}) {
    const card = popoverState.card;
    if (!card) return;
    card.setAttribute('data-theme', currentTheme);

    const meta = popoverState.meta || { author: 'x_user', tweetId: '' };
    const media = popoverState.media;
    const variants = (media && media.variants) || [];
    const autoHighest = Boolean(popoverState.settings && popoverState.settings.autoSelectHighest);

    // Header
    const closeBtn = el('button', { type: 'button', className: 'xv-close', 'aria-label': 'Close' }, [
      createCloseSvg()
    ]);
    closeBtn.addEventListener('click', closePopover);

    const header = el('div', { className: 'xv-header' }, [
      el('div', { className: 'xv-brand' }, [
        el('span', { className: 'xv-brand-badge', 'aria-hidden': 'true' }, [createDownloadSvg()]),
        el('div', { className: 'xv-title-wrap' }, [
          el('span', { className: 'xv-title', text: 'X-Vault' }),
          el('span', {
            className: 'xv-subtitle',
            text: `@${meta.author} · #${String(meta.tweetId).slice(-8)}`
          })
        ])
      ]),
      closeBtn
    ]);

    // Body content
    let contentNode;
    if (variants.length > 0) {
      const rows = variants.map((v, idx) => {
        const isBest = idx === 0 && autoHighest;
        const sizeText = formatBytes(v.exactBytes || v.estimatedBytes);
        const dimsText = v.resolution || (v.width && v.height ? `${v.width}×${v.height}` : '');
        const bitrateText = v.bandwidth ? `${Math.round(v.bandwidth / 1000)} kbps` : '';
        const metaParts = [dimsText, bitrateText, sizeText ? `~${sizeText}` : ''].filter(Boolean);
        const formatBadge = v.type === 'mp4' ? 'MP4' : 'HLS→MP4';

        const copyBtn = el(
          'button',
          {
            type: 'button',
            className: 'xv-btn xv-btn-icon xv-copy-btn',
            title: 'Copy Direct Video URL',
            'aria-label': 'Copy Direct Video URL',
            dataset: { variantIndex: idx }
          },
          [createCopySvg()]
        );
        copyBtn.addEventListener('click', async () => {
          if (!v.url) return;
          const ok = await copyTextToClipboard(v.url);
          if (ok) {
            copyBtn.classList.add('xv-copied');
            copyBtn.replaceChildren(createCheckSvg());
            setTimeout(() => {
              copyBtn.classList.remove('xv-copied');
              copyBtn.replaceChildren(createCopySvg());
            }, 1500);
          }
        });

        const dlBtn = el(
          'button',
          {
            type: 'button',
            className: 'xv-btn xv-btn-primary xv-dl-btn',
            dataset: { variantIndex: idx }
          },
          [createDownloadSvg(), 'MP4']
        );
        dlBtn.addEventListener('click', async () => {
          const downloadKey = `dl_${Date.now()}_${idx}`;
          popoverState.activeDownloadKey = downloadKey;
          updateProgressUI({ phase: 'fetching', percent: 3, message: 'Starting download...' });
          try {
            const res = await api.runtime.sendMessage({
              type: 'XVAULT_DOWNLOAD',
              downloadKey,
              variant: v,
              meta: {
                author: popoverState.meta.author,
                tweetId: popoverState.meta.tweetId,
                poster: popoverState.meta.poster
              }
            });
            if (res && !res.ok && res.error) {
              updateProgressUI({ phase: 'error', percent: 0, message: res.error });
            }
          } catch (err) {
            updateProgressUI({
              phase: 'error',
              percent: 0,
              message: err && err.message ? err.message : 'Download failed'
            });
          }
        });

        return el(
          'div',
          {
            className: `xv-item${isBest ? ' xv-recommended' : ''}`,
            dataset: { variantIndex: idx }
          },
          [
            el('div', { className: 'xv-item-info' }, [
              el('div', { className: 'xv-item-top' }, [
                el('span', { className: 'xv-res-label', text: v.label || v.resolution || 'Video' }),
                isBest ? el('span', { className: 'xv-pill xv-pill-best', text: 'Best' }) : null,
                el('span', { className: 'xv-pill xv-pill-fmt', text: formatBadge })
              ]),
              el('div', { className: 'xv-item-meta', text: metaParts.join(' · ') || 'Standard MP4' })
            ]),
            el('div', { className: 'xv-actions' }, [copyBtn, dlBtn])
          ]
        );
      });
      contentNode = el('div', { className: 'xv-list' }, rows);
    } else if (detecting) {
      contentNode = el('div', { className: 'xv-detecting' }, [
        el('div', { className: 'xv-spinner', 'aria-hidden': 'true' }),
        el('div', { className: 'xv-detecting-title', text: 'Detecting stream...' }),
        el('div', {
          className: 'xv-detecting-desc',
          text: 'Preloading video metadata to capture available resolutions.'
        })
      ]);
    } else {
      const retryBtn = el('button', {
        type: 'button',
        className: 'xv-btn xv-btn-primary xv-retry-btn',
        text: 'Retry Detection'
      });
      retryBtn.addEventListener('click', () => detectAndFetchStreams(true));
      contentNode = el('div', { className: 'xv-detecting' }, [
        el('div', {
          className: 'xv-detecting-title',
          text: timedOut ? 'No stream captured yet' : 'Waiting for playback'
        }),
        el('div', {
          className: 'xv-detecting-desc',
          text: 'Start playing the video briefly or click Retry to preload its stream manifest.'
        }),
        retryBtn
      ]);
    }

    const progressBox = el('div', { className: 'xv-progress-box', id: 'xv-progress' }, [
      el('div', { className: 'xv-progress-top' }, [
        el('span', { className: 'xv-progress-msg', text: 'Preparing...' }),
        el('span', { className: 'xv-progress-pct', text: '0%' })
      ]),
      el('div', { className: 'xv-progress-bar-bg' }, [
        el('div', { className: 'xv-progress-bar-fill' })
      ])
    ]);

    const body = el('div', { className: 'xv-body' }, [contentNode, progressBox]);
    card.replaceChildren(header, body);
    positionPopover(popoverState.anchorBtn);
  }

  function updateProgressUI(progress) {
    if (!popoverState.card) return;
    const box = popoverState.card.querySelector('#xv-progress');
    if (!box) return;
    box.classList.add('xv-active');
    box.setAttribute('data-phase', progress.phase || 'fetching');
    const msgEl = box.querySelector('.xv-progress-msg');
    const pctEl = box.querySelector('.xv-progress-pct');
    const fillEl = box.querySelector('.xv-progress-bar-fill');
    if (msgEl) msgEl.textContent = progress.message || 'Working...';
    const pct = Math.max(0, Math.min(100, Math.round(progress.percent || 0)));
    if (pctEl) pctEl.textContent = `${pct}%`;
    if (fillEl) fillEl.style.width = `${pct}%`;

    const dlButtons = popoverState.card.querySelectorAll('.xv-dl-btn');
    const busy = progress.phase === 'fetching' || progress.phase === 'remuxing' || progress.phase === 'saving';
    dlButtons.forEach((btn) => {
      btn.disabled = busy;
    });
  }

  async function queryStreamsFromBackground(meta) {
    const res = await api.runtime.sendMessage({
      type: 'XVAULT_GET_STREAMS',
      mediaId: meta.mediaId,
      posterUrl: meta.poster,
      directMp4Url: meta.directMp4Url,
      duration: meta.duration
    });
    return res || { ok: false, media: null, settings: { autoSelectHighest: true } };
  }

  async function detectAndFetchStreams(forcePreload = false) {
    if (!popoverState.isOpen || !popoverState.article) return;
    popoverState.meta = extractTweetMeta(popoverState.article);

    const res = await queryStreamsFromBackground(popoverState.meta);
    if (res.settings) popoverState.settings = res.settings;

    if (res.media && res.media.variants && res.media.variants.length > 0 && !forcePreload) {
      popoverState.media = res.media;
      renderPopoverContent({ detecting: false });
      return;
    }

    popoverState.media = null;
    renderPopoverContent({ detecting: true });

    await triggerBriefMutedPreload(popoverState.meta);

    let attempts = 0;
    const poll = async () => {
      if (!popoverState.isOpen) return;
      attempts++;
      popoverState.meta = extractTweetMeta(popoverState.article);
      const nextRes = await queryStreamsFromBackground(popoverState.meta);
      if (nextRes.settings) popoverState.settings = nextRes.settings;
      if (nextRes.media && nextRes.media.variants && nextRes.media.variants.length > 0) {
        popoverState.media = nextRes.media;
        renderPopoverContent({ detecting: false });
        return;
      }
      if (attempts < 10) {
        popoverState.detectTimer = setTimeout(poll, 350);
      } else {
        renderPopoverContent({ detecting: false, timedOut: true });
      }
    };

    popoverState.detectTimer = setTimeout(poll, 300);
  }

  function openPopoverForTweet(article, anchorBtn) {
    if (popoverState.isOpen && popoverState.anchorBtn === anchorBtn) {
      closePopover();
      return;
    }
    closePopover();
    ensurePopoverHost();
    syncThemeAcrossUI();

    popoverState.isOpen = true;
    popoverState.anchorBtn = anchorBtn;
    popoverState.article = article;
    popoverState.meta = extractTweetMeta(article);
    popoverState.media = null;
    anchorBtn.setAttribute('aria-expanded', 'true');

    popoverState.card.style.display = 'block';
    renderPopoverContent({ detecting: true });
    requestAnimationFrame(() => {
      if (popoverState.card) popoverState.card.classList.add('xv-visible');
    });

    detectAndFetchStreams(false);
  }

  /* =========================================================================
   * Native Action Bar Button Injection
   * ========================================================================= */

  function findActionBar(article) {
    const groups = article.querySelectorAll('[role="group"]');
    if (groups.length === 0) return null;
    for (let i = groups.length - 1; i >= 0; i--) {
      const g = groups[i];
      if (
        g.querySelector('[data-testid="like"], [data-testid="unlike"], [data-testid="bookmark"], [data-testid="reply"], [aria-label*="Share"]')
      ) {
        return g;
      }
    }
    return groups[groups.length - 1];
  }

  function createDownloadSlot(article) {
    const btn = el(
      'button',
      {
        type: 'button',
        className: 'xvault-download-btn',
        'aria-label': 'Download video with X-Vault',
        'aria-expanded': 'false',
        title: 'Download video (X-Vault)',
        'data-testid': 'xvault-download-button',
        'data-theme': currentTheme
      },
      [createDownloadSvg()]
    );

    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openPopoverForTweet(article, btn);
    });

    return el('div', { className: 'xvault-action-slot' }, [btn]);
  }

  function processTweetArticle(article) {
    if (!article || article.nodeType !== 1) return;
    if (!article.querySelector('[data-testid="videoPlayer"]')) return;

    const actionBar = findActionBar(article);
    if (!actionBar) return;

    if (actionBar.querySelector('.xvault-action-slot')) {
      article.dataset.xvaultInjected = '1';
      return;
    }

    const slot = createDownloadSlot(article);

    const bookmarkBtn = actionBar.querySelector('[data-testid="bookmark"], [data-testid="removeBookmark"]');
    const shareContainer =
      (bookmarkBtn && bookmarkBtn.closest('div')) ||
      actionBar.lastElementChild;

    if (shareContainer && shareContainer.parentElement === actionBar) {
      actionBar.insertBefore(slot, shareContainer.nextSibling);
    } else {
      actionBar.appendChild(slot);
    }

    article.dataset.xvaultInjected = '1';
  }

  /* =========================================================================
   * Performant Batched MutationObserver
   * ========================================================================= */

  const pendingTweets = new Set();
  let flushScheduled = false;

  function scheduleFlush() {
    if (flushScheduled) return;
    flushScheduled = true;
    requestAnimationFrame(() => {
      flushScheduled = false;
      pendingTweets.forEach((article) => {
        if (document.contains(article)) {
          processTweetArticle(article);
        }
      });
      pendingTweets.clear();
    });
  }

  function queueTweetsFromNode(node) {
    if (!node || node.nodeType !== 1) return;
    const elNode = node;

    if (elNode.matches && elNode.matches('article[data-testid="tweet"]')) {
      pendingTweets.add(elNode);
    }
    if (elNode.matches && elNode.matches('[data-testid="videoPlayer"]')) {
      const parentTweet = elNode.closest('article[data-testid="tweet"]');
      if (parentTweet) pendingTweets.add(parentTweet);
    }
    if (elNode.querySelectorAll) {
      const tweets = elNode.querySelectorAll('article[data-testid="tweet"]');
      for (let i = 0; i < tweets.length; i++) {
        pendingTweets.add(tweets[i]);
      }
      const players = elNode.querySelectorAll('[data-testid="videoPlayer"]');
      for (let i = 0; i < players.length; i++) {
        const parentTweet = players[i].closest('article[data-testid="tweet"]');
        if (parentTweet) pendingTweets.add(parentTweet);
      }
    }
  }

  function initObservers() {
    document.querySelectorAll('article[data-testid="tweet"]').forEach((article) => {
      processTweetArticle(article);
    });

    const domObserver = new MutationObserver((mutations) => {
      for (let i = 0; i < mutations.length; i++) {
        const added = mutations[i].addedNodes;
        for (let j = 0; j < added.length; j++) {
          queueTweetsFromNode(added[j]);
        }
      }
      if (pendingTweets.size > 0) {
        scheduleFlush();
      }
    });

    domObserver.observe(document.body, {
      childList: true,
      subtree: true
    });

    const themeObserver = new MutationObserver(() => syncThemeAcrossUI());
    themeObserver.observe(document.body, { attributes: true, attributeFilter: ['style', 'class', 'data-theme'] });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['style', 'class', 'data-theme']
    });
  }

  /* =========================================================================
   * Global Listeners & Background Messages
   * ========================================================================= */

  document.addEventListener(
    'click',
    (e) => {
      if (!popoverState.isOpen) return;
      const path = e.composedPath ? e.composedPath() : [];
      if (
        (popoverState.host && path.includes(popoverState.host)) ||
        (popoverState.anchorBtn && path.includes(popoverState.anchorBtn))
      ) {
        return;
      }
      closePopover();
    },
    true
  );

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && popoverState.isOpen) {
      closePopover();
    }
  });

  window.addEventListener(
    'resize',
    () => {
      if (popoverState.isOpen && popoverState.anchorBtn) {
        positionPopover(popoverState.anchorBtn);
      }
    },
    { passive: true }
  );

  window.addEventListener(
    'scroll',
    () => {
      if (popoverState.isOpen && popoverState.anchorBtn) {
        positionPopover(popoverState.anchorBtn);
      }
    },
    { passive: true }
  );

  if (api && api.runtime && api.runtime.onMessage) {
    api.runtime.onMessage.addListener((msg) => {
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'XVAULT_STREAMS_UPDATED' && popoverState.isOpen && popoverState.meta) {
        const matchesId = !popoverState.meta.mediaId || popoverState.meta.mediaId === msg.mediaId;
        if (matchesId && msg.media && msg.media.variants && msg.media.variants.length > 0) {
          popoverState.media = msg.media;
          if (popoverState.detectTimer) {
            clearTimeout(popoverState.detectTimer);
            popoverState.detectTimer = null;
          }
          renderPopoverContent({ detecting: false });
        }
      }

      if (msg.type === 'XVAULT_DOWNLOAD_PROGRESS') {
        if (
          popoverState.isOpen &&
          (!popoverState.activeDownloadKey || popoverState.activeDownloadKey === msg.downloadKey)
        ) {
          updateProgressUI(msg);
        }
      }
    });
  }

  if (document.body) {
    initObservers();
  } else {
    document.addEventListener('DOMContentLoaded', initObservers, { once: true });
  }
})();
