import { checkId, int16, tau } from './can.js'

export const parameters = {
  id: 0x141, maxTorqueNm: 4.1, maxCurrentA: 8.5, resistanceOhm: 0.2, backEmfPerRadS: 4.1 / 8.5,
}

export function create({ id, ...spec }) {
  checkId(id, 0x6ff)
  let opcode = 0xa1, torque = 0
  return {
    spec: { ...spec, feedbackMode: 'reply' },
    reset() { torque = 0; opcode = 0xa1 },
    onCanRx(frame) {
      const d = frame.data
      if (frame.extended || frame.id !== id || d.length !== 8 || (d[0] !== 0x94 && d[0] !== 0xa1)) return false
      opcode = d[0]
      if (opcode === 0xa1) {
        const raw = (d[5] << 24 | d[4] << 16) >> 16
        torque = raw * 0.01 * spec.maxTorqueNm / spec.maxCurrentA
      }
      return true
    },
    effort() { return torque },
    feedback(position, speed, _torque, amps) {
      const data = new Uint8Array(8)
      const view = new DataView(data.buffer)
      data[0] = opcode
      if (opcode === 0x94) {
        const positive = position - Math.floor(position / tau) * tau
        view.setUint16(6, Math.floor(positive * 36000 / tau) % 36000, true)
      } else {
        data[1] = 30
        view.setInt16(2, int16(amps * 100), true)
        view.setInt16(4, int16(speed * 360 / tau), true)
      }
      return { id: id + 0x100, data }
    },
  }
}
