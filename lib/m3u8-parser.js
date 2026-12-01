/**
 * X-Vault HLS (.m3u8) Master & Media Playlist Parser
 * Parses EXT-X-STREAM-INF video variants, EXT-X-MEDIA audio renditions,
 * EXT-X-MAP init segments, and EXTINF media segments.
 */
(function (root) {
  'use strict';

  /**
   * Parses key=value attribute lists from HLS tags (handling quoted strings).
   * @param {string} attrString
   * @returns {Record<string, string>}
   */
  function parseAttributes(attrString) {
    const attrs = {};
    if (!attrString) return attrs;
    const regex = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/gi;
    let match;
    while ((match = regex.exec(attrString)) !== null) {
      const key = match[1].toUpperCase();
      const val = match[3] !== undefined ? match[3] : match[2].trim();
      attrs[key] = val;
    }
    return attrs;
  }

  /**
   * Resolves a potentially relative URI against a playlist base URL.
   */
  function resolveUrl(uri, baseUrl) {
    if (!uri) return '';
    try {
      return new URL(uri, baseUrl).href;
    } catch {
      return uri;
    }
  }

  /**
   * Extracts a clean resolution label (e.g., "1080p HD", "720p", "480p").
   */
  function formatResolutionLabel(width, height) {
    const w = Number(width) || 0;
    const h = Number(height) || 0;
    const shortEdge = w > 0 && h > 0 ? Math.min(w, h) : Math.max(w, h);
    if (!shortEdge) return 'Auto';
    let standard = shortEdge;
    if (shortEdge >= 2000) standard = 2160;
    else if (shortEdge >= 1350) standard = 1440;
    else if (shortEdge >= 1000) standard = 1080;
    else if (shortEdge >= 680) standard = 720;
    else if (shortEdge >= 450) standard = 480;
    else if (shortEdge >= 320) standard = 360;
    else if (shortEdge >= 220) standard = 240;

    if (standard >= 2160) return '2160p 4K';
    if (standard >= 1080) return `${standard}p HD`;
    if (standard >= 720) return `${standard}p HD`;
    return `${standard}p`;
  }

  /**
   * Extracts WxH dimensions from a Twitter/X video URL if present.
   */
  function parseDimensionsFromUrl(url) {
    if (!url) return { width: 0, height: 0 };
    const m = url.match(/\/(\d{2,4})x(\d{2,4})\//);
    if (m) {
      return { width: parseInt(m[1], 10), height: parseInt(m[2], 10) };
    }
    return { width: 0, height: 0 };
  }

  /**
   * Parses an HLS master playlist into sorted video variants and audio renditions.
   * @param {string} text Raw .m3u8 content
   * @param {string} baseUrl URL of the master playlist
   */
  function parseMasterPlaylist(text, baseUrl) {
    const lines = String(text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    const audioGroups = new Map(); // groupId -> array of audio tracks
    const variants = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      if (line.startsWith('#EXT-X-MEDIA:')) {
        const attrs = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
        if ((attrs.TYPE || '').toUpperCase() === 'AUDIO' && attrs['GROUP-ID'] && attrs.URI) {
          const groupId = attrs['GROUP-ID'];
          const track = {
            groupId,
            name: attrs.NAME || 'Audio',
            language: attrs.LANGUAGE || '',
            isDefault: attrs.DEFAULT === 'YES',
            autoselect: attrs.AUTOSELECT === 'YES',
            channels: attrs.CHANNELS || '',
            uri: resolveUrl(attrs.URI, baseUrl)
          };
          if (!audioGroups.has(groupId)) audioGroups.set(groupId, []);
          audioGroups.get(groupId).push(track);
        }
        continue;
      }

      if (line.startsWith('#EXT-X-STREAM-INF:')) {
        const attrs = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
        // Find next non-comment line as the variant URI
        let nextUri = '';
        for (let j = i + 1; j < lines.length; j++) {
          if (!lines[j].startsWith('#')) {
            nextUri = lines[j];
            i = j;
            break;
          }
        }
        if (!nextUri) continue;

        const resolvedUri = resolveUrl(nextUri, baseUrl);
        let width = 0;
        let height = 0;
        if (attrs.RESOLUTION) {
          const parts = attrs.RESOLUTION.toLowerCase().split('x');
          width = parseInt(parts[0], 10) || 0;
          height = parseInt(parts[1], 10) || 0;
        }
        if (!width || !height) {
          const fromUrl = parseDimensionsFromUrl(resolvedUri);
          width = width || fromUrl.width;
          height = height || fromUrl.height;
        }

        const bandwidth = parseInt(attrs.BANDWIDTH, 10) || 0;
        const averageBandwidth = parseInt(attrs['AVERAGE-BANDWIDTH'], 10) || bandwidth;
        const codecs = attrs.CODECS || '';
        const audioGroupId = attrs.AUDIO || '';

        let audioTrack = null;
        if (audioGroupId && audioGroups.has(audioGroupId)) {
          const groupTracks = audioGroups.get(audioGroupId);
          audioTrack =
            groupTracks.find((t) => t.isDefault) ||
            groupTracks.find((t) => t.autoselect) ||
            groupTracks[0];
        }

        const resolutionStr = width && height ? `${width}x${height}` : '';
        variants.push({
          id: `hls_${resolutionStr || bandwidth}_${variants.length}`,
          type: 'hls',
          url: resolvedUri,
          audioUrl: audioTrack ? audioTrack.uri : null,
          audioGroupId: audioGroupId || null,
          width,
          height,
          resolution: resolutionStr,
          label: formatResolutionLabel(width, height),
          bandwidth,
          averageBandwidth,
          codecs,
          estimatedBytes: 0,
          duration: 0
        });
      }
    }

    // Attach audio tracks if EXT-X-MEDIA appeared after EXT-X-STREAM-INF
    for (const v of variants) {
      if (!v.audioUrl && v.audioGroupId && audioGroups.has(v.audioGroupId)) {
        const groupTracks = audioGroups.get(v.audioGroupId);
        const audioTrack =
          groupTracks.find((t) => t.isDefault) ||
          groupTracks.find((t) => t.autoselect) ||
          groupTracks[0];
        if (audioTrack) v.audioUrl = audioTrack.uri;
      }
    }

    // Deduplicate variants with identical URL
    const seen = new Set();
    const uniqueVariants = variants.filter((v) => {
      if (seen.has(v.url)) return false;
      seen.add(v.url);
      return true;
    });

    // Sort highest resolution / bitrate first
    uniqueVariants.sort((a, b) => {
      const aPixels = (a.width || 0) * (a.height || 0);
      const bPixels = (b.width || 0) * (b.height || 0);
      if (bPixels !== aPixels) return bPixels - aPixels;
      return (b.bandwidth || 0) - (a.bandwidth || 0);
    });

    return {
      isMaster: uniqueVariants.length > 0,
      variants: uniqueVariants,
      audioGroups: Object.fromEntries(audioGroups)
    };
  }

  /**
   * Parses an HLS media playlist (variant playlist) into segments + optional init map.
   * @param {string} text Raw .m3u8 media playlist content
   * @param {string} baseUrl URL of the media playlist
   */
  function parseMediaPlaylist(text, baseUrl) {
    const lines = String(text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    const segments = [];
    let initSegment = null;
    let targetDuration = 0;
    let totalDuration = 0;
    let currentDuration = 0;
    let currentByteRange = null;
    let encrypted = false;
    let encryptionMethod = 'NONE';
    let mediaSequence = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      if (line.startsWith('#EXT-X-TARGETDURATION:')) {
        targetDuration = parseFloat(line.slice('#EXT-X-TARGETDURATION:'.length)) || 0;
      } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
        mediaSequence = parseInt(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length), 10) || 0;
      } else if (line.startsWith('#EXT-X-KEY:')) {
        const attrs = parseAttributes(line.slice('#EXT-X-KEY:'.length));
        encryptionMethod = (attrs.METHOD || 'NONE').toUpperCase();
        if (encryptionMethod !== 'NONE') {
          encrypted = true;
        }
      } else if (line.startsWith('#EXT-X-MAP:')) {
        const attrs = parseAttributes(line.slice('#EXT-X-MAP:'.length));
        if (attrs.URI) {
          initSegment = {
            uri: resolveUrl(attrs.URI, baseUrl),
            byteRange: attrs.BYTERANGE || null
          };
        }
      } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
        currentByteRange = line.slice('#EXT-X-BYTERANGE:'.length).trim();
      } else if (line.startsWith('#EXTINF:')) {
        const durStr = line.slice('#EXTINF:'.length).split(',')[0];
        currentDuration = parseFloat(durStr) || 0;
      } else if (!line.startsWith('#')) {
        const uri = resolveUrl(line, baseUrl);
        segments.push({
          index: segments.length,
          sequence: mediaSequence + segments.length,
          duration: currentDuration,
          uri,
          byteRange: currentByteRange
        });
        totalDuration += currentDuration;
        currentDuration = 0;
        currentByteRange = null;
      }
    }

    // Detect container format from initSegment or first segment URL
    const firstUrl = (segments[0] && segments[0].uri) || '';
    const isFmp4 =
      Boolean(initSegment) ||
      /\.m4[sva](\?|$)/i.test(firstUrl) ||
      /\.mp4(\?|$)/i.test(firstUrl);

    return {
      isMaster: false,
      targetDuration,
      totalDuration,
      initSegment,
      segments,
      container: isFmp4 ? 'fmp4' : 'ts',
      encrypted,
      encryptionMethod
    };
  }

  /**
   * Detects whether an m3u8 text is a master playlist or media playlist and parses accordingly.
   */
  function parseM3U8(text, baseUrl) {
    if (/#EXT-X-STREAM-INF:/i.test(text)) {
      return parseMasterPlaylist(text, baseUrl);
    }
    return parseMediaPlaylist(text, baseUrl);
  }

  /**
   * Estimates total byte size from bitrate (bps) and duration (seconds).
   */
  function estimateSizeBytes(bandwidthBps, durationSec) {
    if (!bandwidthBps || !durationSec || durationSec <= 0) return 0;
    return Math.round((bandwidthBps / 8) * durationSec);
  }

  const exportsObj = {
    parseAttributes,
    resolveUrl,
    formatResolutionLabel,
    parseDimensionsFromUrl,
    parseMasterPlaylist,
    parseMediaPlaylist,
    parseM3U8,
    estimateSizeBytes
  };

  root.XVaultM3U8 = exportsObj;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exportsObj;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
