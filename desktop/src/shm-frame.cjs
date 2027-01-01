'use strict';

/**
 * Matches the byte-exact 64-byte v2 `SharedFrameHeader` in `backend/render/platform/host.hpp`:
 *   0..3:   uint32 magic      = 0x534D4642 ('SMFB')
 *   4..7:   uint32 version    = 2
 *   8..11:  uint32 width
 *   12..15: uint32 height
 *   16..19: uint32 stride     (width * 4)
 *   20..23: uint32 format     (1 = BGRA8_UNORM)
 *   24..27: uint32 slotBytes  (stride * height aligned to 64 bytes)
 *   28..31: uint32 writeBeginSeq (low 32 bits, announced before touching a slot)
 *   32..39: uint64 frameSeq   (atomic monotonic sequence)
 *   40..43: uint32 activeSlot (0 or 1; matches frameSeq & 1)
 *   44..47: uint32 flags
 *   48..55: uint64 timestamp0 (viewport epoch:cameraSeq for slot 0, flags & 2)
 *   56..63: uint64 timestamp1 (viewport epoch:cameraSeq for slot 1, flags & 2)
 */

const SHM_MAGIC = 0x534d4642;
const SHM_VERSION = 2;
const SHM_FORMAT_BGRA8 = 1;
const SHM_FORMAT_RGBA8 = 2;
const SHM_HEADER_BYTES = 64;
const MAX_SLOT_BYTES = 0x7fffffc0;

const HEADER_OFFSETS = Object.freeze({
  magic: 0,
  version: 4,
  width: 8,
  height: 12,
  stride: 16,
  format: 20,
  slotBytes: 24,
  writeBeginSeq: 28,
  frameSeq: 32,
  activeSlot: 40,
  flags: 44,
  timestamp0: 48,
  timestamp1: 56,
});

function computeSlotBytes(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError('Invalid framebuffer dimensions.');
  }
  const raw = width * 4 * height;
  if (raw > MAX_SLOT_BYTES) {
    throw new RangeError('Framebuffer slot exceeds 2 GiB limit.');
  }
  return (raw + 63) & ~63;
}

function parseSharedFrameHeader(input) {
  let dv;
  if (input instanceof DataView) {
    dv = input;
  } else if (ArrayBuffer.isView(input)) {
    dv = new DataView(input.buffer, input.byteOffset, input.byteLength);
  } else if (input instanceof ArrayBuffer) {
    dv = new DataView(input);
  } else {
    throw new TypeError('Header source must be an ArrayBuffer, TypedArray, or DataView.');
  }
  if (dv.byteLength < SHM_HEADER_BYTES) {
    throw new RangeError(`Header buffer too small: ${dv.byteLength} < ${SHM_HEADER_BYTES}`);
  }
  return {
    magic: dv.getUint32(HEADER_OFFSETS.magic, true),
    version: dv.getUint32(HEADER_OFFSETS.version, true),
    width: dv.getUint32(HEADER_OFFSETS.width, true),
    height: dv.getUint32(HEADER_OFFSETS.height, true),
    stride: dv.getUint32(HEADER_OFFSETS.stride, true),
    format: dv.getUint32(HEADER_OFFSETS.format, true),
    slotBytes: dv.getUint32(HEADER_OFFSETS.slotBytes, true),
    writeBeginSeq: dv.getUint32(HEADER_OFFSETS.writeBeginSeq, true),
    frameSeq: dv.getBigUint64(HEADER_OFFSETS.frameSeq, true),
    activeSlot: dv.getUint32(HEADER_OFFSETS.activeSlot, true),
    flags: dv.getUint32(HEADER_OFFSETS.flags, true),
    timestamp0: dv.getBigUint64(HEADER_OFFSETS.timestamp0, true),
    timestamp1: dv.getBigUint64(HEADER_OFFSETS.timestamp1, true),
  };
}

