import { checkId, int16, put16, tau } from './can.js'

export function dji(id, spec, scale, gimbal = false, feedbackHz = 100) {
  if (checkId(id, gimbal ? 7 : 8) === 0) throw new RangeError('DJI IDs start at 1')
  if (!Number.isFinite(feedbackHz) || feedbackHz <= 0 || feedbackHz > 1000) {
    throw new RangeError('Invalid DJI feedbackHz')
  }
  const motorSpec = { ...spec, feedbackMode: 'periodic', feedbackPeriodUs: Math.round(1e6 / feedbackHz) }
  const feedbackId = (gimbal ? 0x204 : 0x200) + id
  const currentId = gimbal ? (id <= 4 ? 0x1fe : 0x2fe) : (id <= 4 ? 0x200 : 0x1ff)
  const voltageId = id <= 4 ? 0x1ff : 0x2ff
  const index = ((id - 1) % 4) * 2
  let torque = 0
  return {
    spec: motorSpec,
    reset() { torque = 0 },
    onCanRx(frame, speed) {
      const { data } = frame
      if (frame.extended || data.length !== 8) return false
      const voltage = gimbal && frame.id === voltageId
      if (frame.id !== currentId && !voltage) return false
      const raw = (data[index] << 24 | data[index + 1] << 16) >> 16
      torque = spec.maxTorqueNm * (voltage ? raw / 25000 - speed * 0.02964 : raw / scale)
      return true
    },
    effort() { return torque },
    feedback(position, speed, _torque, amps) {
      const data = new Uint8Array(8)
      put16(data, 0, Math.floor(position / tau * 8192) & 8191)
      put16(data, 2, int16(speed * 60 / tau))
      put16(data, 4, int16(amps / spec.maxCurrentA * scale))
      data[6] = 30
      return { id: feedbackId, data }
    },
  }
}
