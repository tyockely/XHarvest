/**
 * X-Vault Automated Unit & Integration Tests
 * Verifies:
 *  1. Sliding per-tab LRU cache bounds & eviction
 *  2. Filename sanitization & templates
 *  3. M3U8 master/media playlist parsing & variant sorting + audio group resolution
 *  4. MPEG-TS -> MP4 remuxing (separate video+audio AND muxed A/V)
 *  5. fMP4 (.m4s + init.mp4) -> Progressive MP4 remuxing
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const { LRUCache, TabMediaCache } = require(path.join(ROOT, 'lib/lru-cache.js'));
const { buildFilename, DEFAULT_TEMPLATE, ALT_TEMPLATE } = require(path.join(ROOT, 'lib/filename.js'));
const { parseMasterPlaylist, parseMediaPlaylist, estimateSizeBytes } = require(path.join(ROOT, 'lib/m3u8-parser.js'));
const { remuxTS, remuxFMP4, parseH264SPS } = require(path.join(ROOT, 'vendor/xvault-remuxer.js'));

function readU32(buf, off) {
  return ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0;
}

function listTopBoxes(buf) {
  const boxes = [];
  let o = 0;
  while (o + 8 <= buf.length) {
    const size = readU32(buf, o);
    const type = String.fromCharCode(buf[o + 4], buf[o + 5], buf[o + 6], buf[o + 7]);
    assert.ok(size >= 8 && o + size <= buf.length, `Valid box size for ${type}`);
    boxes.push({ type, start: o, size });
    o += size;
  }
  assert.equal(o, buf.length, 'Top-level MP4 boxes cover exact buffer length');
  return boxes;
}

function findAscii(buf, fourcc) {
  return Buffer.from(buf).indexOf(Buffer.from(fourcc, 'ascii'));
}

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

console.log('Running X-Vault unit & integration tests...\n');

test('LRUCache enforces max size and refreshes recency on get()', () => {
  const cache = new LRUCache(3);
  cache.set('a', 1);
  cache.set('b', 2);
  cache.set('c', 3);
  assert.equal(cache.get('a'), 1); // 'a' becomes newest, 'b' is now oldest
  cache.set('d', 4);
  assert.equal(cache.has('b'), false);
  assert.equal(cache.has('a'), true);
  assert.equal(cache.size, 3);
  assert.deepEqual(cache.valuesNewestFirst(), [4, 1, 3]);
});

test('TabMediaCache bounds both tabs and per-tab media items', () => {
  const tmc = new TabMediaCache({ maxTabs: 2, maxItemsPerTab: 2 });
  tmc.upsertMedia(1, 'm1', { id: 'm1' });
  tmc.upsertMedia(1, 'm2', { id: 'm2' });
  tmc.upsertMedia(1, 'm3', { id: 'm3' });
  assert.equal(tmc.listTabMedia(1).length, 2);
  assert.equal(tmc.getMedia(1, 'm1'), undefined);
  tmc.upsertMedia(2, 'x1', { id: 'x1' });
  tmc.upsertMedia(3, 'y1', { id: 'y1' }); // evicts tab 1 (oldest)
  assert.equal(tmc.listTabMedia(1).length, 0);
  assert.equal(tmc.listTabMedia(3).length, 1);
});

test('Filename builder sanitizes unsafe characters and supports both templates', () => {
  const f1 = buildFilename({
    author: '@NASA/../../evil',
    tweetId: '1847291047',
    resolution: '1280x720',
    template: DEFAULT_TEMPLATE
  });
  assert.equal(f1, 'NASA_.._.._evil_1847291047_1280x720.mp4'.replace(/\.\./g, '.'));
  assert.ok(!f1.includes('/'));
  assert.ok(!f1.includes('..'));

  const f2 = buildFilename({
    author: '@elonmusk',
    tweetId: '999',
    resolution: '1080p',
    template: ALT_TEMPLATE,
    date: new Date('2026-12-01T00:00:00Z')
  });
  assert.equal(f2, '2026-12-01_elonmusk.mp4');
});

test('M3U8 parser extracts sorted variants, audio renditions, and media segments', () => {
  const masterPath = path.join(__dirname, 'fixtures/video/1847291047291047291/master.m3u8');
  const masterText = fs.readFileSync(masterPath, 'utf8');
  const parsed = parseMasterPlaylist(
    masterText,
    'https://video.twimg.com/ext_tw_video/1847291047291047291/pu/pl/master.m3u8'
  );

  assert.equal(parsed.isMaster, true);
  assert.equal(parsed.variants.length, 3);
  assert.equal(parsed.variants[0].resolution, '1280x720');
  assert.equal(parsed.variants[0].label, '720p HD');
  assert.equal(
    parsed.variants[0].audioUrl,
    'https://video.twimg.com/ext_tw_video/1847291047291047291/pu/pl/audio/playlist.m3u8'
  );
  assert.equal(parsed.variants[1].resolution, '854x480');
  assert.equal(parsed.variants[2].resolution, '640x360');

  const mediaText = fs.readFileSync(
    path.join(__dirname, 'fixtures/video/1847291047291047291/1280x720/playlist.m3u8'),
    'utf8'
  );
  const media = parseMediaPlaylist(
    mediaText,
    'https://video.twimg.com/ext_tw_video/1847291047291047291/pu/pl/1280x720/playlist.m3u8'
  );
  assert.equal(media.segments.length, 3);
  assert.equal(media.totalDuration, 3);
  assert.equal(media.container, 'ts');
  assert.ok(estimateSizeBytes(parsed.variants[0].averageBandwidth, media.totalDuration) > 500000);
});

test('MPEG-TS remuxer merges separate 720p video .ts + audio .ts into faststart progressive MP4', () => {
  const dir = path.join(__dirname, 'fixtures/video/1847291047291047291');
  const videoSegs = [0, 1, 2].map((i) => new Uint8Array(fs.readFileSync(path.join(dir, `1280x720/seg_${i}.ts`))));
  const audioSegs = [0, 1, 2].map((i) => new Uint8Array(fs.readFileSync(path.join(dir, `audio/seg_${i}.ts`))));

  const mp4 = remuxTS({ videoSegments: videoSegs, audioSegments: audioSegs });
  const boxes = listTopBoxes(mp4);
  assert.deepEqual(
    boxes.map((b) => b.type),
    ['ftyp', 'moov', 'mdat'],
    'MP4 must have faststart box order ftyp -> moov -> mdat'
  );
  assert.ok(findAscii(mp4, 'avc1') > 0, 'Contains avc1 video sample entry');
  assert.ok(findAscii(mp4, 'avcC') > 0, 'Contains avcC H.264 decoder config');
  assert.ok(findAscii(mp4, 'mp4a') > 0, 'Contains mp4a audio sample entry');
  assert.ok(findAscii(mp4, 'esds') > 0, 'Contains esds AAC AudioSpecificConfig');
  assert.ok(findAscii(mp4, 'vide') > 0 && findAscii(mp4, 'soun') > 0, 'Contains both video and audio tracks');

  // Verify movie duration in mvhd is ~3.0 seconds (3000ms) with tight A/V sync
  const mvhdIdx = findAscii(mp4, 'mvhd');
  const mvhdTimescale = readU32(mp4, mvhdIdx + 16);
  const mvhdDuration = readU32(mp4, mvhdIdx + 20);
  const durSec = mvhdDuration / mvhdTimescale;
  assert.ok(durSec >= 2.9 && durSec <= 3.15, `Expected ~3.0s duration, got ${durSec.toFixed(3)}s`);
});

test('MPEG-TS remuxer converts muxed 480p and 360p .ts streams into valid MP4', () => {
  const dir = path.join(__dirname, 'fixtures/video/1847291047291047291');
  for (const res of ['854x480', '640x360']) {
    const segs = [0, 1, 2].map((i) => new Uint8Array(fs.readFileSync(path.join(dir, `${res}/seg_${i}.ts`))));
    const mp4 = remuxTS({ videoSegments: segs });
    const boxes = listTopBoxes(mp4);
    assert.deepEqual(boxes.map((b) => b.type), ['ftyp', 'moov', 'mdat']);
    assert.ok(findAscii(mp4, 'avcC') > 0 && findAscii(mp4, 'esds') > 0);
  }
});

test('fMP4 (.m4s + init.mp4) remuxer parses fragments and writes standard progressive MP4', () => {
  // Build a minimal valid init.mp4 + moof/mdat fragment and verify remuxFMP4
  function u32(n) { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0, 0); return b; }
  function mkBox(type, ...parts) {
    const body = Buffer.concat(parts);
    return Buffer.concat([u32(body.length + 8), Buffer.from(type, 'ascii'), body]);
  }
  function mkFull(type, ver, flags, ...parts) {
    const hdr = Buffer.from([ver, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff]);
    return mkBox(type, hdr, ...parts);
  }

  const tkhdBody = Buffer.alloc(80);
  tkhdBody.writeUInt32BE(1, 8);
  tkhdBody.writeUInt32BE(640 << 16, 72);
  tkhdBody.writeUInt32BE(360 << 16, 76);

  const mdhdBody = Buffer.alloc(20);
  mdhdBody.writeUInt32BE(90000, 8);

  const hdlrBody = Buffer.concat([Buffer.alloc(4), Buffer.from('vide'), Buffer.alloc(12), Buffer.from('Video\0')]);
  const stsd = mkFull('stsd', 0, 0, u32(1), mkBox('avc1', Buffer.alloc(78)));
  const stbl = mkBox('stbl', stsd);
  const minf = mkBox('minf', stbl);
  const mdia = mkBox('mdia', mkFull('mdhd', 0, 0, mdhdBody), mkFull('hdlr', 0, 0, hdlrBody), minf);
  const trak = mkBox('trak', mkFull('tkhd', 0, 3, tkhdBody), mdia);
  const trex = mkFull('trex', 0, 0, u32(1), u32(1), u32(3000), u32(0), u32(0));
  const moov = mkBox('moov', trak, mkBox('mvex', trex));
  const initMp4 = new Uint8Array(moov);

  const sample1 = Buffer.from([0, 0, 0, 4, 0x65, 0x88, 0x84, 0x01]);
  const sample2 = Buffer.from([0, 0, 0, 4, 0x41, 0x9a, 0x22, 0x02]);
  const mdat = mkBox('mdat', sample1, sample2);

  // Build moof with data_offset pointing directly into mdat payload
  const tfhd = mkFull('tfhd', 0, 0x000008, u32(1), u32(3000));
  const tfdt = mkFull('tfdt', 0, 0, u32(0));
  function buildMoof(dataOffset) {
    const trun = mkFull(
      'trun', 0, 0x000201, // data_offset_present + sample_size_present
      u32(2),
      u32(dataOffset),
      u32(sample1.length),
      u32(sample2.length)
    );
    return mkBox('moof', mkBox('traf', tfhd, tfdt, trun));
  }
  const dryMoof = buildMoof(0);
  const realMoof = buildMoof(dryMoof.length + 8);
  const m4s = new Uint8Array(Buffer.concat([realMoof, mdat]));

  const progressive = remuxFMP4({ videoInit: initMp4, videoSegments: [m4s] });
  const boxes = listTopBoxes(progressive);
  assert.deepEqual(boxes.map((b) => b.type), ['ftyp', 'moov', 'mdat']);
  assert.ok(findAscii(progressive, 'stsz') > 0);
});

/* ============================================================================
 * Content Script Dual-UI Tests (New X.com Tailwind/XDS UI + Legacy UI)
 * ============================================================================ */

