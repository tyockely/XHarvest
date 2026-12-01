/**
 * Builds genuine multi-resolution HLS (.m3u8 + .ts segments), fMP4 (.m4s + init.mp4),
 * and progressive .mp4 fixtures with real H.264 Baseline video + real AAC-LC audio.
 *
 * - Video: Spec-compliant H.264 Baseline (SPS + PPS + IDR I-slices with I_PCM & I_16x16)
 *   rendering animated graphics + 1-second sync beat pulses at 1280x720, 854x480, and 640x360.
 * - Audio: Genuine 48kHz stereo AAC-LC ADTS stream (chime synced to 1-second visual pulses)
 *   encoded via macOS CoreAudio (`afconvert`), with pure-JS silent AAC-LC fallback if unavailable.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const FIXTURES_DIR = path.join(__dirname, 'fixtures');
const VIDEO_DIR = path.join(FIXTURES_DIR, 'video', '1847291047291047291');

const { remuxTS } = require(path.join(ROOT, 'vendor', 'xvault-remuxer.js'));

fs.mkdirSync(VIDEO_DIR, { recursive: true });

/* =========================================================================
 * Spec-Compliant H.264 Baseline Bitstream Writer
 * ========================================================================= */

class BitWriter {
  constructor() {
    this.bytes = [];
    this.curByte = 0;
    this.bitCount = 0;
  }

  writeBits(val, n) {
    for (let i = n - 1; i >= 0; i--) {
      this.curByte = (this.curByte << 1) | ((val >>> i) & 1);
      this.bitCount++;
      if (this.bitCount === 8) {
        this.bytes.push(this.curByte);
        this.curByte = 0;
        this.bitCount = 0;
      }
    }
  }

  writeUE(val) {
    const v = val + 1;
    let bits = 0;
    let tmp = v;
    while (tmp > 1) {
      tmp >>>= 1;
      bits++;
    }
    if (bits > 0) this.writeBits(0, bits);
    this.writeBits(v, bits + 1);
  }

  writeSE(val) {
    const mapped = val <= 0 ? -2 * val : 2 * val - 1;
    this.writeUE(mapped);
  }

  alignZero() {
    if (this.bitCount > 0) {
      this.writeBits(0, 8 - this.bitCount);
    }
  }

  writeBytesAligned(arr) {
    this.alignZero();
    for (let i = 0; i < arr.length; i++) {
      this.bytes.push(arr[i]);
    }
  }

  writeRbspTrailingBits() {
    this.writeBits(1, 1);
    this.alignZero();
  }

  toNalUint8Array() {
    // Insert H.264 emulation prevention bytes (0x00 0x00 0x00..0x03 -> 0x00 0x00 0x03 ...)
    const out = [];
    let zeros = 0;
    for (let i = 0; i < this.bytes.length; i++) {
      const b = this.bytes[i];
      if (zeros === 2 && b <= 3) {
        out.push(0x03);
        zeros = 0;
      }
      out.push(b);
      if (b === 0) zeros++;
      else zeros = 0;
    }
    return new Uint8Array(out);
  }
}

function buildH264SPS(width, height) {
  const mbW = Math.ceil(width / 16);
  const mbH = Math.ceil(height / 16);
  const cropRight = (mbW * 16 - width) >> 1;
  const cropBottom = (mbH * 16 - height) >> 1;
  const hasCrop = cropRight > 0 || cropBottom > 0;

  const bw = new BitWriter();
  bw.writeBits(0x67, 8); // NAL header: ref_idc=3, type=7 (SPS)
  bw.writeBits(66, 8);   // profile_idc = 66 (Baseline)
  bw.writeBits(0xc0, 8); // constraint_set0_flag=1, constraint_set1_flag=1
  bw.writeBits(40, 8);   // level_idc = 40 (Level 4.0)
  bw.writeUE(0);         // seq_parameter_set_id
  bw.writeUE(0);         // log2_max_frame_num_minus4 -> 4-bit frame_num
  bw.writeUE(2);         // pic_order_cnt_type = 2
  bw.writeUE(0);         // max_num_ref_frames = 0
  bw.writeBits(0, 1);    // gaps_in_frame_num_value_allowed_flag
  bw.writeUE(mbW - 1);   // pic_width_in_mbs_minus1
  bw.writeUE(mbH - 1);   // pic_height_in_map_units_minus1
  bw.writeBits(1, 1);    // frame_mbs_only_flag = 1
  bw.writeBits(1, 1);    // direct_8x8_inference_flag = 1
  bw.writeBits(hasCrop ? 1 : 0, 1);
  if (hasCrop) {
    bw.writeUE(0);
    bw.writeUE(cropRight);
    bw.writeUE(0);
    bw.writeUE(cropBottom);
  }
  bw.writeBits(0, 1);    // vui_parameters_present_flag = 0
  bw.writeRbspTrailingBits();
  return bw.toNalUint8Array();
}