function writeSharedFrameHeader(target, header) {
  const dv =
    target instanceof DataView
      ? target
      : ArrayBuffer.isView(target)
        ? new DataView(target.buffer, target.byteOffset, target.byteLength)
        : new DataView(target);
  if (dv.byteLength < SHM_HEADER_BYTES) {
    throw new RangeError(`Header buffer too small: ${dv.byteLength} < ${SHM_HEADER_BYTES}`);
  }
  dv.setUint32(HEADER_OFFSETS.magic, header.magic >>> 0, true);
  dv.setUint32(HEADER_OFFSETS.version, header.version >>> 0, true);
  dv.setUint32(HEADER_OFFSETS.width, header.width >>> 0, true);
  dv.setUint32(HEADER_OFFSETS.height, header.height >>> 0, true);
  dv.setUint32(HEADER_OFFSETS.stride, header.stride >>> 0, true);
  dv.setUint32(HEADER_OFFSETS.format, header.format >>> 0, true);
  dv.setUint32(HEADER_OFFSETS.slotBytes, header.slotBytes >>> 0, true);
  const frameSeq = BigInt(header.frameSeq ?? 0);
  dv.setUint32(HEADER_OFFSETS.writeBeginSeq, header.writeBeginSeq ?? Number(frameSeq & 0xffffffffn), true);
  dv.setBigUint64(HEADER_OFFSETS.frameSeq, frameSeq, true);
  dv.setUint32(HEADER_OFFSETS.activeSlot, (header.activeSlot || 0) >>> 0, true);
  dv.setUint32(HEADER_OFFSETS.flags, (header.flags || 0) >>> 0, true);
  dv.setBigUint64(HEADER_OFFSETS.timestamp0, BigInt(header.timestamp0 || 0), true);
  dv.setBigUint64(HEADER_OFFSETS.timestamp1, BigInt(header.timestamp1 || 0), true);
}

function validateSharedFrameHeader(hdr, expectedWidth, expectedHeight, expectedSlotBytes) {
  if (!hdr) return { ok: false, reason: 'Header missing.' };
  if (hdr.magic !== SHM_MAGIC) {
    return { ok: false, reason: `Invalid magic: 0x${hdr.magic.toString(16)}` };
  }
  if (hdr.version !== SHM_VERSION) {
    return { ok: false, reason: `Unsupported header version: ${hdr.version}` };
  }
  if (hdr.format !== SHM_FORMAT_BGRA8) {
    return { ok: false, reason: `Unsupported pixel format: ${hdr.format}` };
  }
  if (expectedWidth > 0 && hdr.width !== expectedWidth) {
    return { ok: false, reason: `Width mismatch: ${hdr.width} != ${expectedWidth}` };
  }
  if (expectedHeight > 0 && hdr.height !== expectedHeight) {
    return { ok: false, reason: `Height mismatch: ${hdr.height} != ${expectedHeight}` };
  }
  if (hdr.width === 0 || hdr.height === 0) {
    return { ok: false, reason: 'Zero framebuffer dimensions.' };
  }
  if (hdr.stride < hdr.width * 4) {
    return { ok: false, reason: `Invalid stride: ${hdr.stride} < ${hdr.width * 4}` };
  }
  if (expectedSlotBytes > 0 && hdr.slotBytes !== expectedSlotBytes) {
    return { ok: false, reason: `slotBytes mismatch: ${hdr.slotBytes} != ${expectedSlotBytes}` };
  }
  if (hdr.stride * hdr.height > hdr.slotBytes) {
    return { ok: false, reason: 'Surface size exceeds slotBytes.' };
  }
  return { ok: true, reason: null };
}

function convertBgraToRgba(src, srcOffset, dst, dstOffset, pixelCount) {
  for (let i = 0; i < pixelCount; i++) {
    const s = srcOffset + i * 4;
    const d = dstOffset + i * 4;
    const b = src[s];
    const g = src[s + 1];
    const r = src[s + 2];
    const a = src[s + 3];
    dst[d] = r;
    dst[d + 1] = g;
    dst[d + 2] = b;
    dst[d + 3] = a;
  }
}

function packRows(src, offset, dst, width, height, stride, convertToRgba) {
  const rowBytes = width * 4;
  if (stride === rowBytes) {
    if (convertToRgba) convertBgraToRgba(src, offset, dst, 0, width * height);
    else dst.set(src.subarray(offset, offset + rowBytes * height));
    return;
  }
  for (let y = 0; y < height; y++) {
    const start = offset + y * stride;
    if (convertToRgba) convertBgraToRgba(src, start, dst, y * rowBytes, width);
    else dst.set(src.subarray(start, start + rowBytes), y * rowBytes);
  }
}