function createMiniDomEnv(opts = {}) {
  class MiniElement {
    constructor(tagName) {
      this.nodeType = 1;
      this.tagName = String(tagName).toUpperCase();
      this.attrs = new Map();
      this.children = [];
      this.parentElement = null;
      this.style = { backgroundColor: '', backgroundImage: '', colorScheme: '' };
      this._text = '';
      this.dataset = new Proxy(
        {},
        {
          get: (_t, key) => {
            const attr = 'data-' + String(key).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
            return this.attrs.has(attr) ? this.attrs.get(attr) : undefined;
          },
          set: (_t, key, val) => {
            const attr = 'data-' + String(key).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
            this.attrs.set(attr, String(val));
            return true;
          }
        }
      );
      this.classList = {
        contains: (cls) => this.className.split(/\s+/).filter(Boolean).includes(cls),
        add: (...cls) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          cls.forEach((c) => set.add(c));
          this.className = Array.from(set).join(' ');
        },
        remove: (...cls) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          cls.forEach((c) => set.delete(c));
          this.className = Array.from(set).join(' ');
        }
      };
    }

    get id() {
      return this.attrs.get('id') || '';
    }
    set id(v) {
      this.attrs.set('id', String(v));
    }
    get className() {
      return this.attrs.get('class') || '';
    }
    set className(v) {
      this.attrs.set('class', String(v));
    }
    get src() {
      return this.attrs.get('src') || '';
    }
    set src(v) {
      this.attrs.set('src', String(v));
    }
    get poster() {
      return this.attrs.get('poster') || '';
    }
    set poster(v) {
      this.attrs.set('poster', String(v));
    }
    get nextSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx >= 0 && idx + 1 < this.parentElement.children.length
        ? this.parentElement.children[idx + 1]
        : null;
    }
    get lastElementChild() {
      return this.children.length ? this.children[this.children.length - 1] : null;
    }
    get textContent() {
      return this._text + this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
    }
    set textContent(v) {
      this._text = String(v);
      this.children = [];
    }
    getAttribute(name) {
      return this.attrs.has(name) ? this.attrs.get(name) : null;
    }
    setAttribute(name, val) {
      this.attrs.set(name, String(val));
    }
    addEventListener() {}
    dispatchEvent() {}
    appendChild(child) {
      if (typeof child === 'string' || child.nodeType === 3) {
        this._text += typeof child === 'string' ? child : child.textContent;
        return child;
      }
      if (child.parentElement) {
        const idx = child.parentElement.children.indexOf(child);
        if (idx >= 0) child.parentElement.children.splice(idx, 1);
      }
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    insertBefore(newNode, refNode) {
      if (!refNode) return this.appendChild(newNode);
      const idx = this.children.indexOf(refNode);
      if (idx < 0) return this.appendChild(newNode);
      if (newNode.parentElement) {
        const oldIdx = newNode.parentElement.children.indexOf(newNode);
        if (oldIdx >= 0) newNode.parentElement.children.splice(oldIdx, 1);
      }
      newNode.parentElement = this;
      this.children.splice(idx, 0, newNode);
      return newNode;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    matches(selectorList) {
      const selectors = selectorList.split(',').map((s) => s.trim()).filter(Boolean);
      return selectors.some((sel) => matchSimpleSelector(this, sel));
    }
    closest(selectorList) {
      let cur = this;
      while (cur) {
        if (cur.matches(selectorList)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(selectorList) {
      const out = [];
      const walk = (node) => {
        for (const ch of node.children) {
          if (ch.nodeType === 1) {
            if (ch.matches(selectorList)) out.push(ch);
            walk(ch);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(selectorList) {
      return this.querySelectorAll(selectorList)[0] || null;
    }
  }

  function matchSimpleSelector(el, sel) {
    let rest = sel;
    // Leading tag name
    const tagMatch = rest.match(/^([a-zA-Z0-9_-]+)/);
    if (tagMatch) {
      if (el.tagName !== tagMatch[1].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    while (rest.length > 0) {
      if (rest[0] === '#') {
        const m = rest.match(/^#([a-zA-Z0-9_-]+)/);
        if (!m || el.id !== m[1]) return false;
        rest = rest.slice(m[0].length);
      } else if (rest[0] === '.') {
        const m = rest.match(/^\.([a-zA-Z0-9_\\/-]+)/);
        if (!m || !el.classList.contains(m[1].replace(/\\/g, ''))) return false;
        rest = rest.slice(m[0].length);
      } else if (rest[0] === '[') {
        const m = rest.match(/^\[([a-zA-Z0-9_-]+)(?:([*^$]?=)(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/);
        if (!m) return false;
        const attrName = m[1];
        const op = m[2];
        const expected = m[3] ?? m[4] ?? m[5] ?? '';
        const actual = el.getAttribute(attrName);
        if (actual == null) return false;
        if (op === '=' && actual !== expected) return false;
        if (op === '*=' && !actual.includes(expected)) return false;
        if (op === '^=' && !actual.startsWith(expected)) return false;
        if (op === '$=' && !actual.endsWith(expected)) return false;
        rest = rest.slice(m[0].length);
      } else {
        return false;
      }
    }
    return true;
  }

  function h(tag, attrs = {}, children = []) {
    const node = new MiniElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'text') node._text = String(v);
      else node.setAttribute(k, v);
    }
    for (const c of children) node.appendChild(c);
    return node;
  }

  const documentElement = new MiniElement('html');
  const body = new MiniElement('body');
  body.style.backgroundColor = opts.bodyBg ?? 'rgb(0, 0, 0)';
  documentElement.style.backgroundColor = opts.htmlBg ?? '';
  documentElement.appendChild(body);

  const document = {
    documentElement,
    body,
    createElement: (tag) => new MiniElement(tag),
    createElementNS: (_ns, tag) => new MiniElement(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    contains: (node) => documentElement.contains(node),
    querySelector: (sel) => documentElement.querySelector(sel),
    querySelectorAll: (sel) => documentElement.querySelectorAll(sel),
    addEventListener() {}
  };

  const windowObj = {
    document,
    location: { pathname: opts.pathname || '/home' },
    addEventListener() {},
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    getComputedStyle: (node) => node.style || { backgroundColor: '', backgroundImage: '', colorScheme: '' },
    requestAnimationFrame: (fn) => fn(),
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    browser: { runtime: { onMessage: { addListener() {} }, sendMessage: async () => ({ ok: true }) } }
  };

  const sandbox = {
    ...windowObj,
    window: windowObj,
    globalThis: windowObj,
    setTimeout,
    clearTimeout,
    CustomEvent: class {
      constructor(type, init) {
        this.type = type;
        this.detail = init && init.detail;
      }
    }
  };
  const src = fs.readFileSync(path.join(ROOT, 'content.js'), 'utf8');
  vm.runInNewContext(src, sandbox, { filename: 'content.js' });
  return { api: windowObj.XVaultContent, document, body, documentElement, window: windowObj, h };
}

test('Theme parser supports RGB, transparent RGBA, sRGB, and Tailwind v4 OKLCH colors', () => {
  const { api, body, documentElement } = createMiniDomEnv({
    bodyBg: 'rgba(0, 0, 0, 0)',
    htmlBg: 'oklch(1 0 0)'
  });

  assert.equal(api.parseThemeFromCssColor('rgb(255, 255, 255)'), 'light');
  assert.equal(api.parseThemeFromCssColor('rgb(21, 32, 43)'), 'dim');
  assert.equal(api.parseThemeFromCssColor('rgb(0, 0, 0)'), 'lights-out');
  assert.equal(api.parseThemeFromCssColor('rgba(0, 0, 0, 0)'), null);
  assert.equal(api.parseThemeFromCssColor('oklch(1 0 0)'), 'light');
  assert.equal(api.parseThemeFromCssColor('oklch(0 0 0)'), 'lights-out');
  assert.equal(api.parseThemeFromCssColor('oklch(0.24 0.03 245)'), 'dim');
  assert.equal(api.parseThemeFromCssColor('oklch(0 0 0 / 0)'), null);
  assert.equal(api.parseThemeFromCssColor('color(srgb 1 1 1)'), 'light');
  assert.equal(api.parseThemeFromCssColor('color(srgb 0 0 0)'), 'lights-out');
  assert.equal(api.parseThemeFromCssColor('color(srgb 0 0 0 / 0)'), null);

  // Transparent body falls through to <html> OKLCH light background
  assert.equal(api.detectTheme(), 'light');

  // Switching <html> to data-theme="dark" with transparent backgrounds resolves to lights-out
  documentElement.style.backgroundColor = 'rgba(0, 0, 0, 0)';
  documentElement.setAttribute('data-theme', 'dark');
  assert.equal(api.detectTheme(), 'lights-out');

  // Dim background overrides generic data-theme="dark"
  body.style.backgroundColor = 'rgb(21, 32, 43)';
  assert.equal(api.detectTheme(), 'dim');
});

test('New x.com UI (live x-web div[role="article"] > article[role="none"] + Video role="group") injects cleanly at end of right cluster', () => {
  const { api, body, h } = createMiniDomEnv();

  const rightCluster = h('div', { class: 'flex shrink-0 items-center' }, [
    h('div', { class: '@max-[290px]:hidden' }, [
      h('span', { class: 'contents', 'data-engagement-action': 'bookmark' }, [
        h('button', { type: 'button', class: 'group x-engagement-button' }, [
          h('span', { class: 'x-engagement-pill h-9 w-9' })
        ])
      ])
    ]),
    h('button', { type: 'button', 'data-engagement-action': 'share', class: 'group x-engagement-button' }, [
      h('span', { class: 'x-engagement-pill h-9 w-9' })
    ])
  ]);
  const actionBar = h('div', { id: '_r_qj_-counts', role: 'group' }, [
    h('div', { class: 'min-w-0 flex-1', 'data-engagement-action': 'reply' }, [h('button', { type: 'button' })]),
    h('div', { class: 'min-w-0 flex-1', 'data-engagement-action': 'retweet' }, [h('button', { type: 'button' })]),
    h('div', { class: 'min-w-0 flex-1', 'data-engagement-action': 'like' }, [h('button', { type: 'button' })]),
    h('div', { class: 'min-w-0 flex-1', 'data-engagement-action': 'generic' }, [h('button', { type: 'button' })]),
    rightCluster
  ]);
  // Live x-web wraps the video in a [role="group"][aria-label="Video"] container
  const videoGroup = h('div', { 'aria-label': 'Video', role: 'group', 'data-press-control': '' }, [
    h('div', { class: 'relative isolate z-0 flex aspect-video' }, [
      h('video', {
        poster: 'https://pbs.twimg.com/amplify_video_thumb/2135778443207835648/img/thumb?format=webp&name=medium'
      }),
      h('img', {
        alt: 'Video thumbnail',
        src: 'https://pbs.twimg.com/amplify_video_thumb/2135778443207835648/img/thumb?format=webp&name=medium'
      })
    ])
  ]);
  const innerArticle = h('article', { class: 'flex flex-col gap-1', role: 'none' }, [
    h('div', {}, [h('span', { text: '@SpaceX' })]),
    videoGroup,
    h('div', { class: '@container' }, [actionBar])
  ]);
  const outerCard = h(
    'div',
    {
      role: 'article',
      'data-navigation-stop': '',
      'data-href': '/SpaceX/status/2135780179980992920',
      class: 'group/entry cursor-pointer'
    },
    [
      h('a', { 'aria-hidden': 'true', href: '/SpaceX/status/2135780179980992920' }),
      innerArticle
    ]
  );
  body.appendChild(outerCard);

  // Resolving from inner <article role="none"> or <video> must resolve to outer div[role="article"]
  const resolved = api.findPostContainer(innerArticle);
  assert.equal(resolved, outerCard, 'Resolves <article role="none"> to enclosing div[role="article"]');

  api.processTweetArticle(resolved);
  api.processTweetArticle(resolved); // idempotent: zero duplicates

  // Must NOT inject into the Video role="group"
  assert.equal(videoGroup.querySelectorAll('.xvault-action-slot').length, 0);

  const slots = actionBar.querySelectorAll('.xvault-action-slot');
  assert.equal(slots.length, 1, 'Injects exactly one download slot');
  assert.equal(slots[0].parentElement, rightCluster, 'Appends inside right-hand Bookmark/Share cluster');
  assert.equal(rightCluster.lastElementChild, slots[0], 'Appends at end of cluster after Share for React reconciliation safety');
  assert.equal(slots[0].getAttribute('data-ui'), 'xds');
  assert.equal(slots[0].getAttribute('data-engagement-action'), null, 'Does not spoof X internal data-engagement-action attribute');
  assert.equal(slots[0].getAttribute('data-navigation-stop'), '', 'Prevents card navigation click bleed');

  const meta = api.extractTweetMeta(resolved);
  assert.equal(meta.author, 'SpaceX');
  assert.equal(meta.tweetId, '2135780179980992920');
  assert.equal(meta.mediaId, '2135778443207835648');
});

test('Live x-web focal /status/<id> post uses xds-focal sizing, appends after Share, and selects active carousel video', () => {
  const { api, body, h } = createMiniDomEnv({ pathname: '/SpaceX/status/2135780179980992920' });

  const actionBar = h('div', { role: 'group' }, [
    h('div', { class: 'min-w-0 flex-1', 'data-engagement-action': 'reply' }, [
      h('button', {}, [h('span', { class: 'x-engagement-pill h-10' })])
    ]),
    h('div', { class: 'min-w-0 flex-1', 'data-engagement-action': 'retweet' }, [
      h('button', {}, [h('span', { class: 'x-engagement-pill h-10' })])
    ]),
    h('div', { class: 'min-w-0 flex-1', 'data-engagement-action': 'like' }, [
      h('button', {}, [h('span', { class: 'x-engagement-pill h-10' })])
    ]),
    h('div', { class: 'min-w-0 flex-1', 'data-engagement-action': 'bookmark' }, [
      h('button', {}, [h('span', { class: 'x-engagement-pill h-10' })])
    ]),
    h('button', { type: 'button', 'data-engagement-action': 'share' }, [
      h('span', { class: 'x-engagement-pill h-10 w-10' })
    ])
  ]);
  const video1 = h('video', { poster: 'https://pbs.twimg.com/amplify_video_thumb/111000111/img/a?format=webp' });
  video1.paused = true;
  const video2 = h('video', { poster: 'https://pbs.twimg.com/amplify_video_thumb/222000222/img/b?format=webp' });
  video2.paused = false; // second carousel video is currently playing

  const focalArticle = h('article', { class: 'flex flex-col gap-1' }, [
    h('div', { class: '@container/post flex flex-col gap-2' }, [
      h('div', { 'aria-label': 'Video', role: 'group' }, [video1]),
      h('div', { 'aria-label': 'Video', role: 'group' }, [video2]),
      h('div', { class: 'mt-3' }, [actionBar])
    ])
  ]);
  body.appendChild(focalArticle);

  const resolved = api.findPostContainer(focalArticle);
  assert.equal(resolved, focalArticle);
  api.processTweetArticle(resolved);

  const slots = actionBar.querySelectorAll('.xvault-action-slot');
  assert.equal(slots.length, 1);
  assert.equal(actionBar.lastElementChild, slots[0], 'Appends after Share as :last-child on focal post');
  assert.equal(slots[0].getAttribute('data-ui'), 'xds-focal');

  const meta = api.extractTweetMeta(focalArticle);
  assert.equal(meta.author, 'SpaceX');
  assert.equal(meta.tweetId, '2135780179980992920');
  assert.equal(meta.mediaId, '222000222', 'Selects actively playing carousel video');
});

test('New x.com UI respects embedded-tweet-frame boundaries for both outer videos and quoted videos', () => {
  const { api, body, h } = createMiniDomEnv();

  // Case 1: Outer post has its own video AND quotes another video -> prefers outer video + outer metadata
  const outerWithOwnVideo = h('article', { class: 'group/post' }, [
    h('div', { role: 'link', 'data-href': '/outer_author/status/1111111111' }),
    h('video', { poster: 'https://pbs.twimg.com/ext_tw_video_thumb/555000111/pu/img/a.jpg' }),
    h('div', { 'data-slot': 'embedded-tweet-frame' }, [
      h('article', {}, [
        h('div', { role: 'link', 'data-href': '/quoted_author/status/2222222222' }),
        h('video', { poster: 'https://pbs.twimg.com/ext_tw_video_thumb/999000222/pu/img/b.jpg' })
      ])
    ]),
    h('div', { role: 'group' }, [
      h('div', { 'data-engagement-action': 'like' }),
      h('div', { 'data-engagement-action': 'share' })
    ])
  ]);
  body.appendChild(outerWithOwnVideo);
  api.processTweetArticle(outerWithOwnVideo);
  const meta1 = api.extractTweetMeta(outerWithOwnVideo);
  assert.equal(meta1.author, 'outer_author');
  assert.equal(meta1.tweetId, '1111111111');
  assert.equal(meta1.mediaId, '555000111');

  // Case 2: Outer post has NO video of its own, quotes a video -> still injects button & extracts quoted video
  const quoteVideoOnly = h('article', { class: 'group/post' }, [
    h('div', { role: 'link', 'data-href': '/quoter/status/3333333333' }),
    h('div', { 'data-slot': 'embedded-tweet-frame' }, [
      h('article', {}, [
        h('div', { role: 'link', 'data-href': '/orig_video/status/4444444444' }),
        h('img', { src: 'https://pbs.twimg.com/amplify_video_thumb/777888999/img/poster.jpg' })
      ])
    ]),
    h('div', { role: 'group' }, [
      h('div', { 'data-engagement-action': 'reply' }),
      h('div', { 'data-engagement-action': 'bookmark' })
    ])
  ]);
  body.appendChild(quoteVideoOnly);
  api.processTweetArticle(quoteVideoOnly);
  assert.equal(quoteVideoOnly.querySelectorAll('.xvault-action-slot').length, 1);
  const meta2 = api.extractTweetMeta(quoteVideoOnly);
  assert.equal(meta2.author, 'quoter');
  assert.equal(meta2.tweetId, '3333333333');
  assert.equal(meta2.mediaId, '777888999');
});

test('New x.com UI handles action bars without role="group", media dialogs, and ignores text-only posts', () => {
  const { api, body, h } = createMiniDomEnv({ pathname: '/modal_author/status/888877776666/video/1' });

  // Media dialog without <article> and action bar without role="group"
  const bar = h('div', { class: 'flex items-center justify-between' }, [
    h('div', { 'data-engagement-action': 'reply' }),
    h('div', { 'data-engagement-action': 'like' }),
    h('div', { 'data-engagement-action': 'share' })
  ]);
  const videoEl = h('video', { poster: 'https://pbs.twimg.com/tweet_video_thumb/GifKey_123.jpg' });
  const dialog = h('div', { role: 'dialog', 'aria-modal': 'true' }, [videoEl, bar]);
  body.appendChild(dialog);

  const resolved = api.findPostContainer(videoEl);
  assert.equal(resolved, dialog);
  api.processTweetArticle(resolved);
  assert.equal(bar.querySelectorAll('.xvault-action-slot').length, 1);

  const meta = api.extractTweetMeta(dialog);
  assert.equal(meta.author, 'modal_author');
  assert.equal(meta.tweetId, '888877776666');
  assert.equal(meta.mediaId, 'GifKey_123');

  // Text-only post gets zero download buttons
  const textOnly = h('article', { class: 'group/post' }, [
    h('div', { text: 'Just text, no video' }),
    h('div', { role: 'group' }, [
      h('div', { 'data-engagement-action': 'like' }),
      h('div', { 'data-engagement-action': 'share' })
    ])
  ]);
  body.appendChild(textOnly);
  api.processTweetArticle(textOnly);
  assert.equal(textOnly.querySelectorAll('.xvault-action-slot').length, 0);
});

test('Legacy x.com UI (article[data-testid="tweet"] + videoPlayer + bookmark) remains fully supported', () => {
  const { api, body, h } = createMiniDomEnv();

  const actionBar = h('div', { role: 'group' }, [
    h('button', { 'data-testid': 'reply' }),
    h('button', { 'data-testid': 'like' }),
    h('button', { 'data-testid': 'bookmark' }),
    h('button', { 'aria-label': 'Share post' })
  ]);
  const legacyArticle = h('article', { 'data-testid': 'tweet' }, [
    h('a', { href: '/nasa_demo/status/1847291047291047291' }),
    h('div', { 'data-testid': 'videoPlayer', 'data-media-id': '1847291047291047291' }, [h('video')]),
    actionBar
  ]);
  body.appendChild(legacyArticle);

  api.processTweetArticle(legacyArticle);
  const slots = actionBar.querySelectorAll('.xvault-action-slot');
  assert.equal(slots.length, 1);
  assert.equal(slots[0].getAttribute('data-ui'), 'legacy');
  assert.equal(actionBar.children[3], slots[0]);
});

console.log(`\nAll ${passed} tests passed!`);