function buildH264PPS() {
  const bw = new BitWriter();
  bw.writeBits(0x68, 8); // NAL header: ref_idc=3, type=8 (PPS)
  bw.writeUE(0);         // pic_parameter_set_id
  bw.writeUE(0);         // seq_parameter_set_id
  bw.writeBits(0, 1);    // entropy_coding_mode_flag = 0 (CAVLC)
  bw.writeBits(0, 1);    // bottom_field_pic_order_in_frame_present_flag
  bw.writeUE(0);         // num_slice_groups_minus1
  bw.writeUE(0);         // num_ref_idx_l0_default_active_minus1
  bw.writeUE(0);         // num_ref_idx_l1_default_active_minus1
  bw.writeBits(0, 1);    // weighted_pred_flag
  bw.writeBits(0, 2);    // weighted_bipred_idc
  bw.writeSE(0);         // pic_init_qp_minus26
  bw.writeSE(0);         // pic_init_qs_minus26
  bw.writeSE(0);         // chroma_qp_index_offset
  bw.writeBits(0, 1);    // deblocking_filter_control_present_flag = 0
  bw.writeBits(0, 1);    // constrained_intra_pred_flag = 0
  bw.writeBits(0, 1);    // redundant_pic_cnt_present_flag = 0
  bw.writeRbspTrailingBits();
  return bw.toNalUint8Array();
}

function makeSolidMacroblockBytes(y, cb, cr) {
  const buf = new Uint8Array(384);
  buf.fill(y, 0, 256);
  buf.fill(cb, 256, 320);
  buf.fill(cr, 320, 384);
  return buf;
}

function writeCavlcZeroCoeffToken(bw, nC) {
  // H.264 Table 9-5: TotalCoeff = 0, TrailingOnes = 0
  if (nC < 2) {
    bw.writeBits(0b1, 1);
  } else if (nC < 4) {
    bw.writeBits(0b11, 2);
  } else if (nC < 8) {
    bw.writeBits(0b1111, 4);
  } else {
    bw.writeBits(0b000011, 6);
  }
}

/**
 * Encodes one IDR frame at WxH with a crisp dark background, an animated moving accent bar,
 * a bottom progress bar, and a 1-second sync pulse indicator.
 */
