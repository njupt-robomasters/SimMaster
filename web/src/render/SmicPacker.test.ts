import { describe, expect, it } from 'vitest';
import {
  SMIC_HEADER_BYTES,
  SMIC_MAGIC,
  SmicCodec,
  type IndustrialFramePacket,
} from '@/contracts';
import {
  codecNameToSmicCodec,
  packSmicFrame,
  packSmicFrameInto,
  smicCodecToName,
  unpackSmicFrame,
} from './SmicPacker';

describe('SmicPacker (32-byte little-endian SMIC protocol)', () => {
  it('packs exact 32-byte little-endian header fields and payload bytes', () => {
    const payload = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
    const timestampNs = 1_765_432_109_876_543_210n; // > 32-bit uint64 timestamp
    const packet: IndustrialFramePacket = {
      seq: 42,
      timestampNs,
      width: 1280,
      height: 1024,
      codec: 'mjpeg',
      payload,
    };

    const packed = packSmicFrame(packet);
    expect(packed.byteLength).toBe(SMIC_HEADER_BYTES + payload.byteLength);

    const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
    expect(view.getUint32(0, true)).toBe(SMIC_MAGIC);
    expect(view.getUint32(4, true)).toBe(SmicCodec.Mjpeg);
    expect(view.getUint32(8, true)).toBe(1280);
    expect(view.getUint32(12, true)).toBe(1024);
    expect(view.getBigUint64(16, true)).toBe(timestampNs);
    expect(view.getUint32(24, true)).toBe(42);
    expect(view.getUint32(28, true)).toBe(payload.byteLength);
    expect(Array.from(packed.subarray(SMIC_HEADER_BYTES))).toEqual(Array.from(payload));
  });

  it('round-trips mjpeg, h264, rgba, and bayer_rg8 packets identically', () => {
    const codecs: IndustrialFramePacket['codec'][] = ['mjpeg', 'h264', 'rgba', 'bayer_rg8'];
    for (let i = 0; i < codecs.length; i++) {
      const codec = codecs[i];
      const payload = new Uint8Array(64);
      for (let b = 0; b < payload.length; b++) {
        payload[b] = (b * 37 + i * 11) & 0xff;
      }
      const original: IndustrialFramePacket = {
        seq: 1000 + i,
        timestampNs: 9_000_000_000_123_456n + BigInt(i),
        width: 640 + i * 160,
        height: 480 + i * 120,
        codec,
        payload,
      };

      const unpacked = unpackSmicFrame(packSmicFrame(original));
      expect(unpacked.seq).toBe(original.seq);
      expect(unpacked.timestampNs).toBe(original.timestampNs);
      expect(unpacked.width).toBe(original.width);
      expect(unpacked.height).toBe(original.height);
      expect(unpacked.codec).toBe(original.codec);
      expect(Array.from(unpacked.payload)).toEqual(Array.from(original.payload));
    }
  });

  it('maps codec enum values cleanly and rejects malformed SMIC packets', () => {
    expect(codecNameToSmicCodec('mjpeg')).toBe(SmicCodec.Mjpeg);
    expect(codecNameToSmicCodec('h264')).toBe(SmicCodec.H264);
    expect(codecNameToSmicCodec('rgba')).toBe(SmicCodec.Rgba8);
    expect(codecNameToSmicCodec('bayer_rg8')).toBe(SmicCodec.BayerRg8);
    expect(smicCodecToName(SmicCodec.Mjpeg)).toBe('mjpeg');
    expect(smicCodecToName(SmicCodec.H264)).toBe('h264');
    expect(smicCodecToName(SmicCodec.Rgba8)).toBe('rgba');
    expect(smicCodecToName(SmicCodec.BayerRg8)).toBe('bayer_rg8');
    expect(smicCodecToName(99)).toBeNull();

    // Too short
    expect(() => unpackSmicFrame(new Uint8Array(16))).toThrow(RangeError);

    // Invalid magic
    const badMagic = packSmicFrame({
      seq: 1,
      timestampNs: 1n,
      width: 640,
      height: 480,
      codec: 'mjpeg',
      payload: new Uint8Array([1, 2, 3]),
    });
    badMagic[0] ^= 0xff;
    expect(() => unpackSmicFrame(badMagic)).toThrow(/Invalid SMIC magic/);

    // Invalid codec
    const badCodec = packSmicFrame({
      seq: 1,
      timestampNs: 1n,
      width: 640,
      height: 480,
      codec: 'mjpeg',
      payload: new Uint8Array([1, 2, 3]),
    });
    new DataView(badCodec.buffer).setUint32(4, 77, true);
    expect(() => unpackSmicFrame(badCodec)).toThrow(/Unsupported SMIC codec/);

    // Payload length mismatch
    const truncated = packSmicFrame({
      seq: 1,
      timestampNs: 1n,
      width: 640,
      height: 480,
      codec: 'rgba',
      payload: new Uint8Array(16),
    }).subarray(0, SMIC_HEADER_BYTES + 8);
    expect(() => unpackSmicFrame(truncated)).toThrow(RangeError);
  });

  it('reuses backing buffer via packSmicFrameInto without per-frame allocations when capacity suffices', () => {
    const p1: IndustrialFramePacket = {
      seq: 7,
      timestampNs: 1000n,
      width: 16,
      height: 8,
      codec: 'rgba',
      payload: new Uint8Array(16 * 8 * 4).fill(0xab),
    };
    const r1 = packSmicFrameInto(p1, null);
    expect(r1.packet.byteLength).toBe(SMIC_HEADER_BYTES + p1.payload.byteLength);

    const p2: IndustrialFramePacket = {
      seq: 8,
      timestampNs: 2000n,
      width: 8,
      height: 4,
      codec: 'rgba',
      payload: new Uint8Array(8 * 4 * 4).fill(0x55),
    };
    const r2 = packSmicFrameInto(p2, r1.buffer);
    // Exact same backing ArrayBuffer reused with tightly sliced view!
    expect(r2.buffer).toBe(r1.buffer);
    expect(r2.packet.buffer).toBe(r1.buffer.buffer);
    expect(r2.packet.byteLength).toBe(SMIC_HEADER_BYTES + p2.payload.byteLength);

    const unpacked = unpackSmicFrame(r2.packet);
    expect(unpacked.seq).toBe(8);
    expect(unpacked.width).toBe(8);
    expect(unpacked.height).toBe(4);
    expect(unpacked.payload[0]).toBe(0x55);
  });
});
