import { checkId, decode, encode, put16, tau, wrap } from './can.js'

export const parameters = {
  id: 1, feedbackId: 0, maxTorqueNm: 6, maxCurrentA: 11, resistanceOhm: 0.2, backEmfPerRadS: null,
}

export function create({ id, feedbackId, ...spec }) {
  checkId(id, 255)
  checkId(feedbackId, 255)
  let enabled = false, torque = 0
  return {
    spec: { ...spec, feedbackMode: 'reply' },
    reset() { enabled = false; torque = 0 },
    onCanRx(frame) {
      if (!frame.extended || (frame.id & 255) !== id || frame.data.length !== 8) return false
      const type = frame.id >> 24
      if (type === 1) torque = decode((frame.id >> 8) & 65535, 6)
      else if ((type === 3 || type === 4) && ((frame.id >> 8) & 255) === feedbackId) {
        enabled = type === 3
        torque = 0
      } else return false
      return true
    },
    effort() { return enabled ? torque : 0 },
    feedback(position, speed, torque) {
      const data = new Uint8Array(8)
      put16(data, 0, encode(wrap(position, 4 * tau), 12.57))
      put16(data, 2, encode(speed, 50))
      put16(data, 4, encode(torque, 6))
      put16(data, 6, 300)
      return { id: 2 << 24 | (enabled ? 2 << 22 : 0) | id << 8 | feedbackId, extended: true, data }
    },
  }
}
