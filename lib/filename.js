/**
 * X-Vault Filename Sanitizer & Template Formatter
 */
(function (root) {
  'use strict';

  const DEFAULT_TEMPLATE = '{author}_{id}_{res}.mp4';
  const ALT_TEMPLATE = '{date}_{author}.mp4';

  function sanitizeSegment(value, fallback = 'unknown') {
    if (value == null) return fallback;
    const cleaned = String(value)
      .trim()
      .replace(/^@+/, '')
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^[._-]+|[._-]+$/g, '');
    return cleaned.slice(0, 64) || fallback;
  }

  function formatDateYMD(date = new Date()) {
    const d = date instanceof Date ? date : new Date(date);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }

  /**
   * Formats a safe download filename according to the selected template.
   *
   * Supported templates:
   * - "{author}_{id}_{res}.mp4" (default, maps to {username}_{tweet_id}_{resolution}.mp4)
   * - "{date}_{author}.mp4"
   *
   * @param {object} info
   * @param {string} [info.author]
   * @param {string} [info.tweetId]
   * @param {string} [info.resolution]
   * @param {string} [info.template]
   * @param {Date|number} [info.date]
   * @returns {string}
   */
  function buildFilename(info = {}) {
    const template = info.template || DEFAULT_TEMPLATE;
    const author = sanitizeSegment(info.author || info.username, 'x_user');
    const tweetId = sanitizeSegment(info.tweetId || info.id, String(Date.now()));
    const res = sanitizeSegment(info.resolution || info.res, 'video');
    const dateStr = formatDateYMD(info.date || Date.now());

    let filename = template
      .replace(/\{author\}/g, author)
      .replace(/\{username\}/g, author)
      .replace(/\{id\}/g, tweetId)
      .replace(/\{tweet_id\}/g, tweetId)
      .replace(/\{res\}/g, res)
      .replace(/\{resolution\}/g, res)
      .replace(/\{date\}/g, dateStr);

    // Ensure no path traversal or illegal filename characters remain
    filename = filename
      .replace(/[\\/:"*?<>|\x00-\x1f]/g, '_')
      .replace(/\.{2,}/g, '.')
      .replace(/^\.+/, '');

    if (!filename.toLowerCase().endsWith('.mp4')) {
      filename = `${filename}.mp4`;
    }

    return filename;
  }

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '';
    if (bytes < 1024) return `${Math.round(bytes)} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  const exportsObj = {
    DEFAULT_TEMPLATE,
    ALT_TEMPLATE,
    sanitizeSegment,
    formatDateYMD,
    buildFilename,
    formatBytes
  };

  root.XVaultFilename = exportsObj;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exportsObj;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