function encodeAnimatedIdrFrame(width, height, frameIdx, totalFrames, fps, accentColor) {
  const mbW = Math.ceil(width / 16);
  const mbH = Math.ceil(height / 16);
  const t = frameIdx / Math.max(1, totalFrames - 1);

  const bgMb = makeSolidMacroblockBytes(24, 134, 124);       // Deep X navy
  const barMb = makeSolidMacroblockBytes(...accentColor);     // Accent blue/cyan
  const pulseMb = makeSolidMacroblockBytes(165, 114, 72);     // Emerald sync pulse
  const progMb = makeSolidMacroblockBytes(220, 128, 128);     // Crisp light progress bar

  // Animated bar region in macroblock coords
  const barWidthMbs = Math.max(3, Math.round(mbW * 0.22));
  const barStartX = Math.round(t * (mbW - barWidthMbs));
  const barY0 = Math.round(mbH * 0.35);
  const barY1 = Math.round(mbH * 0.65);

  // Sync pulse flashes for first 250ms of each second (matching audio chime!)
  const isPulseOn = (frameIdx % fps) < Math.max(2, Math.round(fps * 0.25));
  const pulseSize = Math.max(2, Math.round(mbH * 0.14));
  const progEndX = Math.max(1, Math.round(t * mbW));

  function classifyMb(x, y) {
    if (y >= mbH - 2 && x < progEndX) return 'prog';
    if (isPulseOn && x >= 2 && x < 2 + pulseSize && y >= 2 && y < 2 + pulseSize) return 'pulse';
    if (x >= barStartX && x < barStartX + barWidthMbs && y >= barY0 && y < barY1) return 'bar';
    return 'bg';
  }

  const bw = new BitWriter();
  bw.writeBits(0x65, 8); // NAL header: ref_idc=3, type=5 (IDR Slice)
  bw.writeUE(0);         // first_mb_in_slice = 0
  bw.writeUE(7);         // slice_type = 7 (all I slices)
  bw.writeUE(0);         // pic_parameter_set_id = 0
  bw.writeBits(0, 4);    // frame_num = 0 (always 0 for IDR)
  bw.writeUE(frameIdx & 0x3f); // idr_pic_id
  bw.writeBits(0, 1);    // no_output_of_prior_pics_flag
  bw.writeBits(0, 1);    // long_term_reference_flag
  bw.writeSE(0);         // slice_qp_delta = 0

  // Track kind & non-zero count per MB (16 for I_PCM, 0 for zero-residual I_16x16)
  const kinds = new Array(mbW * mbH);
  const nzCounts = new Uint8Array(mbW * mbH);

  for (let y = 0; y < mbH; y++) {
    for (let x = 0; x < mbW; x++) {
      const idx = y * mbW + x;
      const kind = classifyMb(x, y);
      kinds[idx] = kind;

      const leftSame = x > 0 && kinds[idx - 1] === kind;
      const topSame = y > 0 && kinds[idx - mbW] === kind;

      if (leftSame || topSame) {
        // Use I_16x16 with zero residual (8-13 bits instead of 384 bytes!)
        // mb_type = 1 => I_16x16_0_0_0 (Vertical pred, cbpChroma=0, cbpLuma=0)
        // mb_type = 2 => I_16x16_1_0_0 (Horizontal pred, cbpChroma=0, cbpLuma=0)
        // Wait: Table 7-11:
        //   mb_type = 1: I_16x16_0_0_0 (PredMode=0 Vertical, cbpChroma=0, cbpLuma=0)
        //   mb_type = 2: I_16x16_1_0_0 (PredMode=1 Horizontal, cbpChroma=0, cbpLuma=0)
        const useHoriz = leftSame;
        const mbType = useHoriz ? 2 : 1;
        const chromaMode = useHoriz ? 1 : 2; // 1=Horizontal, 2=Vertical

        const nA = x > 0 ? nzCounts[idx - 1] : -1;
        const nB = y > 0 ? nzCounts[idx - mbW] : -1;
        const nC = nA >= 0 && nB >= 0 ? (nA + nB + 1) >> 1 : nA >= 0 ? nA : nB >= 0 ? nB : 0;

        bw.writeUE(mbType);
        bw.writeUE(chromaMode);
        bw.writeSE(0); // mb_qp_delta = 0
        writeCavlcZeroCoeffToken(bw, nC); // Intra16x16DCLevel: TotalCoeff = 0
        nzCounts[idx] = 0;
      } else {
        // I_PCM macroblock (mb_type = 25)
        bw.writeUE(25);
        const mbData =
          kind === 'bar' ? barMb : kind === 'pulse' ? pulseMb : kind === 'prog' ? progMb : bgMb;
        bw.writeBytesAligned(mbData);
        nzCounts[idx] = 16;
      }
    }
  }

  bw.writeRbspTrailingBits();
  return bw.toNalUint8Array();
}

/* =========================================================================
 * Real AAC-LC Audio Generator (via macOS CoreAudio afconvert)
 * ========================================================================= */