// K+1 uses the other slot. K+2 can already be overwriting K before its publication.
// Compare the full publication sequence as well as the wrapping 32-bit write marker.
function slotStillValid(seqBefore, seqAfter, header) {
  const writeBegin = header.getUint32(HEADER_OFFSETS.writeBeginSeq, true);
  const distance = (writeBegin - Number(seqBefore & 0xffffffffn)) >>> 0;
  return distance <= 1 && (seqAfter === seqBefore || seqAfter === seqBefore + 1n);
}

// A display poll just after publication can see two new frames, then none on
// the next tick. Keep their order only while both slots are still complete.
function selectFrameSeq(header, published, lastSeq, preferNext) {
  if (preferNext && lastSeq !== 0n && published === lastSeq + 2n &&
      header.getUint32(HEADER_OFFSETS.writeBeginSeq, true) === Number(published & 0xffffffffn)) {
    return lastSeq + 1n;
  }
  return published;
}

function readLatestFrameFromMemory(memBytes, lastSeq, destBytes, options = {}) {
  if (!(memBytes instanceof Uint8Array)) {
    throw new TypeError('memBytes must be a Uint8Array.');
  }
  if (memBytes.byteLength < SHM_HEADER_BYTES) return null;

  const dv = new DataView(memBytes.buffer, memBytes.byteOffset, memBytes.byteLength);
  const hdr = parseSharedFrameHeader(dv);
  const width = options.width ?? hdr.width;
  const height = options.height ?? hdr.height;
  const stride = options.stride ?? hdr.stride;
  const slotBytes = options.slotBytes ?? hdr.slotBytes;
  const convertToRgba = options.convertToRgba !== false;
  const maxAttempts = options.maxAttempts ?? 3;
  const seqReader = options.readSeqOverride || null;
  const checkSlotParity = options.checkSlotParity !== false;

  const neededBytes = stride * height;
  if (neededBytes <= 0 || destBytes.byteLength < width * height * 4) {
    return null;
  }

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const seqBefore = seqReader
      ? BigInt(seqReader(attempt, 'before'))
      : dv.getBigUint64(HEADER_OFFSETS.frameSeq, true);
    if (seqBefore === 0n || seqBefore === BigInt(lastSeq)) {
      return null;
    }

    // Read active slot index and matching simulation timestamp
    const activeSlot = dv.getUint32(HEADER_OFFSETS.activeSlot, true) & 1;
    if (checkSlotParity && Number(seqBefore & 1n) !== activeSlot) continue;
    const copiedSeq = selectFrameSeq(dv, seqBefore, BigInt(lastSeq), options.preferNext && attempt === 0);
    const slot = copiedSeq === seqBefore ? activeSlot : 1 - activeSlot;
    const slotOffset = SHM_HEADER_BYTES + slot * slotBytes;
    if (slotOffset + neededBytes > memBytes.byteLength) {
      return null;
    }
    const tsOffset = slot === 0 ? HEADER_OFFSETS.timestamp0 : HEADER_OFFSETS.timestamp1;
    const timestampNs = dv.getBigUint64(tsOffset, true);

    packRows(memBytes, slotOffset, destBytes, width, height, stride, convertToRgba);

    const seqAfter = seqReader
      ? BigInt(seqReader(attempt, 'after'))
      : dv.getBigUint64(HEADER_OFFSETS.frameSeq, true);

    if (slotStillValid(copiedSeq, seqAfter, dv)) {
      return {
        seq: copiedSeq,
        slot,
        width,
        height,
        stride: width * 4,
        format: convertToRgba ? 'rgba8' : 'bgra8',
        timestampNs,
        droppedTearRetries: attempt,
      };
    }
  }

  return null;
}

module.exports = {
  SHM_MAGIC,
  SHM_VERSION,
  SHM_FORMAT_BGRA8,
  SHM_FORMAT_RGBA8,
  SHM_HEADER_BYTES,
  MAX_SLOT_BYTES,
  HEADER_OFFSETS,
  computeSlotBytes,
  parseSharedFrameHeader,
  writeSharedFrameHeader,
  validateSharedFrameHeader,
  convertBgraToRgba,
  readLatestFrameFromMemory,
  packRows,
  slotStillValid,
  selectFrameSeq,
};
