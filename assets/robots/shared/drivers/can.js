export const tau = 2 * Math.PI

export function checkId(id, max = 0x7ff) {
  if (!Number.isInteger(id) || id < 0 || id > max) throw new RangeError('Invalid CAN ID')
  return id
}

export function int16(value) {
  return Math.min(32767, Math.max(-32768, Math.round(value)))
}

export function put16(data, offset, word) {
  data[offset] = word >> 8
  data[offset + 1] = word
}

export function encode(value, range, levels = 65535) {
  return Math.round((1 + Math.min(1, Math.max(-1, value / range))) * levels / 2)
}

export function decode(value, range, levels = 65535) {
  return (2 * value / levels - 1) * range
}

export function wrap(angle, period = tau) {
  return angle - Math.round(angle / period) * period
}
