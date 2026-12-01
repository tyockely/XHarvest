/**
 * X-Vault Local Vendored HLS-to-MP4 Remuxer (v1.0.0)
 * Self-contained, zero-dependency ISO-BMFF MP4 muxer + MPEG-TS (.ts) & fMP4 (.m4s) demuxer.
 * Obeys Firefox MV3 CSP (no eval, no external CDNs, no WASM).
 *
 * Supported pipelines:
 *  - MPEG-TS (.ts) with H.264/AVC video and/or AAC ADTS audio (muxed or separate tracks) -> Progressive MP4
 *  - Fragmented MP4 (.m4s + init.mp4) with H.264/AVC and/or AAC (muxed or separate tracks) -> Progressive MP4
 */
(function (root) {
  'use strict';

  const AAC_SAMPLE_RATES = [
    96000, 88200, 64000, 48000, 44100, 32000, 24000,
    22050, 16000, 12000, 11025, 8000, 7350
  ];

  /* =========================================================================
   * Binary Utilities
   * ========================================================================= */

  function concatUint8Arrays(arrays) {
    let total = 0;
    for (let i = 0; i < arrays.length; i++) {
      if (arrays[i]) total += arrays[i].byteLength;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (let i = 0; i < arrays.length; i++) {
      if (arrays[i] && arrays[i].byteLength) {
        out.set(arrays[i], offset);
        offset += arrays[i].byteLength;
      }
    }
    return out;
  }

  function readU16(buf, off) {
    return ((buf[off] << 8) | buf[off + 1]) >>> 0;
  }

  function readU32(buf, off) {
    return (
      ((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0
    );
  }

  function readI32(buf, off) {
    return (buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3];
  }

  function readU64(buf, off) {
    const hi = readU32(buf, off);
    const lo = readU32(buf, off + 4);
    return hi * 4294967296 + lo;
  }

  function writeU16(buf, off, val) {
    buf[off] = (val >>> 8) & 0xff;
    buf[off + 1] = val & 0xff;
  }

  function writeU32(buf, off, val) {
    buf[off] = (val >>> 24) & 0xff;
    buf[off + 1] = (val >>> 16) & 0xff;
    buf[off + 2] = (val >>> 8) & 0xff;
    buf[off + 3] = val & 0xff;
  }

  function readFourCC(buf, off) {
    return String.fromCharCode(buf[off], buf[off + 1], buf[off + 2], buf[off + 3]);
  }

  function fourCCBytes(str) {
    return new Uint8Array([
      str.charCodeAt(0) & 0xff,
      str.charCodeAt(1) & 0xff,
      str.charCodeAt(2) & 0xff,
      str.charCodeAt(3) & 0xff
    ]);
  }

  function box(type, ...payloads) {
    let size = 8;
    for (let i = 0; i < payloads.length; i++) {
      if (payloads[i]) size += payloads[i].byteLength;
    }
    const out = new Uint8Array(size);
    writeU32(out, 0, size);
    out.set(fourCCBytes(type), 4);
    let offset = 8;
    for (let i = 0; i < payloads.length; i++) {
      if (payloads[i] && payloads[i].byteLength) {
        out.set(payloads[i], offset);
        offset += payloads[i].byteLength;
      }
    }
    return out;
  }

  function fullBox(type, version, flags, ...payloads) {
    const header = new Uint8Array(4);
    header[0] = version & 0xff;
    header[1] = (flags >>> 16) & 0xff;
    header[2] = (flags >>> 8) & 0xff;
    header[3] = flags & 0xff;
    return box(type, header, ...payloads);
  }

  /* =========================================================================
   * H.264 BitReader & SPS Parser
   * ========================================================================= */

  class BitReader {
    constructor(data) {
      this.data = data;
      this.byteOffset = 0;
      this.bitOffset = 0;
    }

    readBits(n) {
      let val = 0;
      for (let i = 0; i < n; i++) {
        if (this.byteOffset >= this.data.length) return val;
        val = (val << 1) | ((this.data[this.byteOffset] >> (7 - this.bitOffset)) & 1);
        this.bitOffset++;
        if (this.bitOffset === 8) {
          this.bitOffset = 0;
          this.byteOffset++;
        }
      }
      return val >>> 0;
    }

    readUE() {
      let zeros = 0;
      while (this.byteOffset < this.data.length && this.readBits(1) === 0) {
        zeros++;
        if (zeros > 31) return 0;
      }
      if (zeros === 0) return 0;
      return ((1 << zeros) - 1 + this.readBits(zeros)) >>> 0;
    }

    readSE() {
      const val = this.readUE();
      return val & 1 ? (val + 1) >> 1 : -(val >> 1);
    }
  }

  function removeEmulationPrevention(nal) {
    const out = [];
    for (let i = 0; i < nal.length; i++) {
      if (i >= 2 && nal[i] === 0x03 && nal[i - 1] === 0x00 && nal[i - 2] === 0x00) {
        continue;
      }
      out.push(nal[i]);
    }
    return new Uint8Array(out);
  }

  function parseH264SPS(spsNal) {
    const rbsp = removeEmulationPrevention(spsNal);
    if (rbsp.length < 4) {
      return { width: 1280, height: 720, profileIdc: 66, profileCompat: 0, levelIdc: 31 };
    }
    const br = new BitReader(rbsp.subarray(1)); // skip NAL header byte
    const profileIdc = br.readBits(8);
    const profileCompat = br.readBits(8);
    const levelIdc = br.readBits(8);
    br.readUE(); // seq_parameter_set_id

    let chromaFormatIdc = 1;
    const highProfiles = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);
    if (highProfiles.has(profileIdc)) {
      chromaFormatIdc = br.readUE();
      if (chromaFormatIdc === 3) {
        br.readBits(1); // separate_colour_plane_flag
      }
      br.readUE(); // bit_depth_luma_minus8
      br.readUE(); // bit_depth_chroma_minus8
      br.readBits(1); // qpprime_y_zero_transform_bypass_flag
      const scalingMatrixPresent = br.readBits(1);
      if (scalingMatrixPresent) {
        const count = chromaFormatIdc !== 3 ? 8 : 12;
        for (let i = 0; i < count; i++) {
          const listPresent = br.readBits(1);
          if (listPresent) {
            const sizeOfList = i < 6 ? 16 : 64;
            let lastScale = 8;
            let nextScale = 8;
            for (let j = 0; j < sizeOfList; j++) {
              if (nextScale !== 0) {
                const delta = br.readSE();
                nextScale = (lastScale + delta + 256) % 256;
              }
              lastScale = nextScale === 0 ? lastScale : nextScale;
            }
          }
        }
      }
    }

    br.readUE(); // log2_max_frame_num_minus4
    const picOrderCntType = br.readUE();
    if (picOrderCntType === 0) {
      br.readUE(); // log2_max_pic_order_cnt_lsb_minus4
    } else if (picOrderCntType === 1) {
      br.readBits(1);
      br.readSE();
      br.readSE();
      const numRefFramesInCycle = br.readUE();
      for (let i = 0; i < numRefFramesInCycle; i++) br.readSE();
    }

    br.readUE(); // max_num_ref_frames
    br.readBits(1); // gaps_in_frame_num_value_allowed_flag
    const picWidthInMbsMinus1 = br.readUE();
    const picHeightInMapUnitsMinus1 = br.readUE();
    const frameMbsOnlyFlag = br.readBits(1);
    if (!frameMbsOnlyFlag) {
      br.readBits(1); // mb_adaptive_frame_field_flag
    }
    br.readBits(1); // direct_8x8_inference_flag
    const frameCroppingFlag = br.readBits(1);
    let cropLeft = 0, cropRight = 0, cropTop = 0, cropBottom = 0;
    if (frameCroppingFlag) {
      cropLeft = br.readUE();
      cropRight = br.readUE();
      cropTop = br.readUE();
      cropBottom = br.readUE();
    }

    const subWidthC = chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1;
    const subHeightC = chromaFormatIdc === 1 ? 2 : 1;
    const cropUnitX = chromaFormatIdc === 0 ? 1 : subWidthC;
    const cropUnitY = (chromaFormatIdc === 0 ? 1 : subHeightC) * (2 - frameMbsOnlyFlag);

    const width = (picWidthInMbsMinus1 + 1) * 16 - (cropLeft + cropRight) * cropUnitX;
    const height =
      (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16 -
      (cropTop + cropBottom) * cropUnitY;

    return {
      width: width > 0 ? width : 1280,
      height: height > 0 ? height : 720,
      profileIdc,
      profileCompat,
      levelIdc
    };
  }

  /* =========================================================================
   * MPEG-TS (.ts) Demuxer
   * ========================================================================= */

  function parsePesTimestamp(buf, offset) {
    const b0 = buf[offset];
    const b1 = buf[offset + 1];
    const b2 = buf[offset + 2];
    const b3 = buf[offset + 3];
    const b4 = buf[offset + 4];
    const pts =
      ((b0 & 0x0e) * 536870912) + // << 29
      ((b1 & 0xff) * 4194304) +   // << 22
      ((b2 & 0xfe) * 16384) +     // << 14
      ((b3 & 0xff) * 128) +       // << 7
      ((b4 & 0xfe) >> 1);
    return pts;
  }

  function splitAnnexBNals(data) {
    const nals = [];
    const len = data.length;
    let i = 0;

    function findStartCode(start) {
      for (let pos = start; pos < len - 2; pos++) {
        if (data[pos] === 0 && data[pos + 1] === 0) {
          if (data[pos + 2] === 1) return { pos, size: 3 };
          if (pos + 3 < len && data[pos + 2] === 0 && data[pos + 3] === 1) {
            return { pos, size: 4 };
          }
        }
      }
      return null;
    }

    let first = findStartCode(0);
    while (first) {
      const nalStart = first.pos + first.size;
      const next = findStartCode(nalStart);
      const nalEnd = next ? next.pos : len;
      if (nalEnd > nalStart) {
        nals.push(data.subarray(nalStart, nalEnd));
      }
      first = next;
    }
    return nals;
  }

  function demuxMpegTS(segments) {
    const videoSamples = [];
    const audioSamples = [];
    let sps = null;
    let pps = null;
    let audioConfig = null;

    let pmtPid = -1;
    let videoPid = -1;
    let audioPid = -1;

    // Accumulators for active PES packets
    let currentVideoChunks = [];
    let currentAudioChunks = [];

    function flushVideoPes() {
      if (currentVideoChunks.length === 0) return;
      const pes = concatUint8Arrays(currentVideoChunks);
      currentVideoChunks = [];
      if (pes.length < 9) return;
      if (pes[0] !== 0x00 || pes[1] !== 0x00 || pes[2] !== 0x01) return;

      const flags = pes[7];
      const headerLen = pes[8];
      const payloadStart = 9 + headerLen;
      if (payloadStart >= pes.length) return;

      let pts = 0;
      let dts = 0;
      if ((flags & 0xc0) === 0x80 && pes.length >= 14) {
        pts = parsePesTimestamp(pes, 9);
        dts = pts;
      } else if ((flags & 0xc0) === 0xc0 && pes.length >= 19) {
        pts = parsePesTimestamp(pes, 9);
        dts = parsePesTimestamp(pes, 14);
      }

      const payload = pes.subarray(payloadStart);
      const nals = splitAnnexBNals(payload);
      const avccParts = [];
      let isKeyframe = false;

      for (let i = 0; i < nals.length; i++) {
        const nal = nals[i];
        if (!nal.length) continue;
        const nalType = nal[0] & 0x1f;
        if (nalType === 7) {
          if (!sps) sps = new Uint8Array(nal);
          continue;
        }
        if (nalType === 8) {
          if (!pps) pps = new Uint8Array(nal);
          continue;
        }
        if (nalType === 9 || nalType === 12) {
          // Skip Access Unit Delimiter & Filler
          continue;
        }
        if (nalType === 5) {
          isKeyframe = true;
        }
        const part = new Uint8Array(4 + nal.length);
        writeU32(part, 0, nal.length);
        part.set(nal, 4);
        avccParts.push(part);
      }

      if (avccParts.length > 0) {
        videoSamples.push({
          data: concatUint8Arrays(avccParts),
          pts,
          dts,
          isKeyframe
        });
      }
    }

    function flushAudioPes() {
      if (currentAudioChunks.length === 0) return;
      const pes = concatUint8Arrays(currentAudioChunks);
      currentAudioChunks = [];
      if (pes.length < 9) return;
      if (pes[0] !== 0x00 || pes[1] !== 0x00 || pes[2] !== 0x01) return;

      const flags = pes[7];
      const headerLen = pes[8];
      const payloadStart = 9 + headerLen;
      if (payloadStart >= pes.length) return;

      let basePts = 0;
      if ((flags & 0x80) === 0x80 && pes.length >= 14) {
        basePts = parsePesTimestamp(pes, 9);
      }

      const payload = pes.subarray(payloadStart);
      parseAdtsPayload(payload, basePts);
    }

    function parseAdtsPayload(payload, basePts) {
      let offset = 0;
      let frameIndex = 0;
      while (offset + 7 <= payload.length) {
        if (payload[offset] !== 0xff || (payload[offset + 1] & 0xf0) !== 0xf0) {
          offset++;
          continue;
        }
        const protectionAbsent = payload[offset + 1] & 0x01;
        const headerLen = protectionAbsent ? 7 : 9;
        const profile = ((payload[offset + 2] >> 6) & 0x03) + 1; // 2 = AAC-LC
        const sampleRateIndex = (payload[offset + 2] >> 2) & 0x0f;
        const channelConfig =
          ((payload[offset + 2] & 0x01) << 2) | ((payload[offset + 3] >> 6) & 0x03);
        const frameLength =
          ((payload[offset + 3] & 0x03) << 11) |
          (payload[offset + 4] << 3) |
          ((payload[offset + 5] >> 5) & 0x07);

        if (frameLength < headerLen || offset + frameLength > payload.length) {
          break;
        }

        const sampleRate = AAC_SAMPLE_RATES[sampleRateIndex] || 48000;
        if (!audioConfig) {
          const asc = new Uint8Array(2);
          asc[0] = ((profile & 0x1f) << 3) | ((sampleRateIndex >> 1) & 0x07);
          asc[1] = ((sampleRateIndex & 0x01) << 7) | ((channelConfig & 0x0f) << 3);
          audioConfig = {
            profile,
            sampleRateIndex,
            sampleRate,
            channelCount: channelConfig || 2,
            audioSpecificConfig: asc
          };
        }

        const rawAac = new Uint8Array(payload.subarray(offset + headerLen, offset + frameLength));
        const frameDuration90k = (1024 * 90000) / sampleRate;
        const pts = Math.round(basePts + frameIndex * frameDuration90k);
        audioSamples.push({
          data: rawAac,
          pts,
          dts: pts,
          isKeyframe: true
        });
        frameIndex++;
        offset += frameLength;
      }
    }

    for (let s = 0; s < segments.length; s++) {
      const seg = segments[s];
      if (!seg || seg.length === 0) continue;

      // Support raw ADTS AAC segments (when separate audio playlist serves .aac directly)
      if (seg[0] !== 0x47 && seg[0] === 0xff && (seg[1] & 0xf0) === 0xf0) {
        const lastPts = audioSamples.length
          ? audioSamples[audioSamples.length - 1].pts +
            Math.round((1024 * 90000) / (audioConfig ? audioConfig.sampleRate : 48000))
          : 0;
        parseAdtsPayload(seg, lastPts);
        continue;
      }

      // Find first 0x47 sync byte
      let pos = 0;
      while (pos < seg.length && seg[pos] !== 0x47) pos++;

      while (pos + 188 <= seg.length) {
        if (seg[pos] !== 0x47) {
          pos++;
          continue;
        }
        const pusi = (seg[pos + 1] & 0x40) !== 0;
        const pid = ((seg[pos + 1] & 0x1f) << 8) | seg[pos + 2];
        const afc = (seg[pos + 3] >> 4) & 0x03;

        let payloadOffset = pos + 4;
        if (afc === 2) {
          pos += 188;
          continue; // adaptation field only
        }
        if (afc === 3) {
          const adaptLen = seg[pos + 4];
          payloadOffset = pos + 5 + adaptLen;
        }
        if (payloadOffset >= pos + 188) {
          pos += 188;
          continue;
        }

        const payload = seg.subarray(payloadOffset, pos + 188);

        if (pid === 0x0000) {
          // PAT
          let ptr = pusi ? payload[0] + 1 : 0;
          if (ptr + 8 <= payload.length) {
            const sectionLen = ((payload[ptr + 1] & 0x0f) << 8) | payload[ptr + 2];
            const entriesEnd = Math.min(payload.length, ptr + 3 + sectionLen - 4);
            let p = ptr + 8;
            while (p + 4 <= entriesEnd) {
              const progNum = (payload[p] << 8) | payload[p + 1];
              const progPid = ((payload[p + 2] & 0x1f) << 8) | payload[p + 3];
              if (progNum !== 0) {
                pmtPid = progPid;
                break;
              }
              p += 4;
            }
          }
        } else if (pid === pmtPid && pmtPid >= 0) {
          // PMT
          let ptr = pusi ? payload[0] + 1 : 0;
          if (ptr + 12 <= payload.length) {
            const sectionLen = ((payload[ptr + 1] & 0x0f) << 8) | payload[ptr + 2];
            const progInfoLen = ((payload[ptr + 10] & 0x0f) << 8) | payload[ptr + 11];
            const entriesEnd = Math.min(payload.length, ptr + 3 + sectionLen - 4);
            let p = ptr + 12 + progInfoLen;
            while (p + 5 <= entriesEnd) {
              const streamType = payload[p];
              const elemPid = ((payload[p + 1] & 0x1f) << 8) | payload[p + 2];
              const esInfoLen = ((payload[p + 3] & 0x0f) << 8) | payload[p + 4];
              if (streamType === 0x1b && videoPid < 0) {
                videoPid = elemPid;
              } else if (streamType === 0x0f && audioPid < 0) {
                audioPid = elemPid;
              }
              p += 5 + esInfoLen;
            }
          }
        } else if (pid === videoPid && videoPid >= 0) {
          if (pusi) flushVideoPes();
          currentVideoChunks.push(payload);
        } else if (pid === audioPid && audioPid >= 0) {
          if (pusi) flushAudioPes();
          currentAudioChunks.push(payload);
        }

        pos += 188;
      }
    }

    flushVideoPes();
    flushAudioPes();

    return {
      video: videoSamples.length
        ? {
            timescale: 90000,
            sps,
            pps,
            spsInfo: sps ? parseH264SPS(sps) : { width: 1280, height: 720, profileIdc: 66, profileCompat: 0, levelIdc: 31 },
            samples: videoSamples
          }
        : null,
      audio: audioSamples.length && audioConfig
        ? {
            timescale: 90000,
            sampleRate: audioConfig.sampleRate,
            channelCount: audioConfig.channelCount,
            audioSpecificConfig: audioConfig.audioSpecificConfig,
            samples: audioSamples
          }
        : null
    };
  }

  /* =========================================================================
   * Fragmented MP4 (.m4s + init.mp4) Demuxer
   * ========================================================================= */

  function iterateBoxes(buf, start, end) {
    const boxes = [];
    let offset = start;
    while (offset + 8 <= end) {
      let size = readU32(buf, offset);
      const type = readFourCC(buf, offset + 4);
      let headerSize = 8;
      if (size === 1) {
        if (offset + 16 > end) break;
        size = readU64(buf, offset + 8);
        headerSize = 16;
      } else if (size === 0) {
        size = end - offset;
      }
      if (size < headerSize || offset + size > end) break;
      boxes.push({
        type,
        start: offset,
        headerSize,
        bodyStart: offset + headerSize,
        end: offset + size,
        size
      });
      offset += size;
    }
    return boxes;
  }

  function findBox(buf, start, end, type) {
    const boxes = iterateBoxes(buf, start, end);
    return boxes.find((b) => b.type === type) || null;
  }

  function parseFmp4Init(initData) {
    const tracks = new Map();
    const trexDefaults = new Map();
    const moov = findBox(initData, 0, initData.length, 'moov');
    if (!moov) return { tracks, trexDefaults };

    const moovChildren = iterateBoxes(initData, moov.bodyStart, moov.end);

    // Parse mvex/trex default values
    const mvex = moovChildren.find((b) => b.type === 'mvex');
    if (mvex) {
      for (const child of iterateBoxes(initData, mvex.bodyStart, mvex.end)) {
        if (child.type === 'trex') {
          const p = child.bodyStart + 4; // skip version+flags
          const trackId = readU32(initData, p);
          trexDefaults.set(trackId, {
            defaultSampleDescIndex: readU32(initData, p + 4),
            defaultSampleDuration: readU32(initData, p + 8),
            defaultSampleSize: readU32(initData, p + 12),
            defaultSampleFlags: readU32(initData, p + 16)
          });
        }
      }
    }

    for (const trak of moovChildren.filter((b) => b.type === 'trak')) {
      const tkhd = findBox(initData, trak.bodyStart, trak.end, 'tkhd');
      const mdia = findBox(initData, trak.bodyStart, trak.end, 'mdia');
      if (!tkhd || !mdia) continue;

      const tkhdVer = initData[tkhd.bodyStart];
      const trackId = tkhdVer === 1 ? readU32(initData, tkhd.bodyStart + 20) : readU32(initData, tkhd.bodyStart + 12);
      const widthOff = tkhdVer === 1 ? tkhd.bodyStart + 88 : tkhd.bodyStart + 76;
      const width = readU32(initData, widthOff) >>> 16;
      const height = readU32(initData, widthOff + 4) >>> 16;

      const mdhd = findBox(initData, mdia.bodyStart, mdia.end, 'mdhd');
      const hdlr = findBox(initData, mdia.bodyStart, mdia.end, 'hdlr');
      const minf = findBox(initData, mdia.bodyStart, mdia.end, 'minf');
      if (!mdhd || !hdlr || !minf) continue;

      const mdhdVer = initData[mdhd.bodyStart];
      const timescale = mdhdVer === 1 ? readU32(initData, mdhd.bodyStart + 20) : readU32(initData, mdhd.bodyStart + 12);
      const handlerType = readFourCC(initData, hdlr.bodyStart + 8);

      const stbl = findBox(initData, minf.bodyStart, minf.end, 'stbl');
      const stsd = stbl ? findBox(initData, stbl.bodyStart, stbl.end, 'stsd') : null;
      if (!stsd) continue;

      // Capture raw stsd box bytes to preserve exact codec descriptors (avcC / esds / mp4a / avc1)
      const rawStsd = new Uint8Array(initData.subarray(stsd.start, stsd.end));

      tracks.set(trackId, {
        trackId,
        type: handlerType === 'vide' ? 'video' : handlerType === 'soun' ? 'audio' : handlerType,
        timescale,
        width,
        height,
        rawStsd,
        samples: []
      });
    }

    return { tracks, trexDefaults };
  }

  function appendFmp4Fragments(initParsed, segments) {
    const { tracks, trexDefaults } = initParsed;

    for (let s = 0; s < segments.length; s++) {
      const buf = segments[s];
      if (!buf || buf.length < 8) continue;
      const topBoxes = iterateBoxes(buf, 0, buf.length);

      for (let bi = 0; bi < topBoxes.length; bi++) {
        if (topBoxes[bi].type !== 'moof') continue;
        const moof = topBoxes[bi];
        const mdat = topBoxes[bi + 1] && topBoxes[bi + 1].type === 'mdat' ? topBoxes[bi + 1] : null;
        if (!mdat) continue;

        const moofChildren = iterateBoxes(buf, moof.bodyStart, moof.end);
        for (const traf of moofChildren.filter((b) => b.type === 'traf')) {
          const trafChildren = iterateBoxes(buf, traf.bodyStart, traf.end);
          const tfhd = trafChildren.find((b) => b.type === 'tfhd');
          const tfdt = trafChildren.find((b) => b.type === 'tfdt');
          if (!tfhd) continue;

          const tfhdFlags =
            (buf[tfhd.bodyStart + 1] << 16) | (buf[tfhd.bodyStart + 2] << 8) | buf[tfhd.bodyStart + 3];
          const trackId = readU32(buf, tfhd.bodyStart + 4);
          const track = tracks.get(trackId);
          if (!track) continue;

          const trex = trexDefaults.get(trackId) || {
            defaultSampleDuration: 0,
            defaultSampleSize: 0,
            defaultSampleFlags: 0
          };

          let pos = tfhd.bodyStart + 8;
          let baseDataOffset = moof.start;
          if (tfhdFlags & 0x000001) {
            baseDataOffset = readU64(buf, pos);
            pos += 8;
          }
          if (tfhdFlags & 0x000002) pos += 4; // sample_description_index
          let defaultDuration = trex.defaultSampleDuration;
          if (tfhdFlags & 0x000008) {
            defaultDuration = readU32(buf, pos);
            pos += 4;
          }
          let defaultSize = trex.defaultSampleSize;
          if (tfhdFlags & 0x000010) {
            defaultSize = readU32(buf, pos);
            pos += 4;
          }
          let defaultFlags = trex.defaultSampleFlags;
          if (tfhdFlags & 0x000020) {
            defaultFlags = readU32(buf, pos);
            pos += 4;
          }

          let decodeTime = 0;
          if (tfdt) {
            const ver = buf[tfdt.bodyStart];
            decodeTime = ver === 1 ? readU64(buf, tfdt.bodyStart + 4) : readU32(buf, tfdt.bodyStart + 4);
          } else if (track.samples.length > 0) {
            const prev = track.samples[track.samples.length - 1];
            decodeTime = prev.dts + (prev.duration || defaultDuration);
          }

          let curOffset = mdat.bodyStart;
          for (const trun of trafChildren.filter((b) => b.type === 'trun')) {
            const ver = buf[trun.bodyStart];
            const flags =
              (buf[trun.bodyStart + 1] << 16) | (buf[trun.bodyStart + 2] << 8) | buf[trun.bodyStart + 3];
            const sampleCount = readU32(buf, trun.bodyStart + 4);
            let p = trun.bodyStart + 8;

            if (flags & 0x000001) {
              const dataOffset = readI32(buf, p);
              curOffset = baseDataOffset + dataOffset;
              p += 4;
            }
            let firstSampleFlags = defaultFlags;
            const hasFirstSampleFlags = Boolean(flags & 0x000004);
            if (hasFirstSampleFlags) {
              firstSampleFlags = readU32(buf, p);
              p += 4;
            }

            for (let i = 0; i < sampleCount; i++) {
              const dur = flags & 0x000100 ? readU32(buf, p) : defaultDuration;
              if (flags & 0x000100) p += 4;

              const size = flags & 0x000200 ? readU32(buf, p) : defaultSize;
              if (flags & 0x000200) p += 4;

              let sampleFlags = i === 0 && hasFirstSampleFlags ? firstSampleFlags : defaultFlags;
              if (flags & 0x000400) {
                sampleFlags = readU32(buf, p);
                p += 4;
              }

              let cto = 0;
              if (flags & 0x000800) {
                cto = ver === 1 ? readI32(buf, p) : readU32(buf, p);
                p += 4;
              }

              const isNonSync = ((sampleFlags >>> 16) & 0x01) !== 0;
              const isKeyframe = track.type === 'audio' ? true : !isNonSync;

              if (curOffset >= 0 && curOffset + size <= buf.length && size > 0) {
                track.samples.push({
                  data: new Uint8Array(buf.subarray(curOffset, curOffset + size)),
                  dts: decodeTime,
                  pts: decodeTime + cto,
                  duration: dur,
                  isKeyframe
                });
              }
              curOffset += size;
              decodeTime += dur;
            }
          }
        }
      }
    }
  }

  /* =========================================================================
   * Standard Progressive ISO-BMFF MP4 Muxer (ftyp + moov + mdat)
   * ========================================================================= */

  function buildAvcCBox(sps, pps) {
    const profileIdc = sps.length > 1 ? sps[1] : 0x42;
    const profileCompat = sps.length > 2 ? sps[2] : 0x00;
    const levelIdc = sps.length > 3 ? sps[3] : 0x1f;
    const payload = new Uint8Array(11 + sps.length + pps.length);
    let p = 0;
    payload[p++] = 1; // configurationVersion
    payload[p++] = profileIdc;
    payload[p++] = profileCompat;
    payload[p++] = levelIdc;
    payload[p++] = 0xff; // 6 bits reserved (111111) + lengthSizeMinusOne (3 => 4 bytes)
    payload[p++] = 0xe1; // 3 bits reserved (111) + numOfSPS (1)
    writeU16(payload, p, sps.length);
    p += 2;
    payload.set(sps, p);
    p += sps.length;
    payload[p++] = 1; // numOfPPS (1)
    writeU16(payload, p, pps.length);
    p += 2;
    payload.set(pps, p);
    return box('avcC', payload);
  }

  function buildVideoStsd(width, height, sps, pps) {
    const avc1Fixed = new Uint8Array(78);
    writeU16(avc1Fixed, 6, 1); // data_reference_index
    writeU16(avc1Fixed, 24, width);
    writeU16(avc1Fixed, 26, height);
    writeU32(avc1Fixed, 28, 0x00480000); // horizresolution 72 dpi
    writeU32(avc1Fixed, 32, 0x00480000); // vertresolution 72 dpi
    writeU16(avc1Fixed, 40, 1); // frame_count
    writeU16(avc1Fixed, 74, 0x0018); // depth
    writeU16(avc1Fixed, 76, 0xffff); // pre_defined = -1
    const avcC = buildAvcCBox(sps, pps);
    const avc1 = box('avc1', avc1Fixed, avcC);
    const entryCount = new Uint8Array(4);
    writeU32(entryCount, 0, 1);
    return fullBox('stsd', 0, 0, entryCount, avc1);
  }

  function buildEsdsBox(audioSpecificConfig) {
    const ascLen = audioSpecificConfig.length;
    const decSpecific = new Uint8Array(2 + ascLen);
    decSpecific[0] = 0x05; // DecoderSpecificInfoTag
    decSpecific[1] = ascLen;
    decSpecific.set(audioSpecificConfig, 2);

    const decConfig = new Uint8Array(15 + decSpecific.length);
    decConfig[0] = 0x04; // DecoderConfigDescrTag
    decConfig[1] = 13 + decSpecific.length;
    decConfig[2] = 0x40; // objectTypeIndication: MPEG-4 Audio (AAC)
    decConfig[3] = 0x15; // streamType=5 (audio), upStream=0, reserved=1
    // bufferSizeDB (3 bytes) = 0, maxBitrate = 128000, avgBitrate = 128000
    writeU32(decConfig, 7, 128000);
    writeU32(decConfig, 11, 128000);
    decConfig.set(decSpecific, 15);

    const slConfig = new Uint8Array([0x06, 0x01, 0x02]); // SLConfigDescrTag

    const esDescr = new Uint8Array(5 + decConfig.length + slConfig.length);
    esDescr[0] = 0x03; // ES_DescrTag
    esDescr[1] = 3 + decConfig.length + slConfig.length;
    esDescr[2] = 0x00;
    esDescr[3] = 0x02; // ES_ID
    esDescr[4] = 0x00; // flags
    esDescr.set(decConfig, 5);
    esDescr.set(slConfig, 5 + decConfig.length);

    return fullBox('esds', 0, 0, esDescr);
  }

  function buildAudioStsd(sampleRate, channelCount, audioSpecificConfig) {
    const mp4aFixed = new Uint8Array(28);
    writeU16(mp4aFixed, 6, 1); // data_reference_index
    writeU16(mp4aFixed, 16, channelCount || 2);
    writeU16(mp4aFixed, 18, 16); // sampleSize
    writeU32(mp4aFixed, 24, (sampleRate << 16) >>> 0); // 16.16 fixed point
    const esds = buildEsdsBox(audioSpecificConfig);
    const mp4a = box('mp4a', mp4aFixed, esds);
    const entryCount = new Uint8Array(4);
    writeU32(entryCount, 0, 1);
    return fullBox('stsd', 0, 0, entryCount, mp4a);
  }

  function buildMvhd(movieTimescale, duration) {
    const data = new Uint8Array(96);
    writeU32(data, 8, movieTimescale);
    writeU32(data, 12, Math.round(duration));
    writeU32(data, 16, 0x00010000); // rate 1.0
    writeU16(data, 20, 0x0100);     // volume 1.0
    // unity matrix
    writeU32(data, 32, 0x00010000);
    writeU32(data, 48, 0x00010000);
    writeU32(data, 64, 0x40000000);
    writeU32(data, 92, 3); // next_track_ID
    return fullBox('mvhd', 0, 0, data);
  }

  function buildTkhd(trackId, movieDuration, width, height, isAudio) {
    const data = new Uint8Array(80);
    writeU32(data, 8, trackId);
    writeU32(data, 16, Math.round(movieDuration));
    if (isAudio) {
      writeU16(data, 32, 0x0100); // volume 1.0
    }
    // unity matrix
    writeU32(data, 36, 0x00010000);
    writeU32(data, 52, 0x00010000);
    writeU32(data, 68, 0x40000000);
    if (!isAudio) {
      writeU32(data, 72, (width << 16) >>> 0);
      writeU32(data, 76, (height << 16) >>> 0);
    }
    // flags: 3 = enabled + in_movie
    return fullBox('tkhd', 0, 3, data);
  }

  function buildEdts(movieDuration, startOffsetMs, mediaTimeTicks) {
    const entries = [];
    if (startOffsetMs > 0) {
      entries.push({ segDur: Math.round(startOffsetMs), mediaTime: -1 });
    }
    entries.push({ segDur: Math.max(1, Math.round(movieDuration)), mediaTime: Math.max(0, Math.round(mediaTimeTicks)) });
    const data = new Uint8Array(4 + entries.length * 12);
    writeU32(data, 0, entries.length);
    for (let i = 0; i < entries.length; i++) {
      const off = 4 + i * 12;
      writeU32(data, off, entries[i].segDur);
      writeU32(data, off + 4, entries[i].mediaTime >>> 0);
      writeU32(data, off + 8, 0x00010000); // media_rate = 1.0
    }
    return box('edts', fullBox('elst', 0, 0, data));
  }

  function buildMdhd(timescale, duration) {
    const data = new Uint8Array(20);
    writeU32(data, 8, timescale);
    writeU32(data, 12, Math.round(duration));
    writeU16(data, 16, 0x55c4); // 'und' language
    return fullBox('mdhd', 0, 0, data);
  }

  function buildHdlr(handlerType, name) {
    const nameBytes = new Uint8Array(name.length + 1);
    for (let i = 0; i < name.length; i++) nameBytes[i] = name.charCodeAt(i);
    const data = new Uint8Array(20 + nameBytes.length);
    data.set(fourCCBytes(handlerType), 4);
    data.set(nameBytes, 20);
    return fullBox('hdlr', 0, 0, data);
  }

  function buildDinf() {
    const url = fullBox('url ', 0, 1); // self-contained flag
    const count = new Uint8Array(4);
    writeU32(count, 0, 1);
    return box('dinf', fullBox('dref', 0, 0, count, url));
  }

  function buildStts(durations) {
    const entries = [];
    for (let i = 0; i < durations.length; i++) {
      const d = Math.max(1, Math.round(durations[i]));
      if (entries.length > 0 && entries[entries.length - 1].delta === d) {
        entries[entries.length - 1].count++;
      } else {
        entries.push({ count: 1, delta: d });
      }
    }
    const data = new Uint8Array(4 + entries.length * 8);
    writeU32(data, 0, entries.length);
    for (let i = 0; i < entries.length; i++) {
      writeU32(data, 4 + i * 8, entries[i].count);
      writeU32(data, 8 + i * 8, entries[i].delta);
    }
    return fullBox('stts', 0, 0, data);
  }

  function buildCtts(ctos) {
    const entries = [];
    let hasNonZero = false;
    let hasNegative = false;
    for (let i = 0; i < ctos.length; i++) {
      const o = Math.round(ctos[i]);
      if (o !== 0) hasNonZero = true;
      if (o < 0) hasNegative = true;
      if (entries.length > 0 && entries[entries.length - 1].offset === o) {
        entries[entries.length - 1].count++;
      } else {
        entries.push({ count: 1, offset: o });
      }
    }
    if (!hasNonZero) return null;
    const data = new Uint8Array(4 + entries.length * 8);
    writeU32(data, 0, entries.length);
    for (let i = 0; i < entries.length; i++) {
      writeU32(data, 4 + i * 8, entries[i].count);
      writeU32(data, 8 + i * 8, entries[i].offset >>> 0);
    }
    return fullBox('ctts', hasNegative ? 1 : 0, 0, data);
  }

  function buildStss(samples) {
    const keyframes = [];
    for (let i = 0; i < samples.length; i++) {
      if (samples[i].isKeyframe) keyframes.push(i + 1);
    }
    if (keyframes.length === 0) keyframes.push(1);
    const data = new Uint8Array(4 + keyframes.length * 4);
    writeU32(data, 0, keyframes.length);
    for (let i = 0; i < keyframes.length; i++) {
      writeU32(data, 4 + i * 4, keyframes[i]);
    }
    return fullBox('stss', 0, 0, data);
  }

  function buildStsc(sampleCount) {
    // 1 chunk containing all samples of this track
    const data = new Uint8Array(16);
    writeU32(data, 0, 1);           // entry_count
    writeU32(data, 4, 1);           // first_chunk
    writeU32(data, 8, sampleCount); // samples_per_chunk
    writeU32(data, 12, 1);          // sample_description_index
    return fullBox('stsc', 0, 0, data);
  }

  function buildStsz(samples) {
    const data = new Uint8Array(8 + samples.length * 4);
    writeU32(data, 0, 0); // sample_size = 0 (variable)
    writeU32(data, 4, samples.length);
    for (let i = 0; i < samples.length; i++) {
      writeU32(data, 8 + i * 4, samples[i].data.byteLength);
    }
    return fullBox('stsz', 0, 0, data);
  }

  function buildStco(offset) {
    const data = new Uint8Array(8);
    writeU32(data, 0, 1);
    writeU32(data, 4, offset >>> 0);
    return fullBox('stco', 0, 0, data);
  }

  function computeTrackTiming(track) {
    const samples = track.samples;
    const durations = new Array(samples.length);
    const ctos = new Array(samples.length);

    if (track.isAudio && track.sampleRate && track.timescale === track.sampleRate) {
      for (let i = 0; i < samples.length; i++) {
        durations[i] = samples[i].duration || 1024;
        ctos[i] = 0;
      }
    } else {
      let fallbackDur = track.isAudio
        ? Math.round((1024 * track.timescale) / (track.sampleRate || 48000))
        : Math.round(track.timescale / 30);

      for (let i = 0; i < samples.length; i++) {
        let dur = samples[i].duration;
        if (!dur || dur <= 0) {
          if (i + 1 < samples.length) {
            const diff = samples[i + 1].dts - samples[i].dts;
            dur = diff > 0 && diff < track.timescale * 5 ? diff : fallbackDur;
          } else {
            dur = fallbackDur;
          }
        }
        fallbackDur = dur;
        durations[i] = dur;
        ctos[i] = (samples[i].pts || samples[i].dts) - samples[i].dts;
      }
    }

    const totalMediaDuration = durations.reduce((acc, d) => acc + d, 0);
    const firstPts = samples.length ? (samples[0].pts ?? samples[0].dts ?? 0) : 0;
    const firstDts = samples.length ? (samples[0].dts ?? 0) : 0;

    return {
      durations,
      ctos,
      totalMediaDuration,
      firstPtsSec: firstPts / track.timescale,
      firstDtsSec: firstDts / track.timescale,
      durationSec: totalMediaDuration / track.timescale
    };
  }

  /**
   * Muxes prepared video and/or audio tracks into a single standard progressive MP4.
   */
  function muxTracksToMP4({ videoTrack, audioTrack }) {
    const tracks = [];
    if (videoTrack && videoTrack.samples.length > 0) {
      tracks.push({ ...videoTrack, isAudio: false, trackId: 1 });
    }
    if (audioTrack && audioTrack.samples.length > 0) {
      tracks.push({ ...audioTrack, isAudio: true, trackId: tracks.length + 1 });
    }
    if (tracks.length === 0) {
      throw new Error('No decodable video or audio samples found in stream');
    }

    const movieTimescale = 1000;
    const timings = tracks.map(computeTrackTiming);

    // Determine common t=0 baseline for A/V sync
    const earliestSec = Math.min(...timings.map((t) => t.firstPtsSec));
    let movieDurationMs = 0;
    for (let i = 0; i < tracks.length; i++) {
      const startOffsetMs = Math.max(0, Math.round((timings[i].firstPtsSec - earliestSec) * 1000));
      const endMs = startOffsetMs + Math.round(timings[i].durationSec * 1000);
      if (endMs > movieDurationMs) movieDurationMs = endMs;
    }

    // Build ftyp
    const ftyp = box(
      'ftyp',
      fourCCBytes('isom'),
      new Uint8Array([0, 0, 2, 0]), // minor_version 512
      fourCCBytes('isom'),
      fourCCBytes('iso2'),
      fourCCBytes('avc1'),
      fourCCBytes('mp41')
    );

    // Concatenate per-track media bytes into mdat chunks
    const trackByteBuffers = tracks.map((t) => concatUint8Arrays(t.samples.map((s) => s.data)));
    const trackRelativeOffsets = [];
    let rel = 0;
    for (let i = 0; i < trackByteBuffers.length; i++) {
      trackRelativeOffsets.push(rel);
      rel += trackByteBuffers[i].byteLength;
    }

    function assembleMoov(mdatPayloadStartOffset) {
      const trakBoxes = tracks.map((track, idx) => {
        const timing = timings[idx];
        const startOffsetMs = Math.max(0, Math.round((timing.firstPtsSec - earliestSec) * 1000));
        const trackMovieDur = Math.max(1, Math.round(timing.durationSec * movieTimescale));
        const firstCto = Math.max(0, timing.ctos[0] || 0);

        const tkhd = buildTkhd(
          track.trackId,
          trackMovieDur + startOffsetMs,
          track.width || 0,
          track.height || 0,
          track.isAudio
        );
        const edts =
          startOffsetMs > 0 || firstCto > 0
            ? buildEdts(trackMovieDur, startOffsetMs, firstCto)
            : null;
        const mdhd = buildMdhd(track.timescale, timing.totalMediaDuration);
        const hdlr = buildHdlr(
          track.isAudio ? 'soun' : 'vide',
          track.isAudio ? 'SoundHandler' : 'VideoHandler'
        );
        const mediaHeader = track.isAudio
          ? fullBox('smhd', 0, 0, new Uint8Array(4))
          : fullBox('vmhd', 0, 1, new Uint8Array(8));
        const dinf = buildDinf();

        const stsd = track.rawStsd
          ? track.rawStsd
          : track.isAudio
            ? buildAudioStsd(track.sampleRate, track.channelCount, track.audioSpecificConfig)
            : buildVideoStsd(track.width, track.height, track.sps, track.pps);

        const stts = buildStts(timing.durations);
        const ctts = track.isAudio ? null : buildCtts(timing.ctos);
        const stss = track.isAudio ? null : buildStss(track.samples);
        const stsc = buildStsc(track.samples.length);
        const stsz = buildStsz(track.samples);
        const stco = buildStco(mdatPayloadStartOffset + trackRelativeOffsets[idx]);

        const stblChildren = [stsd, stts, ctts, stss, stsc, stsz, stco].filter(Boolean);
        const stbl = box('stbl', ...stblChildren);
        const minf = box('minf', mediaHeader, dinf, stbl);
        const mdia = box('mdia', mdhd, hdlr, minf);
        return box('trak', ...[tkhd, edts, mdia].filter(Boolean));
      });

      const mvhd = buildMvhd(movieTimescale, movieDurationMs);
      return box('moov', mvhd, ...trakBoxes);
    }

    // Two-pass faststart offset calculation: pass 1 measures exact moov size, pass 2 writes true stco offsets
    const dryMoov = assembleMoov(0);
    const mdatHeaderSize = 8;
    const mdatPayloadOffset = ftyp.byteLength + dryMoov.byteLength + mdatHeaderSize;
    const finalMoov = assembleMoov(mdatPayloadOffset);

    const mdatPayload = concatUint8Arrays(trackByteBuffers);
    const mdat = box('mdat', mdatPayload);

    return concatUint8Arrays([ftyp, finalMoov, mdat]);
  }

  /* =========================================================================
   * High-Level Public Remuxing API
   * ========================================================================= */

  /**
   * Remuxes MPEG-TS segments (video-only, muxed A/V, or separate video + audio segments) into MP4.
   * @param {object} opts
   * @param {Uint8Array[]} opts.videoSegments
   * @param {Uint8Array[]} [opts.audioSegments]
   * @returns {Uint8Array}
   */
  function remuxTS({ videoSegments = [], audioSegments = [] } = {}) {
    const primary = demuxMpegTS(videoSegments);
    let videoTrack = null;
    let audioTrack = null;

    if (primary.video && primary.video.sps && primary.video.pps) {
      videoTrack = {
        timescale: primary.video.timescale,
        width: primary.video.spsInfo.width,
        height: primary.video.spsInfo.height,
        sps: primary.video.sps,
        pps: primary.video.pps,
        samples: primary.video.samples
      };
    }

    function normalizeTsAudioTrack(audioDemux) {
      const sr = audioDemux.sampleRate || 48000;
      const samples = audioDemux.samples.map((s) => {
        const ticks = Math.round((s.pts / 90000) * sr);
        return {
          data: s.data,
          pts: ticks,
          dts: ticks,
          duration: 1024,
          isKeyframe: true
        };
      });
      return {
        timescale: sr,
        sampleRate: sr,
        channelCount: audioDemux.channelCount,
        audioSpecificConfig: audioDemux.audioSpecificConfig,
        samples
      };
    }

    if (audioSegments && audioSegments.length > 0) {
      const secondary = demuxMpegTS(audioSegments);
      if (secondary.audio) {
        audioTrack = normalizeTsAudioTrack(secondary.audio);
      }
    }

    if (!audioTrack && primary.audio) {
      audioTrack = normalizeTsAudioTrack(primary.audio);
    }

    return muxTracksToMP4({ videoTrack, audioTrack });
  }

  /**
   * Remuxes Fragmented MP4 (.m4s + init.mp4) segments (muxed or separate video + audio) into MP4.
   */
  function remuxFMP4({ videoInit, videoSegments = [], audioInit, audioSegments = [] } = {}) {
    let videoTrack = null;
    let audioTrack = null;

    if (videoInit) {
      const parsed = parseFmp4Init(videoInit);
      appendFmp4Fragments(parsed, videoSegments);
      for (const t of parsed.tracks.values()) {
        if (t.type === 'video' && !videoTrack && t.samples.length > 0) videoTrack = t;
        if (t.type === 'audio' && !audioTrack && t.samples.length > 0) audioTrack = t;
      }
    }

    if (audioInit && audioSegments.length > 0) {
      const parsedAudio = parseFmp4Init(audioInit);
      appendFmp4Fragments(parsedAudio, audioSegments);
      for (const t of parsedAudio.tracks.values()) {
        if (t.type === 'audio' && t.samples.length > 0) {
          audioTrack = t;
          break;
        }
      }
    }

    return muxTracksToMP4({ videoTrack, audioTrack });
  }

  /**
   * Unified entrypoint used by background.js.
   */
  function remuxHLS(options) {
    if (options.container === 'fmp4' || options.videoInit) {
      return remuxFMP4(options);
    }
    return remuxTS(options);
  }

  const exportsObj = {
    remuxTS,
    remuxFMP4,
    remuxHLS,
    demuxMpegTS,
    parseH264SPS,
    parseFmp4Init,
    muxTracksToMP4
  };

  root.XVaultRemuxer = exportsObj;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exportsObj;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
