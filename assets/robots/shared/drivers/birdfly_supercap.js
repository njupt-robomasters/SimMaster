import { int16, put16 } from './can.js'

export function create() {
  return {
    spec: {
      capacitanceF: 7.0329492043, resistanceOhm: 0.032, fullVoltageV: 23.85, maxCurrentA: 10,
      efficiency: 0.95, timeoutMs: 100, feedbackMode: 'reply',
    },
    onCanRx({ id, extended, data }) {
      if (extended || id !== 0x61 || data.length !== 8) return null
      const watts = ((data[1] << 24 | data[2] << 16) >> 16) * 0.01
      return { enabled: Boolean(data[0] & 1), watts }
    },
    feedback(busVoltage, outputCurrent, terminalVoltage, current) {
      const data = new Uint8Array(8)
      put16(data, 0, int16(busVoltage * 1000))
      put16(data, 2, int16(outputCurrent * 1000))
      put16(data, 4, int16(terminalVoltage * 1000))
      put16(data, 6, int16(current * 1000))
      return { id: 0x51, data }
    },
  }
}
