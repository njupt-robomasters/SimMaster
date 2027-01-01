/** Board-specific flash ranges belong to the engine. Reject malformed ELF images before enabling MCU use. */
export function isArmFirmware(bytes: Uint8Array): boolean {
  const headerSize = 52;
  const programSize = 32;
  if (bytes.length < headerSize) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (offset: number) => view.getUint16(offset, true);
  const u32 = (offset: number) => view.getUint32(offset, true);
  // ELF32, little endian, current ABI version, executable for ARM.
  if (view.getUint32(0) !== 0x7f454c46 || bytes[4] !== 1 || bytes[5] !== 1 || bytes[6] !== 1 ||
      u16(16) !== 2 || u16(18) !== 40 || u32(20) !== 1 || u16(40) !== headerSize || u16(42) !== programSize) {
    return false;
  }

  const entry = (u32(24) & ~1) >>> 0; // ARM Thumb entry points set bit 0.
  const table = u32(28);
  const count = u16(44);
  if (table < headerSize || table + count * programSize > bytes.length) return false;
  let hasEntry = false;
  for (let i = 0; i < count; i++) {
    const segment = table + i * programSize;
    if (u32(segment) !== 1) continue; // PT_LOAD
    const size = u32(segment + 16);
    if (!size) continue;
    if (size > u32(segment + 20) || u32(segment + 4) + size > bytes.length) return false;
    const start = u32(segment + 8);
    if ((u32(segment + 24) & 1) && start <= entry && entry < start + size) hasEntry = true;
  }
  return hasEntry;
}
