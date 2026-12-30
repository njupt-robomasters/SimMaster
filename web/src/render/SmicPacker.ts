import {
  SMIC_HEADER_BYTES,
  SMIC_MAGIC,
  SmicCodec,
  type IndustrialFramePacket,
} from '@/contracts';

export function codecNameToSmicCodec(codec: IndustrialFramePacket['codec']): SmicCodec {
  switch (codec) {
    case 'mjpeg':
      return SmicCodec.Mjpeg;
    case 'h264':
      return SmicCodec.H264;
    case 'rgba':
      return SmicCodec.Rgba8;
    case 'bayer_rg8':
      return SmicCodec.BayerRg8;
  }
}

export function smicCodecToName(codec: number): IndustrialFramePacket['codec'] | null {
  switch (codec) {
    case SmicCodec.Mjpeg:
      return 'mjpeg';
    case SmicCodec.H264:
      return 'h264';
    case SmicCodec.Rgba8:
      return 'rgba';
    case SmicCodec.BayerRg8:
      return 'bayer_rg8';
    default:
      return null;
  }
}

/**
 * Pack an IndustrialFramePacket into the 32-byte little-endian SMIC binary wire format:
 *  0..3:   uint32 magic = 0x534D4943 ("SMIC")
 *  4..7:   uint32 codec (1 = MJPEG, 2 = H264 AnnexB, 3 = RGBA8)
 *  8..11:  uint32 width
 * 12..15:  uint32 height
 * 16..23:  uint64 timestampNs
 * 24..27:  uint32 seq
 * 28..31:  uint32 payloadLength
 * 32..end: payload bytes
 */
export function packSmicFrame(packet: IndustrialFramePacket): Uint8Array {
  return packSmicFrameInto(packet, null).packet;
}

/**
 * Zero-allocation SMIC packer reusing a caller-owned scratch buffer across frames.
 * Returns both the tightly sized packet view (`subarray(0, 32 + payloadLength)`) and
 * the backing buffer to retain for subsequent calls.
 */
export function packSmicFrameInto(
  packet: IndustrialFramePacket,
  reusableBuffer?: Uint8Array | null,
): { packet: Uint8Array; buffer: Uint8Array } {
  const payloadLen = packet.payload.byteLength;
  const totalBytes = SMIC_HEADER_BYTES + payloadLen;
  const backing =
    reusableBuffer && reusableBuffer.byteLength >= totalBytes
      ? reusableBuffer
      : new Uint8Array(totalBytes);
  const out = backing.byteLength === totalBytes ? backing : backing.subarray(0, totalBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  view.setUint32(0, SMIC_MAGIC, true);
  view.setUint32(4, codecNameToSmicCodec(packet.codec), true);
  view.setUint32(8, packet.width >>> 0, true);
  view.setUint32(12, packet.height >>> 0, true);
  view.setBigUint64(16, BigInt.asUintN(64, packet.timestampNs), true);
  view.setUint32(24, packet.seq >>> 0, true);
  view.setUint32(28, payloadLen >>> 0, true);

  out.set(packet.payload, SMIC_HEADER_BYTES);
  return { packet: out, buffer: backing };
}

/**
 * Unpack and validate a binary SMIC frame back into an IndustrialFramePacket.
 */
export function unpackSmicFrame(
  buffer: Uint8Array, options?: { borrowPayload?: boolean },
): IndustrialFramePacket {
  if (buffer.byteLength < SMIC_HEADER_BYTES) {
    throw new RangeError(
      `SMIC frame too short: expected at least ${SMIC_HEADER_BYTES} bytes, got ${buffer.byteLength}`,
    );
  }

  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const magic = view.getUint32(0, true);
  if (magic !== SMIC_MAGIC) {
    throw new Error(
      `Invalid SMIC magic: expected 0x${SMIC_MAGIC.toString(16)}, got 0x${magic.toString(16)}`,
    );
  }

  const codecId = view.getUint32(4, true);
  const codec = smicCodecToName(codecId);
  if (!codec) {
    throw new Error(`Unsupported SMIC codec id: ${codecId}`);
  }

  const width = view.getUint32(8, true);
  const height = view.getUint32(12, true);
  const timestampNs = view.getBigUint64(16, true);
  const seq = view.getUint32(24, true);
  const payloadLength = view.getUint32(28, true);

  if (buffer.byteLength !== SMIC_HEADER_BYTES + payloadLength) {
    throw new RangeError(
      `SMIC payload length mismatch: header declares ${payloadLength} bytes, buffer has ${
        buffer.byteLength - SMIC_HEADER_BYTES
      }`,
    );
  }

  const payload = options?.borrowPayload ? buffer.subarray(SMIC_HEADER_BYTES) : buffer.slice(SMIC_HEADER_BYTES);
  return {
    seq,
    timestampNs,
    width,
    height,
    codec,
    payload,
  };
}
