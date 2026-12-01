/**
 * X-Vault Bounded Per-Tab Sliding LRU Cache
 * Keeps captured media streams bounded per tab and across total tabs.
 */
(function (root) {
  'use strict';

  class LRUCache {
    /**
     * @param {number} maxSize Maximum number of entries retained.
     */
    constructor(maxSize = 50) {
      this.maxSize = Math.max(1, maxSize);
      this._map = new Map();
    }

    get size() {
      return this._map.size;
    }

    has(key) {
      return this._map.has(key);
    }

    get(key) {
      if (!this._map.has(key)) return undefined;
      const value = this._map.get(key);
      // Refresh recency
      this._map.delete(key);
      this._map.set(key, value);
      return value;
    }

    peek(key) {
      return this._map.get(key);
    }

    set(key, value) {
      if (this._map.has(key)) {
        this._map.delete(key);
      } else if (this._map.size >= this.maxSize) {
        const oldestKey = this._map.keys().next().value;
        this._map.delete(oldestKey);
      }
      this._map.set(key, value);
      return this;
    }

    delete(key) {
      return this._map.delete(key);
    }

    clear() {
      this._map.clear();
    }

    /**
     * Returns entries from most-recent to least-recent.
     */
    entriesNewestFirst() {
      return Array.from(this._map.entries()).reverse();
    }

    valuesNewestFirst() {
      return Array.from(this._map.values()).reverse();
    }
  }

  class TabMediaCache {
    /**
     * @param {object} [options]
     * @param {number} [options.maxTabs=30]
     * @param {number} [options.maxItemsPerTab=40]
     */
    constructor({ maxTabs = 30, maxItemsPerTab = 40 } = {}) {
      this.maxTabs = maxTabs;
      this.maxItemsPerTab = maxItemsPerTab;
      this._tabs = new LRUCache(maxTabs);
    }

    _getTabStore(tabId, createIfMissing = false) {
      let store = this._tabs.get(tabId);
      if (!store && createIfMissing) {
        store = new LRUCache(this.maxItemsPerTab);
        this._tabs.set(tabId, store);
      }
      return store;
    }

    getMedia(tabId, mediaId) {
      const store = this._getTabStore(tabId, false);
      return store ? store.get(mediaId) : undefined;
    }

    upsertMedia(tabId, mediaId, updater) {
      const store = this._getTabStore(tabId, true);
      const existing = store.get(mediaId);
      const next = typeof updater === 'function' ? updater(existing) : updater;
      store.set(mediaId, next);
      return next;
    }

    listTabMedia(tabId) {
      const store = this._getTabStore(tabId, false);
      return store ? store.valuesNewestFirst() : [];
    }

    removeTab(tabId) {
      this._tabs.delete(tabId);
    }

    clear() {
      this._tabs.clear();
    }
  }

  const exportsObj = { LRUCache, TabMediaCache };
  root.XVaultLRU = exportsObj;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exportsObj;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
