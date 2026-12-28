/**
 * X-Vault Background Script (Firefox Manifest V3 Event Page)
 * Passively intercepts video.twimg.com media streams, parses HLS master/variant playlists,
 * maintains a bounded per-tab LRU cache, remuxes HLS streams to standard MP4 locally,
 * and manages downloads & history.
 */
(function (root) {
  'use strict';

  const api = typeof browser !== 'undefined' ? browser : chrome;
  const { TabMediaCache } = root.XVaultLRU;
  const { buildFilename, DEFAULT_TEMPLATE } = root.XVaultFilename;
  const {
    parseM3U8,
    parseMediaPlaylist,
    parseDimensionsFromUrl,
    formatResolutionLabel,
    estimateSizeBytes
  } = root.XVaultM3U8;
  const { remuxHLS } = root.XVaultRemuxer;

  const MAX_HISTORY = 10;
  const FETCH_BATCH_SIZE = 6;

  const DEFAULT_SETTINGS = {
    filenameTemplate: DEFAULT_TEMPLATE,
    autoSelectHighest: true
  };

  // Bounded sliding LRU cache per tab
  const mediaCache = new TabMediaCache({ maxTabs: 30, maxItemsPerTab: 40 });
  const inFlightPlaylists = new Set();
  const activeBlobUrls = new Map(); // downloadId -> blobUrl

  /* =========================================================================
   * Media ID & URL Classification
   * ========================================================================= */

  function extractMediaId(url) {
    if (!url) return null;
    const patterns = [
      /\/ext_tw_video\/(\d+)\//i,
      /\/amplify_video\/(\d+)\//i,
      /\/dm_video\/(\d+)\//i,
      /\/tweet_video\/([A-Za-z0-9_-]+)(?:\.mp4)?/i,
      /\/ext_tw_video_thumb\/(\d+)\//i,
      /\/amplify_video_thumb\/(\d+)\//i,
      /\/dm_video_thumb\/(\d+)\//i,
      /\/tweet_video_thumb\/([A-Za-z0-9_-]+)/i,
      /\/fixtures\/video\/([A-Za-z0-9_-]+)\//i
    ];
    for (const rx of patterns) {
      const m = url.match(rx);
      if (m && m[1]) return m[1];
    }
    return null;
  }

  function classifyMediaUrl(url, contentType = '') {
    const cleanPath = (url || '').split('?')[0].toLowerCase();
    const ct = (contentType || '').toLowerCase();

    if (
      cleanPath.endsWith('.m3u8') ||
      ct.includes('application/vnd.apple.mpegurl') ||
      ct.includes('application/x-mpegurl')
    ) {
      return 'm3u8';
    }

    // Ignore segmented fMP4 chunks or init segments; only treat progressive .mp4 as direct
    if (cleanPath.endsWith('.m4s') || cleanPath.endsWith('.ts') || /\/init\.mp4$/i.test(cleanPath)) {
      return 'segment';
    }

    if (cleanPath.endsWith('.mp4') || ct.includes('video/mp4')) {
      return 'mp4';
    }

    return 'other';
  }

  function mergeVariantList(existingVariants, newVariants) {
    const byUrl = new Map();
    for (const v of existingVariants || []) {
      byUrl.set(v.url, { ...v });
    }
    for (const v of newVariants || []) {
      const prev = byUrl.get(v.url);
      if (prev) {
        byUrl.set(v.url, {
          ...prev,
          ...v,
          estimatedBytes: v.estimatedBytes || prev.estimatedBytes || 0,
          exactBytes: v.exactBytes || prev.exactBytes || 0,
          duration: v.duration || prev.duration || 0,
          audioUrl: v.audioUrl || prev.audioUrl || null
        });
      } else {
        byUrl.set(v.url, { ...v });
      }
    }
    const merged = Array.from(byUrl.values());
    merged.sort((a, b) => {
      const aPixels = (a.width || 0) * (a.height || 0);
      const bPixels = (b.width || 0) * (b.height || 0);
      if (bPixels !== aPixels) return bPixels - aPixels;
      if ((b.bandwidth || 0) !== (a.bandwidth || 0)) return (b.bandwidth || 0) - (a.bandwidth || 0);
      // Prefer progressive MP4 at identical resolution/bitrate
      if (a.type !== b.type) return a.type === 'mp4' ? -1 : 1;
      return 0;
    });
    return merged;
  }

  function notifyTabStreamsUpdated(tabId, mediaId, record) {
    if (tabId == null || tabId < 0) return;
    try {
      const p = api.tabs.sendMessage(tabId, {
        type: 'XVAULT_STREAMS_UPDATED',
        mediaId,
        media: record
      });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch {
      // Tab may not have content script injected yet
    }
  }

  function recordDirectMp4(tabId, url, exactBytes = 0) {
    const mediaId = extractMediaId(url) || `mp4_${url.split('?')[0].slice(-24)}`;
    const dims = parseDimensionsFromUrl(url);
    const resolution = dims.width && dims.height ? `${dims.width}x${dims.height}` : '';
    const variant = {
      id: `mp4_${resolution || 'direct'}`,
      type: 'mp4',
      url,
      audioUrl: null,
      width: dims.width,
      height: dims.height,
      resolution,
      label: formatResolutionLabel(dims.width, dims.height),
      bandwidth: 0,
      codecs: 'avc1',
      exactBytes: exactBytes || 0,
      estimatedBytes: exactBytes || 0,
      duration: 0
    };

    const updated = mediaCache.upsertMedia(tabId, mediaId, (existing) => {
      const base = existing || {
        mediaId,
        tabId,
        masterUrl: null,
        duration: 0,
        updatedAt: Date.now(),
        variants: []
      };
      return {
        ...base,
        updatedAt: Date.now(),
        variants: mergeVariantList(base.variants, [variant])
      };
    });

    notifyTabStreamsUpdated(tabId, mediaId, updated);
    return updated;
  }

  async function processM3u8Url(tabId, url) {
    const key = `${tabId}:${url}`;
    if (inFlightPlaylists.has(key)) return;
    inFlightPlaylists.add(key);

    try {
      const response = await fetch(url, { credentials: 'omit' });
      if (!response.ok) return;
      const text = await response.text();
      if (!text || !text.includes('#EXTM3U')) return;

      const mediaId = extractMediaId(url) || `hls_${url.split('?')[0].slice(-24)}`;
      const parsed = parseM3U8(text, url);

      if (parsed.isMaster) {
        let duration = 0;
        // Fetch one variant playlist lightly to determine duration for accurate file size estimates
        if (parsed.variants.length > 0) {
          try {
            const probeRes = await fetch(parsed.variants[0].url, { credentials: 'omit' });
            if (probeRes.ok) {
              const probeText = await probeRes.text();
              const probeParsed = parseMediaPlaylist(probeText, parsed.variants[0].url);
              duration = probeParsed.totalDuration || 0;
            }
          } catch {
            // Non-fatal: content script video.duration can still estimate size
          }
        }

        const enriched = parsed.variants.map((v) => ({
          ...v,
          duration,
          estimatedBytes: estimateSizeBytes(v.averageBandwidth || v.bandwidth, duration)
        }));

        const updated = mediaCache.upsertMedia(tabId, mediaId, (existing) => {
          const base = existing || {
            mediaId,
            tabId,
            masterUrl: url,
            duration,
            updatedAt: Date.now(),
            variants: []
          };
          return {
            ...base,
            masterUrl: url,
            duration: duration || base.duration || 0,
            updatedAt: Date.now(),
            variants: mergeVariantList(base.variants, enriched)
          };
        });

        notifyTabStreamsUpdated(tabId, mediaId, updated);
      } else if (parsed.segments.length > 0 && !parsed.encrypted) {
        // Standalone media playlist (e.g., if master wasn't intercepted yet)
        const dims = parseDimensionsFromUrl(url);
        const resolution = dims.width && dims.height ? `${dims.width}x${dims.height}` : '';
        const variant = {
          id: `hls_single_${resolution || 'auto'}`,
          type: 'hls',
          url,
          audioUrl: null,
          width: dims.width,
          height: dims.height,
          resolution,
          label: formatResolutionLabel(dims.width, dims.height),
          bandwidth: 0,
          codecs: '',
          estimatedBytes: 0,
          duration: parsed.totalDuration || 0
        };

        const updated = mediaCache.upsertMedia(tabId, mediaId, (existing) => {
          const base = existing || {
            mediaId,
            tabId,
            masterUrl: null,
            duration: parsed.totalDuration || 0,
            updatedAt: Date.now(),
            variants: []
          };
          return {
            ...base,
            duration: parsed.totalDuration || base.duration || 0,
            updatedAt: Date.now(),
            variants: mergeVariantList(base.variants, [variant])
          };
        });

        notifyTabStreamsUpdated(tabId, mediaId, updated);
      }
    } catch {
      // Ignore transient network errors during passive monitoring
    } finally {
      inFlightPlaylists.delete(key);
    }
  }

  /* =========================================================================
   * webRequest Passive Interception
   * ========================================================================= */

  function handleBeforeRequest(details) {
    if (details.tabId == null || details.tabId < 0) return;
    // Ignore fetches triggered by our own extension background script
    if (details.originUrl && details.originUrl.startsWith('moz-extension://')) return;

    const kind = classifyMediaUrl(details.url);
    if (kind === 'mp4') {
      recordDirectMp4(details.tabId, details.url, 0);
    } else if (kind === 'm3u8') {
      processM3u8Url(details.tabId, details.url);
    }
  }

  function handleHeadersReceived(details) {
    if (details.tabId == null || details.tabId < 0) return;
    if (details.originUrl && details.originUrl.startsWith('moz-extension://')) return;

    let contentType = '';
    let contentLength = 0;
    if (Array.isArray(details.responseHeaders)) {
      for (const h of details.responseHeaders) {
        const name = (h.name || '').toLowerCase();
        if (name === 'content-type') contentType = h.value || '';
        if (name === 'content-length') contentLength = parseInt(h.value, 10) || 0;
      }
    }

    const kind = classifyMediaUrl(details.url, contentType);
    if (kind === 'mp4') {
      recordDirectMp4(details.tabId, details.url, contentLength);
    } else if (kind === 'm3u8') {
      processM3u8Url(details.tabId, details.url);
    }
  }

  if (api && api.webRequest) {
    const filter = { urls: ['*://video.twimg.com/*'] };
    api.webRequest.onBeforeRequest.addListener(handleBeforeRequest, filter);
    api.webRequest.onHeadersReceived.addListener(handleHeadersReceived, filter, ['responseHeaders']);
  }

  if (api && api.tabs && api.tabs.onRemoved) {
    api.tabs.onRemoved.addListener((tabId) => {
      mediaCache.removeTab(tabId);
    });
  }

  if (api && api.downloads && api.downloads.onChanged) {
    api.downloads.onChanged.addListener((delta) => {
      if (delta.state && (delta.state.current === 'complete' || delta.state.current === 'interrupted')) {
        const blobUrl = activeBlobUrls.get(delta.id);
        if (blobUrl) {
          URL.revokeObjectURL(blobUrl);
          activeBlobUrls.delete(delta.id);
        }
      }
    });
  }

  /* =========================================================================
   * Settings & Download History (browser.storage.local)
   * ========================================================================= */

  async function getSettings() {
    if (!api || !api.storage || !api.storage.local) return { ...DEFAULT_SETTINGS };
    const stored = await api.storage.local.get('settings');
    return { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
  }

  async function saveSettings(partial) {
    const current = await getSettings();
    const next = { ...current, ...partial };
    if (api && api.storage && api.storage.local) {
      await api.storage.local.set({ settings: next });
    }
    return next;
  }

  async function getHistory() {
    if (!api || !api.storage || !api.storage.local) return [];
    const stored = await api.storage.local.get('downloadHistory');
    return Array.isArray(stored.downloadHistory) ? stored.downloadHistory : [];
  }

  async function pushHistoryItem(item) {
    const list = await getHistory();
    const next = [item, ...list].slice(0, MAX_HISTORY);
    if (api && api.storage && api.storage.local) {
      await api.storage.local.set({ downloadHistory: next });
    }
    return next;
  }

  /* =========================================================================
   * Parallel Batched Segment Fetch & Client-Side Remuxing
   * ========================================================================= */

  function sendProgress(tabId, payload) {
    if (tabId == null || tabId < 0 || !api || !api.tabs) return;
    try {
      const p = api.tabs.sendMessage(tabId, {
        type: 'XVAULT_DOWNLOAD_PROGRESS',
        ...payload
      });
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch {
      // Ignore if tab closed
    }
  }

  async function fetchSegmentBytes(uri, byteRange) {
    const headers = {};
    if (byteRange) {
      const parts = byteRange.split('@');
      const length = parseInt(parts[0], 10);
      const offset = parseInt(parts[1], 10) || 0;
      if (Number.isFinite(length) && length > 0) {
        headers.Range = `bytes=${offset}-${offset + length - 1}`;
      }
    }
    const res = await fetch(uri, { headers, credentials: 'omit' });
    if (!res.ok) {
      throw new Error(`Segment fetch failed (${res.status}): ${uri}`);
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  async function fetchSegmentsInBatches(segments, onSegmentComplete) {
    const results = new Array(segments.length);
    let cursor = 0;

    async function worker() {
      while (cursor < segments.length) {
        const idx = cursor++;
        const seg = segments[idx];
        results[idx] = await fetchSegmentBytes(seg.uri, seg.byteRange);
        if (onSegmentComplete) onSegmentComplete();
      }
    }

    const workers = [];
    const count = Math.min(FETCH_BATCH_SIZE, Math.max(1, segments.length));
    for (let i = 0; i < count; i++) workers.push(worker());
    await Promise.all(workers);
    return results;
  }

  async function downloadHLSVariant(variant, meta, tabId, downloadKey, filename) {
    sendProgress(tabId, {
      downloadKey,
      phase: 'fetching',
      percent: 2,
      message: 'Parsing HLS playlist...'
    });

    const videoPlaylistRes = await fetch(variant.url, { credentials: 'omit' });
    if (!videoPlaylistRes.ok) {
      throw new Error(`Failed to fetch video playlist (${videoPlaylistRes.status})`);
    }
    const videoPlaylist = parseMediaPlaylist(await videoPlaylistRes.text(), variant.url);
    if (videoPlaylist.encrypted) {
      throw new Error(`Encrypted HLS stream (${videoPlaylist.encryptionMethod}) is not supported.`);
    }
    if (videoPlaylist.segments.length === 0) {
      throw new Error('HLS playlist contains no media segments.');
    }

    let audioPlaylist = null;
    if (variant.audioUrl) {
      const audioRes = await fetch(variant.audioUrl, { credentials: 'omit' });
      if (audioRes.ok) {
        const parsedAudio = parseMediaPlaylist(await audioRes.text(), variant.audioUrl);
        if (!parsedAudio.encrypted && parsedAudio.segments.length > 0) {
          audioPlaylist = parsedAudio;
        }
      }
    }

    const totalItems =
      videoPlaylist.segments.length +
      (videoPlaylist.initSegment ? 1 : 0) +
      (audioPlaylist ? audioPlaylist.segments.length + (audioPlaylist.initSegment ? 1 : 0) : 0);

    let completed = 0;
    const reportFetchProgress = () => {
      completed++;
      const pct = Math.min(82, Math.round((completed / totalItems) * 80) + 2);
      sendProgress(tabId, {
        downloadKey,
        phase: 'fetching',
        completed,
        total: totalItems,
        percent: pct,
        message: `Fetching segments (${completed}/${totalItems})...`
      });
    };

    const [videoInit, videoSegments, audioInit, audioSegments] = await Promise.all([
      videoPlaylist.initSegment
        ? fetchSegmentBytes(videoPlaylist.initSegment.uri, videoPlaylist.initSegment.byteRange).then((b) => {
            reportFetchProgress();
            return b;
          })
        : Promise.resolve(null),
      fetchSegmentsInBatches(videoPlaylist.segments, reportFetchProgress),
      audioPlaylist && audioPlaylist.initSegment
        ? fetchSegmentBytes(audioPlaylist.initSegment.uri, audioPlaylist.initSegment.byteRange).then((b) => {
            reportFetchProgress();
            return b;
          })
        : Promise.resolve(null),
      audioPlaylist
        ? fetchSegmentsInBatches(audioPlaylist.segments, reportFetchProgress)
        : Promise.resolve([])
    ]);

    sendProgress(tabId, {
      downloadKey,
      phase: 'remuxing',
      percent: 88,
      message: 'Remuxing into MP4...'
    });

    const mp4Bytes = remuxHLS({
      container: videoPlaylist.container,
      videoInit,
      videoSegments,
      audioInit,
      audioSegments
    });

    sendProgress(tabId, {
      downloadKey,
      phase: 'saving',
      percent: 96,
      message: 'Starting browser download...'
    });

    const blob = new Blob([mp4Bytes], { type: 'video/mp4' });
    const blobUrl = URL.createObjectURL(blob);

    const downloadId = await api.downloads.download({
      url: blobUrl,
      filename,
      saveAs: false
    });
    activeBlobUrls.set(downloadId, blobUrl);
    // Safety cleanup fallback in case onChanged misses completion
    setTimeout(() => {
      if (activeBlobUrls.has(downloadId)) {
        URL.revokeObjectURL(blobUrl);
        activeBlobUrls.delete(downloadId);
      }
    }, 5 * 60 * 1000);

    return { downloadId, sizeBytes: mp4Bytes.byteLength };
  }

  async function handleDownloadRequest(msg, senderTabId) {
    const { variant, meta = {}, downloadKey } = msg;
    if (!variant || !variant.url) {
      throw new Error('Missing media variant URL');
    }

    const settings = await getSettings();
    const resToken = variant.resolution || (variant.label ? variant.label.replace(/\s+/g, '') : 'video');
    const filename = buildFilename({
      author: meta.author,
      tweetId: meta.tweetId,
      resolution: resToken,
      template: settings.filenameTemplate
    });

    let result;
    if (variant.type === 'mp4') {
      sendProgress(senderTabId, {
        downloadKey,
        phase: 'saving',
        percent: 50,
        message: 'Starting direct MP4 download...'
      });
      const downloadId = await api.downloads.download({
        url: variant.url,
        filename,
        saveAs: false
      });
      result = { downloadId, sizeBytes: variant.exactBytes || variant.estimatedBytes || 0 };
    } else {
      result = await downloadHLSVariant(variant, meta, senderTabId, downloadKey, filename);
    }

    const historyEntry = {
      id: `${Date.now()}_${result.downloadId}`,
      downloadId: result.downloadId,
      filename,
      author: meta.author || 'unknown',
      tweetId: meta.tweetId || '',
      resolution: variant.label || variant.resolution || 'MP4',
      thumbnail: meta.poster || '',
      sizeBytes: result.sizeBytes || 0,
      timestamp: Date.now()
    };
    await pushHistoryItem(historyEntry);

    sendProgress(senderTabId, {
      downloadKey,
      phase: 'done',
      percent: 100,
      message: `Saved ${filename}`
    });

    return { ok: true, filename, ...result };
  }

  /* =========================================================================
   * Stream Resolution Querying for Content Script
   * ========================================================================= */

  function enrichWithDuration(media, fallbackDuration) {
    if (!media) return null;
    const dur = media.duration || fallbackDuration || 0;
    return {
      ...media,
      duration: dur,
      variants: (media.variants || []).map((v) => ({
        ...v,
        duration: v.duration || dur,
        estimatedBytes:
          v.exactBytes ||
          v.estimatedBytes ||
          estimateSizeBytes(v.averageBandwidth || v.bandwidth, v.duration || dur)
      }))
    };
  }

  function resolveStreamsForQuery(tabId, query = {}) {
    const { mediaId, posterUrl, directMp4Url, duration = 0, allowFallback = false } = query;
    const candidateId = mediaId || extractMediaId(posterUrl) || extractMediaId(directMp4Url);

    if (directMp4Url && classifyMediaUrl(directMp4Url) === 'mp4') {
      recordDirectMp4(tabId, directMp4Url, 0);
    }

    if (candidateId) {
      const exact = mediaCache.getMedia(tabId, candidateId);
      if (exact && exact.variants.length > 0) {
        return enrichWithDuration(exact, duration);
      }
      // Do not serve another tweet's stream when this tweet's own mediaId is known
      if (!allowFallback) {
        return null;
      }
    }

    // Fallback when no mediaId could be extracted from the DOM
    const allInTab = mediaCache.listTabMedia(tabId);
    if (allInTab.length > 0) {
      return enrichWithDuration(allInTab[0], duration);
    }

    return null;
  }

  /* =========================================================================
   * Runtime Message Router
   * ========================================================================= */

  if (api && api.runtime && api.runtime.onMessage) {
    api.runtime.onMessage.addListener((msg, sender) => {
      if (!msg || typeof msg !== 'object') return undefined;
      const tabId = sender && sender.tab ? sender.tab.id : msg.tabId ?? -1;

      switch (msg.type) {
        case 'XVAULT_GET_STREAMS': {
          return Promise.all([
            Promise.resolve(resolveStreamsForQuery(tabId, msg)),
            getSettings()
          ]).then(([media, settings]) => ({
            ok: true,
            media,
            settings
          }));
        }

        case 'XVAULT_REGISTER_DIRECT_MEDIA': {
          if (msg.url) {
            const kind = classifyMediaUrl(msg.url);
            if (kind === 'mp4') {
              return Promise.resolve({ ok: true, media: recordDirectMp4(tabId, msg.url, 0) });
            }
            if (kind === 'm3u8') {
              return processM3u8Url(tabId, msg.url).then(() => ({
                ok: true,
                media: resolveStreamsForQuery(tabId, { mediaId: extractMediaId(msg.url) })
              }));
            }
          }
          return Promise.resolve({ ok: false });
        }

        case 'XVAULT_DOWNLOAD': {
          return handleDownloadRequest(msg, tabId).catch((err) => {
            sendProgress(tabId, {
              downloadKey: msg.downloadKey,
              phase: 'error',
              percent: 0,
              message: err && err.message ? err.message : 'Download failed'
            });
            return { ok: false, error: err && err.message ? err.message : String(err) };
          });
        }

        case 'XVAULT_GET_SETTINGS': {
          return getSettings().then((settings) => ({ ok: true, settings }));
        }

        case 'XVAULT_SAVE_SETTINGS': {
          return saveSettings(msg.settings || {}).then((settings) => ({ ok: true, settings }));
        }

        case 'XVAULT_GET_HISTORY': {
          return Promise.all([getHistory(), getSettings()]).then(([history, settings]) => ({
            ok: true,
            history,
            settings
          }));
        }

        case 'XVAULT_CLEAR_HISTORY': {
          return api.storage.local
            .set({ downloadHistory: [] })
            .then(() => ({ ok: true }));
        }

        case 'XVAULT_SHOW_DOWNLOAD': {
          if (msg.downloadId != null && api.downloads && api.downloads.show) {
            return Promise.resolve(api.downloads.show(msg.downloadId)).then(
              () => ({ ok: true }),
              (err) => ({ ok: false, error: err ? err.message : 'Could not open folder' })
            );
          }
          return Promise.resolve({ ok: false, error: 'Download ID unavailable' });
        }

        default:
          return undefined;
      }
    });
  }

  // Expose internals for unit testing / local test harness
  root.XVaultBackground = {
    mediaCache,
    extractMediaId,
    classifyMediaUrl,
    recordDirectMp4,
    processM3u8Url,
    resolveStreamsForQuery,
    downloadHLSVariant,
    handleDownloadRequest,
    getSettings,
    saveSettings,
    getHistory
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
