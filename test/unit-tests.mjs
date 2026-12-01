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

console.log(`\nAll ${passed} tests passed!`);