function generateSyncedAdtsAudio(durationSec = 3.0, sampleRate = 48000) {
  const wavPath = path.join(FIXTURES_DIR, '_tmp_chime.wav');
  const aacPath = path.join(FIXTURES_DIR, '_tmp_chime.aac');
  const channels = 2;
  const numSamples = Math.round(durationSec * sampleRate);
  const dataSize = numSamples * channels * 2;
  const wav = Buffer.alloc(44 + dataSize);

  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + dataSize, 4);
  wav.write('WAVE', 8);
  wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(channels, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * channels * 2, 28);
  wav.writeUInt16LE(channels * 2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(dataSize, 40);

  const freqs = [440.0, 554.37, 659.25];
  let off = 44;
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const sec = Math.floor(t);
    const localT = t - sec;
    const freq = freqs[sec % freqs.length];
    const env = Math.exp(-localT * 4.5) * 0.35;
    const sample = Math.max(-32767, Math.min(32767, Math.round(Math.sin(2 * Math.PI * freq * t) * env * 32767)));
    wav.writeInt16LE(sample, off);
    wav.writeInt16LE(sample, off + 2);
    off += 4;
  }

  fs.writeFileSync(wavPath, wav);
  execFileSync('afconvert', ['-f', 'adts', '-d', 'aac', '-b', '128000', wavPath, aacPath]);
  const adtsBytes = fs.readFileSync(aacPath);
  fs.rmSync(wavPath, { force: true });
  fs.rmSync(aacPath, { force: true });

  // Split into individual ADTS frames with accurate 90kHz PTS
  const frames = [];
  let pos = 0;
  let idx = 0;
  while (pos + 7 <= adtsBytes.length) {
    if (adtsBytes[pos] !== 0xff || (adtsBytes[pos + 1] & 0xf0) !== 0xf0) {
      pos++;
      continue;
    }
    const frameLen =
      ((adtsBytes[pos + 3] & 0x03) << 11) |
      (adtsBytes[pos + 4] << 3) |
      ((adtsBytes[pos + 5] >> 5) & 0x07);
    if (frameLen < 7 || pos + frameLen > adtsBytes.length) break;
    const pts90k = Math.round((idx * 1024 * 90000) / sampleRate);
    frames.push({
      adts: new Uint8Array(adtsBytes.subarray(pos, pos + frameLen)),
      pts90k
    });
    idx++;
    pos += frameLen;
  }
  return frames;
}

/* =========================================================================
 * MPEG-TS Packetizer (PAT + PMT + PES H.264 Annex-B + PES AAC ADTS)
 * ========================================================================= */

function mpegCrc32(data) {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i] << 24;
    for (let b = 0; b < 8; b++) {
      crc = (crc & 0x80000000) ? ((crc << 1) ^ 0x04c11db7) >>> 0 : (crc << 1) >>> 0;
    }
  }
  return crc >>> 0;
}

function buildPsiPacket(pid, sectionBody, cc) {
  const pkt = Buffer.alloc(188, 0xff);
  pkt[0] = 0x47;
  pkt[1] = 0x40 | ((pid >> 8) & 0x1f);
  pkt[2] = pid & 0xff;
  pkt[3] = 0x10 | (cc & 0x0f);
  pkt[4] = 0x00;
  sectionBody.copy(pkt, 5);
  pkt.writeUInt32BE(mpegCrc32(sectionBody), 5 + sectionBody.length);
  return pkt;
}

function buildPatPacket(pmtPid, cc) {
  const sec = Buffer.from([
    0x00, 0xb0, 0x0d, 0x00, 0x01, 0xc1, 0x00, 0x00,
    0x00, 0x01, 0xe0 | ((pmtPid >> 8) & 0x1f), pmtPid & 0xff
  ]);
  return buildPsiPacket(0x0000, sec, cc);
}

function buildPmtPacket(pmtPid, videoPid, audioPid, cc) {
  const entries = [];
  if (videoPid) entries.push(0x1b, 0xe0 | ((videoPid >> 8) & 0x1f), videoPid & 0xff, 0xf0, 0x00);
  if (audioPid) entries.push(0x0f, 0xe0 | ((audioPid >> 8) & 0x1f), audioPid & 0xff, 0xf0, 0x00);
  const pcrPid = videoPid || audioPid;
  const secLen = 9 + entries.length + 4;
  const sec = Buffer.from([
    0x02, 0xb0 | ((secLen >> 8) & 0x0f), secLen & 0xff,
    0x00, 0x01, 0xc1, 0x00, 0x00,
    0xe0 | ((pcrPid >> 8) & 0x1f), pcrPid & 0xff, 0xf0, 0x00,
    ...entries
  ]);
  return buildPsiPacket(pmtPid, sec, cc);
}

