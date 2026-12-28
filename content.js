/**
 * X-Vault Content Script
 * - Dual-UI support for both X's new Tailwind/XDS/Base UI redesign (group/post, data-engagement-action,
 *   data-slot, data-href, color-space themes) and legacy x.com/twitter.com DOM structures
 * - Performant batched MutationObserver with React hydration recovery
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
   * Dual-UI Selectors (New XDS / Tailwind UI + Legacy x.com UI)
   * ========================================================================= */

  const EMBEDDED_TWEET_SELECTOR = '[data-slot="embedded-tweet-frame"]';
  const VIDEO_CONTAINER_SELECTOR = [
    '[data-testid="videoPlayer"]',
    '[data-testid="videoComponent"]',
    '[data-testid="videoPlayerContainer"]',
    '[data-slot*="video"]',
    '[role="group"][aria-label="Video"]'
  ].join(', ');
  const VIDEO_MEDIA_SELECTOR = `${VIDEO_CONTAINER_SELECTOR}, video, img[src*="_video_thumb/"], img[alt="Video thumbnail"], [data-icon="icon-player-play"]`;
  const XDS_ACTION_SELECTOR = [
    '[data-engagement-action="reply"]',
    '[data-engagement-action="retweet"]',
    '[data-engagement-action="repost"]',
    '[data-engagement-action="like"]',
    '[data-engagement-action="unlike"]',
    '[data-engagement-action="bookmark"]',
    '[data-engagement-action="unbookmark"]',
    '[data-engagement-action="removeBookmark"]',
    '[data-engagement-action="share"]'
  ].join(', ');
  const LEGACY_ACTION_SELECTOR = [
    '[data-testid="like"]',
    '[data-testid="unlike"]',
    '[data-testid="bookmark"]',
    '[data-testid="removeBookmark"]',
    '[data-testid="reply"]',
    '[data-testid="retweet"]',
    '[data-testid="unretweet"]',
    '[data-testid="share"]'
  ].join(', ');
  const ACTION_BUTTON_SELECTOR = [
    XDS_ACTION_SELECTOR,
    LEGACY_ACTION_SELECTOR,
    'button[aria-label*="Share"]',
    '[role="button"][aria-label*="Share"]',
    'button[aria-label*="Bookmark"]',
    '[role="button"][aria-label*="Bookmark"]'
  ].join(', ');
  const BOOKMARK_BUTTON_SELECTOR = [
    '[data-engagement-action="bookmark"]',
    '[data-engagement-action="unbookmark"]',
    '[data-engagement-action="removeBookmark"]',
    '[data-testid="bookmark"]',
    '[data-testid="removeBookmark"]',
    'button[aria-label*="Bookmark"]',
    '[role="button"][aria-label*="Bookmark"]'
  ].join(', ');
  const SHARE_BUTTON_SELECTOR = [
    '[data-engagement-action="share"]',
    '[data-testid="share"]',
    'button[aria-label*="Share"]',
    '[role="button"][aria-label*="Share"]'
  ].join(', ');
  const LIKE_BUTTON_SELECTOR = [
    '[data-engagement-action="like"]',
    '[data-engagement-action="unlike"]',
    '[data-testid="like"]',
    '[data-testid="unlike"]'
  ].join(', ');
  const RESERVED_HANDLE_PATHS = new Set([
    'home',
    'explore',
    'notifications',
    'messages',
    'i',
    'search',
    'settings',
    'compose',
    'hashtag',
    'lists',
    'bookmarks',
    'communities',
    'premium',
    'grok',
    'jobs',
    'tos',
    'privacy',
    'intent',
    'login',
    'signup',
    'logout'
  ]);

  /* =========================================================================
   * Theme Detection (Light / Dim / Lights-Out across RGB, sRGB & OKLCH)
   * ========================================================================= */

  function parseAlpha(raw) {
    if (raw == null || raw === '') return 1;
    const str = String(raw).trim();
    if (str.endsWith('%')) {
      const n = parseFloat(str.slice(0, -1));
      return Number.isFinite(n) ? n / 100 : 1;
    }
    const n = parseFloat(str);
    return Number.isFinite(n) ? n : 1;
  }

  function classifyRgb(r, g, b) {
    if (r > 200 && g > 200 && b > 200) return 'light';
    if (r <= 12 && g <= 12 && b <= 12) return 'lights-out';
    const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    if (luminance > 0.55) return 'light';
    if (luminance <= 0.05) return 'lights-out';
    return 'dim';
  }

  function parseThemeFromCssColor(bg) {
    if (!bg || typeof bg !== 'string') return null;
    const trimmed = bg.trim().toLowerCase();
    if (!trimmed || trimmed === 'transparent' || trimmed === 'none') return null;

    // rgb(r, g, b) / rgba(r, g, b, a) / rgb(r g b / a)
    const rgbMatch = trimmed.match(
      /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/
    );
    if (rgbMatch) {
      if (parseAlpha(rgbMatch[4]) <= 0.05) return null;
      return classifyRgb(
        parseFloat(rgbMatch[1]),
        parseFloat(rgbMatch[2]),
        parseFloat(rgbMatch[3])
      );
    }

    // color(srgb r g b [/ a])
    const srgbMatch = trimmed.match(
      /^color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/
    );
    if (srgbMatch) {
      if (parseAlpha(srgbMatch[4]) <= 0.05) return null;
      return classifyRgb(
        parseFloat(srgbMatch[1]) * 255,
        parseFloat(srgbMatch[2]) * 255,
        parseFloat(srgbMatch[3]) * 255
      );
    }

    // oklch(L C H [/ a]) — used by Tailwind v4 / modern XDS
    const oklchMatch = trimmed.match(
      /^oklch\(\s*([\d.]+%?)\s+([\d.]+|none)\s+([\d.]+|none)(?:\s*\/\s*([\d.]+%?))?\s*\)$/
    );
    if (oklchMatch) {
      if (parseAlpha(oklchMatch[4]) <= 0.05) return null;
      const rawL = oklchMatch[1];
      const lightness = rawL.endsWith('%') ? parseFloat(rawL) / 100 : parseFloat(rawL);
      if (!Number.isFinite(lightness)) return null;
      if (lightness > 0.78) return 'light';
      if (lightness <= 0.08) return 'lights-out';
      return 'dim';
    }

    return null;
  }

  function detectTheme() {
    const roots = [document.body, document.documentElement].filter(Boolean);
    let explicitDark = false;
    for (const root of roots) {
      const explicit = (
        root.getAttribute('data-theme') ||
        root.getAttribute('data-color-mode') ||
        ''
      ).toLowerCase();
      if (explicit === 'light') return 'light';
      if (explicit === 'dim') return 'dim';
      if (explicit === 'lights-out') return 'lights-out';
      if (explicit === 'dark') explicitDark = true;
    }

    const colorCandidates = [
      document.body,
      document.documentElement,
      document.querySelector('main'),
      document.querySelector('#react-root, #root')
    ].filter(Boolean);

    for (const node of colorCandidates) {
      const parsed = parseThemeFromCssColor(getComputedStyle(node).backgroundColor);
      if (parsed) return parsed;
    }

    if (explicitDark) return 'lights-out';

    for (const root of roots) {
      if (root.classList.contains('light')) return 'light';
      if (root.classList.contains('dark')) return 'lights-out';
    }

    const scheme = (getComputedStyle(document.documentElement).colorScheme || '').toLowerCase();
    if (scheme.includes('light') && !scheme.includes('dark')) return 'light';
    if (scheme.includes('dark') && !scheme.includes('light')) return 'lights-out';

    if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) {
      return 'light';
    }
    return 'lights-out';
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
      /\/dm_video_thumb\/(\d+)\//i,
      /\/tweet_video_thumb\/([A-Za-z0-9_-]+)/i,
      /\/ext_tw_video\/(\d+)\//i,
      /\/amplify_video\/(\d+)\//i,
      /\/dm_video\/(\d+)\//i,
      /\/tweet_video\/([A-Za-z0-9_-]+)/i,
      /\/fixtures\/video\/([A-Za-z0-9_-]+)\//i
    ];
    for (const rx of patterns) {
      const m = url.match(rx);
      if (m && m[1]) return m[1];
    }
    return null;
  }

  function isInsideEmbeddedFrame(el, rootContainer) {
    let cur = el && el.parentElement;
    while (cur && cur !== rootContainer) {
      if (cur.matches && cur.matches(EMBEDDED_TWEET_SELECTOR)) {
        return true;
      }
      if (cur.getAttribute && cur.getAttribute('role') === 'article') {
        return true;
      }
      // On live x-web timeline posts, div[role="article"] directly wraps its own <article role="none">.
      // Only treat an <article> as an embedded quote tweet if it is NOT that direct wrapper child.
      if (cur.tagName === 'ARTICLE') {
        const isOwnInnerArticle =
          cur.parentElement === rootContainer &&
          rootContainer.getAttribute &&
          rootContainer.getAttribute('role') === 'article';
        if (!isOwnInnerArticle) {
          return true;
        }
      }
      cur = cur.parentElement;
    }
    return false;
  }

  function pickBestVideoElement(videos) {
    if (!videos || videos.length === 0) return null;
    if (videos.length === 1) return videos[0];

    // Prefer actively playing video (e.g., in multi-video carousels)
    for (let i = 0; i < videos.length; i++) {
      const v = videos[i];
      if (v.paused === false && !v.ended) return v;
    }

    // Otherwise pick the video with the largest visible area in the viewport
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    let best = videos[0];
    let bestArea = -1;
    for (let i = 0; i < videos.length; i++) {
      const v = videos[i];
      if (typeof v.getBoundingClientRect !== 'function') continue;
      const r = v.getBoundingClientRect();
      const ix = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
      const iy = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
      const area = ix * iy;
      if (area > bestArea) {
        bestArea = area;
        best = v;
      }
    }
    return best;
  }

  function findVideoTarget(container) {
    if (!container || !container.querySelectorAll) return null;

    const pickFromScope = (allowEmbedded) => {
      const isAllowed = (node) => allowEmbedded || !isInsideEmbeddedFrame(node, container);

      const videos = Array.from(container.querySelectorAll('video')).filter(isAllowed);
      if (videos.length > 0) {
        const v = pickBestVideoElement(videos);
        const player = (v.closest && v.closest(VIDEO_CONTAINER_SELECTOR)) || v.parentElement || v;
        const posterImg =
          (player &&
            player.querySelector &&
            (player.querySelector('img[src*="_video_thumb/"]') ||
              player.querySelector('img[alt="Video thumbnail"]') ||
              player.querySelector('img'))) ||
          null;
        return { player, video: v, posterImg, inEmbedded: isInsideEmbeddedFrame(v, container) };
      }

      const players = Array.from(container.querySelectorAll(VIDEO_CONTAINER_SELECTOR)).filter(isAllowed);
      if (players.length > 0) {
        const p = players[0];
        const video = p.querySelector('video');
        const posterImg =
          p.querySelector('img[src*="_video_thumb/"]') ||
          p.querySelector('img[alt="Video thumbnail"]') ||
          p.querySelector('img');
        return { player: p, video, posterImg, inEmbedded: isInsideEmbeddedFrame(p, container) };
      }

      const thumbs = Array.from(
        container.querySelectorAll('img[src*="_video_thumb/"], img[alt="Video thumbnail"]')
      ).filter(isAllowed);
      if (thumbs.length > 0) {
        const img = thumbs[0];
        const player = (img.closest && img.closest(VIDEO_CONTAINER_SELECTOR)) || img.parentElement || img;
        return { player, video: null, posterImg: img, inEmbedded: isInsideEmbeddedFrame(img, container) };
      }

      const playIcons = Array.from(container.querySelectorAll('[data-icon="icon-player-play"]')).filter(isAllowed);
      if (playIcons.length > 0) {
        const icon = playIcons[0];
        const player = (icon.closest && icon.closest(VIDEO_CONTAINER_SELECTOR)) || icon.parentElement || icon;
        const posterImg =
          (player &&
            player.querySelector &&
            (player.querySelector('img[src*="_video_thumb/"]') ||
              player.querySelector('img[alt="Video thumbnail"]') ||
              player.querySelector('img'))) ||
          null;
        return { player, video: null, posterImg, inEmbedded: isInsideEmbeddedFrame(icon, container) };
      }

      return null;
    };

    return pickFromScope(false) || pickFromScope(true);
  }

  function hasVideoMedia(container) {
    return Boolean(findVideoTarget(container));
  }

  function extractStatusFromPath(rawPath) {
    if (!rawPath) return null;
    const m = String(rawPath).match(/\/([^/?#]+)\/status\/(\d+)/);
    if (!m) return null;
    return {
      author: m[1] && m[1] !== 'i' ? m[1] : '',
      tweetId: m[2] || ''
    };
  }

  function extractBackgroundImageUrl(node) {
    if (!node || node.nodeType !== 1) return '';
    const inlineBg = node.style && node.style.backgroundImage;
    const bg = inlineBg || (typeof getComputedStyle === 'function' ? getComputedStyle(node).backgroundImage : '');
    if (!bg || bg === 'none') return '';
    const m = bg.match(/url\(["']?([^"')]+)["']?\)/i);
    return m && m[1] ? m[1] : '';
  }

  function extractTweetMeta(article) {
    let author = 'x_user';
    let tweetId = (article && article.dataset && article.dataset.tweetId) || '';

    const applyStatus = (info) => {
      if (!info) return;
      if (author === 'x_user' && info.author) author = info.author;
      if (!tweetId && info.tweetId) tweetId = info.tweetId;
    };

    // 1. Status URL from container itself (new XDS UI uses data-href on role="link" or article)
    if (article && article.getAttribute) {
      applyStatus(extractStatusFromPath(article.getAttribute('data-href')));
    }

    // 2. Status links inside container (prefer non-embedded links first, supporting both href and data-href)
    const collectStatusLinks = (allowEmbedded) => {
      const links = article.querySelectorAll('a[href*="/status/"], [data-href*="/status/"]');
      for (let i = 0; i < links.length; i++) {
        const link = links[i];
        if (!allowEmbedded && isInsideEmbeddedFrame(link, article)) continue;
        const raw = link.getAttribute('href') || link.getAttribute('data-href') || '';
        const info = extractStatusFromPath(raw);
        if (info) {
          applyStatus(info);
          if (author !== 'x_user' && tweetId) return true;
        }
      }
      return false;
    };

    if (author === 'x_user' || !tweetId) {
      collectStatusLinks(false);
    }

    // 3. Fallback to window.location.pathname on post detail / video modal routes
    if (author === 'x_user' || !tweetId) {
      applyStatus(extractStatusFromPath(window.location && window.location.pathname));
    }

    // 4. Fallback to embedded status link if outer post had none
    if (author === 'x_user' || !tweetId) {
      collectStatusLinks(true);
    }

    // 5. Author handle fallbacks (legacy User-Name + new XDS @handle / profile link)
    if (author === 'x_user') {
      const userNameNode = article.querySelector('[data-testid="User-Name"]');
      if (userNameNode && !isInsideEmbeddedFrame(userNameNode, article)) {
        const handleMatch = userNameNode.textContent.match(/@([A-Za-z0-9_]+)/);
        if (handleMatch) author = handleMatch[1];
      }
    }

    if (author === 'x_user') {
      const spans = article.querySelectorAll('a, span');
      for (let i = 0; i < spans.length; i++) {
        const node = spans[i];
        if (isInsideEmbeddedFrame(node, article)) continue;
        const text = (node.textContent || '').trim();
        const m = text.match(/^@([A-Za-z0-9_]{1,15})$/);
        if (m) {
          author = m[1];
          break;
        }
      }
    }

    if (author === 'x_user') {
      const profileLinks = article.querySelectorAll('a[href^="/"], [role="link"][data-href^="/"]');
      for (let i = 0; i < profileLinks.length; i++) {
        const link = profileLinks[i];
        if (isInsideEmbeddedFrame(link, article)) continue;
        const raw = link.getAttribute('href') || link.getAttribute('data-href') || '';
        const m = raw.match(/^\/([A-Za-z0-9_]{1,15})(?:$|[?#])/);
        if (m && !RESERVED_HANDLE_PATHS.has(m[1].toLowerCase())) {
          author = m[1];
          break;
        }
      }
    }

    const target = findVideoTarget(article);
    const player = target ? target.player : null;
    const video = target ? target.video : null;
    const posterImg = target ? target.posterImg : null;
    const poster =
      (video && video.poster) ||
      (posterImg && posterImg.src) ||
      extractBackgroundImageUrl(player) ||
      (video && extractBackgroundImageUrl(video.parentElement)) ||
      '';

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
      (player && player.dataset && player.dataset.mediaId) ||
      (video && video.dataset && video.dataset.mediaId) ||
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
    if (!video) {
      if (meta.player && typeof meta.player.dispatchEvent === 'function') {
        meta.player.dispatchEvent(
          new CustomEvent('xvault:preload', { bubbles: true, detail: { mediaId: meta.mediaId } })
        );
      }
      return;
    }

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
   * Native Action Bar Button Injection (Dual-UI: New XDS/Tailwind + Legacy)
   * ========================================================================= */

  function lowestCommonAncestor(nodeA, nodeB, limit) {
    if (!nodeA || !nodeB) return limit || null;
    const ancestors = new Set();
    let cur = nodeA;
    while (cur) {
      ancestors.add(cur);
      if (cur === limit) break;
      cur = cur.parentElement;
    }
    cur = nodeB;
    while (cur) {
      if (ancestors.has(cur)) return cur;
      if (cur === limit) break;
      cur = cur.parentElement;
    }
    return limit || null;
  }

  function directChildContaining(parent, descendant) {
    if (!parent || !descendant) return null;
    let cur = descendant;
    while (cur && cur.parentElement !== parent) {
      cur = cur.parentElement;
    }
    return cur && cur.parentElement === parent ? cur : null;
  }

  function isVideoPlayerGroup(group) {
    if (!group || !group.getAttribute) return false;
    const label = (group.getAttribute('aria-label') || '').trim().toLowerCase();
    if (label === 'video' || label === 'embedded video') return true;
    return Boolean(group.querySelector && group.querySelector('video'));
  }

  function findActionBar(article) {
    if (!article || !article.querySelectorAll) return null;

    const groups = Array.from(article.querySelectorAll('[role="group"]')).filter(
      (g) => !isInsideEmbeddedFrame(g, article) && !isVideoPlayerGroup(g)
    );

    // 1. Highest priority: [role="group"] containing x-web [data-engagement-action] controls
    for (let i = groups.length - 1; i >= 0; i--) {
      const g = groups[i];
      const btn = g.querySelector(XDS_ACTION_SELECTOR);
      if (btn && !btn.closest('.xvault-action-slot')) {
        return g;
      }
    }

    // 2. Legacy priority: [role="group"] containing legacy data-testid engagement controls
    for (let i = groups.length - 1; i >= 0; i--) {
      const g = groups[i];
      const btn = g.querySelector(LEGACY_ACTION_SELECTOR);
      if (btn && !btn.closest('.xvault-action-slot')) {
        return g;
      }
    }

    // 3. Generic aria-label fallback on [role="group"]
    for (let i = groups.length - 1; i >= 0; i--) {
      const g = groups[i];
      const btn = g.querySelector(ACTION_BUTTON_SELECTOR);
      if (btn && !btn.closest('.xvault-action-slot')) {
        return g;
      }
    }

    // 4. Fallback: Action rows that omit role="group"
    const actionBtns = Array.from(article.querySelectorAll(ACTION_BUTTON_SELECTOR)).filter(
      (btn) => !isInsideEmbeddedFrame(btn, article) && !btn.closest('.xvault-action-slot')
    );
    if (actionBtns.length >= 2) {
      const lca = lowestCommonAncestor(actionBtns[0], actionBtns[actionBtns.length - 1], article);
      if (lca && lca !== article && !lca.querySelector('video')) {
        return lca;
      }
    }

    return null;
  }

  function detectActionBarUI(actionBar, article) {
    const isXds =
      (actionBar && actionBar.querySelector(XDS_ACTION_SELECTOR)) ||
      (actionBar && actionBar.querySelector('.x-engagement-button, .x-engagement-pill')) ||
      (article && article.getAttribute && article.getAttribute('role') === 'article') ||
      (article && article.matches && article.matches('article[class*="group/post"]')) ||
      (article && article.querySelector && article.querySelector('[data-slot]')) ||
      (article && article.matches && !article.matches('article[data-testid="tweet"]'));

    if (!isXds) return 'legacy';

    // Focal /status/<id> posts on x-web use taller 40px (h-10) engagement pills
    const hasTallPill =
      actionBar &&
      Array.from(actionBar.querySelectorAll('.x-engagement-pill')).some(
        (pill) => pill.classList && pill.classList.contains('h-10')
      );
    return hasTallPill ? 'xds-focal' : 'xds';
  }

  function createDownloadSlot(article, uiMode = 'xds') {
    const btn = el(
      'button',
      {
        type: 'button',
        className: 'xvault-download-btn',
        'aria-label': 'Download video with X-Vault',
        'aria-expanded': 'false',
        title: 'Download video (X-Vault)',
        'data-testid': 'xvault-download-button',
        'data-navigation-stop': '',
        'data-theme': currentTheme,
        'data-ui': uiMode
      },
      [createDownloadSvg()]
    );

    const stopNav = (e) => {
      e.stopPropagation();
    };
    btn.addEventListener('pointerdown', stopNav);
    btn.addEventListener('mousedown', stopNav);
    btn.addEventListener('mouseup', stopNav);

    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openPopoverForTweet(article, btn);
    });

    btn.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.stopPropagation();
      }
    });

    return el(
      'div',
      {
        className: 'xvault-action-slot',
        'data-ui': uiMode,
        'data-xvault-slot': '1',
        'data-navigation-stop': ''
      },
      [btn]
    );
  }

  function insertDownloadSlot(actionBar, slot, uiMode = 'xds') {
    const bookmarkEl = actionBar.querySelector(BOOKMARK_BUTTON_SELECTOR);
    const shareEl = actionBar.querySelector(SHARE_BUTTON_SELECTOR);

    if (uiMode === 'xds' || uiMode === 'xds-focal') {
      // On x-web timeline posts, Bookmark & Share sit in a dedicated right-hand flex cluster
      // (div.flex.shrink-0.items-center). Append at the end of that cluster so React's sibling
      // reconciliation and @max-[290px]:[&>:not(:last-child)]:flex-auto stay intact.
      if (bookmarkEl && shareEl) {
        const cluster = lowestCommonAncestor(bookmarkEl, shareEl, actionBar);
        if (cluster && cluster !== actionBar) {
          cluster.appendChild(slot);
          return;
        }
      }

      // On x-web focal /status/<id> posts, Bookmark is a flex-1 column and Share is a direct
      // child button at the end of actionBar. Append right after Share (end of actionBar) so
      // it sits flush next to Share and remains :last-child.
      if (shareEl) {
        const shareChild = directChildContaining(actionBar, shareEl);
        if (shareChild && shareChild.parentElement === actionBar) {
          actionBar.insertBefore(slot, shareChild.nextSibling);
          return;
        }
      }

      actionBar.appendChild(slot);
      return;
    }

    // Legacy x.com layout: insert directly after Bookmark (before Share)
    if (bookmarkEl && shareEl) {
      const cluster = lowestCommonAncestor(bookmarkEl, shareEl, actionBar) || actionBar;
      const bookmarkChild = directChildContaining(cluster, bookmarkEl);
      if (bookmarkChild && bookmarkChild.parentElement === cluster) {
        cluster.insertBefore(slot, bookmarkChild.nextSibling);
        return;
      }
    }

    if (bookmarkEl) {
      const bookmarkChild = directChildContaining(actionBar, bookmarkEl);
      if (bookmarkChild && bookmarkChild.parentElement === actionBar) {
        actionBar.insertBefore(slot, bookmarkChild.nextSibling);
        return;
      }
    }

    if (shareEl) {
      const shareChild = directChildContaining(actionBar, shareEl);
      if (shareChild && shareChild.parentElement === actionBar) {
        actionBar.insertBefore(slot, shareChild);
        return;
      }
    }

    actionBar.appendChild(slot);
  }

  function findPostContainer(node) {
    if (!node) return null;
    const startEl = node.nodeType === 1 ? node : node.parentElement;
    if (!startEl || !startEl.closest) return null;

    // 1. Live x-web timeline/reply wrapper: <div role="article" data-href="/.../status/...">
    //    which wraps <article role="none">. Prefer the outer role="article" wrapper when it
    //    directly owns the post (and has an action bar).
    const roleArticle = startEl.closest('[role="article"]');
    if (roleArticle && roleArticle.tagName !== 'ARTICLE') {
      const outerRoleArticle =
        roleArticle.parentElement && roleArticle.parentElement.closest('[role="article"]');
      if (outerRoleArticle && !findActionBar(roleArticle)) {
        return outerRoleArticle;
      }
      if (findActionBar(roleArticle)) {
        return roleArticle;
      }
    }

    // 2. Semantic <article> post (focal /status/<id> posts on x-web + legacy article[data-testid="tweet"])
    const article = startEl.closest('article');
    if (article) {
      // If this <article role="none"> is wrapped by a div[role="article"], use that outer wrapper
      const parentRoleArticle =
        article.parentElement &&
        article.parentElement.getAttribute &&
        article.parentElement.getAttribute('role') === 'article'
          ? article.parentElement
          : null;
      if (parentRoleArticle) {
        return parentRoleArticle;
      }
      const outerArticle = article.parentElement && article.parentElement.closest('article, [role="article"]');
      if (outerArticle && !findActionBar(article)) {
        return outerArticle;
      }
      return article;
    }

    // 3. Non-<article> post cards, media dialogs ([role="dialog"]), or immersive video feed wrappers
    let cur = startEl;
    let depth = 0;
    while (
      cur &&
      depth < 20 &&
      cur !== document.body &&
      cur !== document.documentElement &&
      !(cur.matches && cur.matches('main, [role="main"], section, #react-root, #root'))
    ) {
      if (cur.matches && cur.matches('[role="dialog"], [aria-modal="true"]')) {
        if (findActionBar(cur) && hasVideoMedia(cur)) return cur;
        return null;
      }
      if (cur.querySelector && cur.querySelector('article, [role="article"]')) {
        return null;
      }
      if (findActionBar(cur) && hasVideoMedia(cur)) {
        const likes = cur.querySelectorAll(LIKE_BUTTON_SELECTOR);
        if (likes.length <= 1) {
          return cur;
        }
        return null;
      }
      cur = cur.parentElement;
      depth++;
    }

    return null;
  }

  function processTweetArticle(article) {
    if (!article || article.nodeType !== 1) return;
    if (!hasVideoMedia(article)) return;

    const actionBar = findActionBar(article);
    if (!actionBar) return;

    if (actionBar.querySelector('.xvault-action-slot')) {
      article.dataset.xvaultInjected = '1';
      return;
    }

    const uiMode = detectActionBarUI(actionBar, article);
    const slot = createDownloadSlot(article, uiMode);
    insertDownloadSlot(actionBar, slot, uiMode);

    article.dataset.xvaultInjected = '1';
  }

  /* =========================================================================
   * Performant Batched MutationObserver (with Hydration Recovery & SPA Nav)
   * ========================================================================= */

  const pendingTweets = new Set();
  let flushScheduled = false;
  let lastObservedHref = (window.location && window.location.href) || '';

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

  function scanDocumentForPosts() {
    document.querySelectorAll('[role="article"], article').forEach((postEl) => {
      const container = findPostContainer(postEl);
      if (container) processTweetArticle(container);
    });
    document.querySelectorAll(VIDEO_MEDIA_SELECTOR).forEach((mediaEl) => {
      const container = findPostContainer(mediaEl);
      if (container) processTweetArticle(container);
    });
  }

  function queueTweetsFromNode(node) {
    if (!node || node.nodeType !== 1) return;
    const elNode = node;

    if (
      elNode.id === 'xvault-popover-host' ||
      (elNode.classList &&
        (elNode.classList.contains('xvault-action-slot') ||
          elNode.classList.contains('xvault-download-btn')))
    ) {
      return;
    }

    if (elNode.matches) {
      if (elNode.matches('[role="article"], article, [role="dialog"], [aria-modal="true"]')) {
        const container = findPostContainer(elNode) || elNode;
        pendingTweets.add(container);
      } else if (
        elNode.matches(`${VIDEO_MEDIA_SELECTOR}, [data-engagement-action], [role="group"]`)
      ) {
        const parentPost = findPostContainer(elNode);
        if (parentPost) pendingTweets.add(parentPost);
      }
    }

    if (elNode.querySelectorAll) {
      const articles = elNode.querySelectorAll('[role="article"], article');
      for (let i = 0; i < articles.length; i++) {
        const container = findPostContainer(articles[i]);
        if (container) pendingTweets.add(container);
      }

      const mediaNodes = elNode.querySelectorAll(VIDEO_MEDIA_SELECTOR);
      for (let i = 0; i < mediaNodes.length; i++) {
        const parentPost = findPostContainer(mediaNodes[i]);
        if (parentPost) pendingTweets.add(parentPost);
      }

      // Catch late-hydrating action bars / engagement buttons appended inside an existing post
      if (
        articles.length === 0 &&
        elNode.querySelector('[data-engagement-action], [role="group"]')
      ) {
        const parentPost = findPostContainer(elNode);
        if (parentPost) pendingTweets.add(parentPost);
      }
    }
  }

  function initObservers() {
    scanDocumentForPosts();

    const domObserver = new MutationObserver((mutations) => {
      const currentHref = (window.location && window.location.href) || '';
      if (currentHref && currentHref !== lastObservedHref) {
        lastObservedHref = currentHref;
        if (popoverState.isOpen) closePopover();
        syncThemeAcrossUI();
      }

      for (let i = 0; i < mutations.length; i++) {
        const m = mutations[i];
        const added = m.addedNodes;
        for (let j = 0; j < added.length; j++) {
          queueTweetsFromNode(added[j]);
        }
        // Recover cleanly if React/TanStack hydration removes an injected download button
        const removed = m.removedNodes;
        for (let j = 0; j < removed.length; j++) {
          const rn = removed[j];
          if (
            rn &&
            rn.nodeType === 1 &&
            ((rn.classList && rn.classList.contains('xvault-action-slot')) ||
              (rn.querySelector && rn.querySelector('.xvault-action-slot')))
          ) {
            const hostPost = findPostContainer(m.target);
            if (hostPost) pendingTweets.add(hostPost);
          }
        }
      }
      if (popoverState.isOpen && popoverState.anchorBtn && !document.contains(popoverState.anchorBtn)) {
        closePopover();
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
    themeObserver.observe(document.body, {
      attributes: true,
      attributeFilter: ['style', 'class', 'data-theme', 'data-color-mode']
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['style', 'class', 'data-theme', 'data-color-mode']
    });

    if (window.matchMedia) {
      const mql = window.matchMedia('(prefers-color-scheme: dark)');
      if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', syncThemeAcrossUI);
      }
    }

    window.addEventListener('popstate', () => {
      if (popoverState.isOpen) closePopover();
      requestAnimationFrame(() => {
        syncThemeAcrossUI();
        scanDocumentForPosts();
      });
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

  // Expose read-only DOM/theme helpers for automated testing & local test harness
  window.XVaultContent = {
    parseThemeFromCssColor,
    detectTheme,
    extractMediaIdFromUrl,
    extractStatusFromPath,
    findVideoTarget,
    findActionBar,
    detectActionBarUI,
    insertDownloadSlot,
    findPostContainer,
    extractTweetMeta,
    processTweetArticle,
    scanDocumentForPosts
  };

  if (document.body) {
    initObservers();
  } else {
    document.addEventListener('DOMContentLoaded', initObservers, { once: true });
  }
})();