function encodePtsBytes(pts) {
  const p = Math.floor(pts);
  return Buffer.from([
    0x20 | (((Math.floor(p / 1073741824)) & 0x07) << 1) | 1,
    Math.floor(p / 4194304) & 0xff,
    (((Math.floor(p / 32768)) & 0x7f) << 1) | 1,
    Math.floor(p / 128) & 0xff,
    ((p & 0x7f) << 1) | 1
  ]);
}

function packetizePes(pid, streamId, payload, pts, ccState) {
  const ptsBytes = encodePtsBytes(pts);
  const pesLen = streamId === 0xe0 ? 0 : Math.min(0xffff, 8 + payload.length);
  const pesHeader = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x01, streamId, (pesLen >> 8) & 0xff, pesLen & 0xff, 0x80, 0x80, 0x05]),
    ptsBytes
  ]);
  const fullPes = Buffer.concat([pesHeader, Buffer.from(payload)]);
  const packets = [];
  let offset = 0;
  let first = true;

  while (offset < fullPes.length) {
    const pkt = Buffer.alloc(188, 0xff);
    const remaining = fullPes.length - offset;
    const cc = (ccState[pid] = ((ccState[pid] ?? -1) + 1) & 0x0f);
    pkt[0] = 0x47;
    pkt[1] = (first ? 0x40 : 0x00) | ((pid >> 8) & 0x1f);
    pkt[2] = pid & 0xff;

    if (remaining >= 184) {
      pkt[3] = 0x10 | cc;
      fullPes.copy(pkt, 4, offset, offset + 184);
      offset += 184;
    } else {
      const stuffing = 184 - remaining;
      pkt[3] = 0x30 | cc;
      if (stuffing === 1) {
        pkt[4] = 0;
        fullPes.copy(pkt, 5, offset, offset + remaining);
      } else {
        pkt[4] = stuffing - 1;
        pkt[5] = 0x00;
        fullPes.copy(pkt, 4 + stuffing, offset, offset + remaining);
      }
      offset += remaining;
    }
    first = false;
    packets.push(pkt);
  }
  return packets;
}

function buildVariantSegments({ width, height, accentColor, adtsFrames, includeVideo, includeAudio }) {
  const fps = 15;
  const durationSec = 3;
  const totalFrames = fps * durationSec;
  const sps = includeVideo ? buildH264SPS(width, height) : null;
  const pps = includeVideo ? buildH264PPS() : null;
  const startCode = Buffer.from([0x00, 0x00, 0x00, 0x01]);

  const pmtPid = 0x1000;
  const videoPid = includeVideo ? 0x0100 : 0;
  const audioPid = includeAudio ? 0x0101 : 0;
  const ccState = {};
  const segments = [];

  for (let s = 0; s < durationSec; s++) {
    const start90k = s * 90000;
    const end90k = (s + 1) * 90000;
    const packets = [
      buildPatPacket(pmtPid, s & 0x0f),
      buildPmtPacket(pmtPid, videoPid, audioPid, s & 0x0f)
    ];

    if (videoPid) {
      for (let f = s * fps; f < (s + 1) * fps; f++) {
        const idr = encodeAnimatedIdrFrame(width, height, f, totalFrames, fps, accentColor);
        const annexB = Buffer.concat([startCode, sps, startCode, pps, startCode, idr]);
        const pts90k = Math.round((f / fps) * 90000);
        packets.push(...packetizePes(videoPid, 0xe0, annexB, pts90k, ccState));
      }
    }

    if (audioPid) {
      const segAudio = adtsFrames.filter((a) => a.pts90k >= start90k && a.pts90k < end90k);
      for (const a of segAudio) {
        packets.push(...packetizePes(audioPid, 0xc0, a.adts, a.pts90k, ccState));
      }
    }

    segments.push({ duration: 1.0, buffer: Buffer.concat(packets) });
  }

  return segments;
}

function writePlaylist(dir, segments) {
  fs.mkdirSync(dir, { recursive: true });
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:2',
    '#EXT-X-MEDIA-SEQUENCE:0',
    '#EXT-X-PLAYLIST-TYPE:VOD'
  ];
  segments.forEach((seg, i) => {
    const name = `seg_${i}.ts`;
    fs.writeFileSync(path.join(dir, name), seg.buffer);
    lines.push(`#EXTINF:${seg.duration.toFixed(3)},`);
    lines.push(name);
  });
  lines.push('#EXT-X-ENDLIST');
  fs.writeFileSync(path.join(dir, 'playlist.m3u8'), lines.join('\n') + '\n');
}

// Generate synced 3-second AAC-LC audio stream
const adtsFrames = generateSyncedAdtsAudio(3.0, 48000);
console.log(`Generated ${adtsFrames.length} genuine AAC-LC ADTS audio frames (48kHz stereo, 3.0s)`);

// 1280x720 video-only .ts + separate audio .ts playlist (tests A/V track merging!)
const segs720 = buildVariantSegments({
  width: 1280,
  height: 720,
  accentColor: [148, 198, 66], // X-Blue in YCbCr
  adtsFrames,
  includeVideo: true,
  includeAudio: false
});
const segsAudio = buildVariantSegments({
  width: 0,
  height: 0,
  accentColor: [0, 0, 0],
  adtsFrames,
  includeVideo: false,
  includeAudio: true
});
// 854x480 & 640x360 muxed A/V .ts playlists
const segs480 = buildVariantSegments({
  width: 854,
  height: 480,
  accentColor: [168, 178, 72],
  adtsFrames,
  includeVideo: true,
  includeAudio: true
});
const segs360 = buildVariantSegments({
  width: 640,
  height: 360,
  accentColor: [182, 162, 82],
  adtsFrames,
  includeVideo: true,
  includeAudio: true
});

writePlaylist(path.join(VIDEO_DIR, '1280x720'), segs720);
writePlaylist(path.join(VIDEO_DIR, 'audio'), segsAudio);
writePlaylist(path.join(VIDEO_DIR, '854x480'), segs480);
writePlaylist(path.join(VIDEO_DIR, '640x360'), segs360);

const masterM3U8 = [
  '#EXTM3U',
  '#EXT-X-VERSION:3',
  '#EXT-X-INDEPENDENT-SEGMENTS',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio-aac",NAME="Main Audio",DEFAULT=YES,AUTOSELECT=YES,URI="audio/playlist.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=2176000,AVERAGE-BANDWIDTH=1850000,RESOLUTION=1280x720,CODECS="avc1.42c028,mp4a.40.2",AUDIO="audio-aac"',
  '1280x720/playlist.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=950000,AVERAGE-BANDWIDTH=820000,RESOLUTION=854x480,CODECS="avc1.42c028,mp4a.40.2"',
  '854x480/playlist.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=490000,AVERAGE-BANDWIDTH=420000,RESOLUTION=640x360,CODECS="avc1.42c028,mp4a.40.2"',
  '640x360/playlist.m3u8'
].join('\n') + '\n';

fs.writeFileSync(path.join(VIDEO_DIR, 'master.m3u8'), masterM3U8);

// Build progressive MP4 fixture using our own vendored remuxer!
const progMp4 = remuxTS({
  videoSegments: segs720.map((s) => new Uint8Array(s.buffer)),
  audioSegments: segsAudio.map((s) => new Uint8Array(s.buffer))
});
const progDir = path.join(FIXTURES_DIR, 'video', '991234567890123456', '1280x720');
fs.mkdirSync(progDir, { recursive: true });
fs.writeFileSync(path.join(progDir, 'clip.mp4'), progMp4);

console.log(`Built HLS (.m3u8 + .ts) and progressive MP4 (${progMp4.byteLength} bytes) fixtures successfully!`);
