import { checkId, int16, put16, tau } from './can.js'

export const parameters = {
  id: 1, maxTorqueNm: 0.5, maxCurrentA: 20, resistanceOhm: 0.06, backEmfPerRadS: 0.025,
  inertia: 0.00008, viscosity: 0.00002,
}

export function create({ id, ...spec }) {
  checkId(id, 255)
  let targetSpeed = null, torque = 0
  return {
    spec,
    reset() { targetSpeed = null; torque = 0 },
    onCanRx(frame) {
      const d = frame.data
      if (!frame.extended || (frame.id & 255) !== id || (d.length !== 4 && d.length !== 8)) return false
      const command = frame.id >> 8
      const value = d[0] << 24 | d[1] << 16 | d[2] << 8 | d[3]
      if (command === 3) targetSpeed = value * tau / 60
      else if (command === 1) {
        targetSpeed = null
        torque = value * 0.001 * spec.maxTorqueNm / spec.maxCurrentA
      } else return false
      return true
    },
    effort(_position, speed, reduction) {
      return targetSpeed === null ? torque : 0.006 * (targetSpeed - speed) / reduction
    },
    feedback(_position, speed, _torque, amps) {
      const data = new Uint8Array(8)
      const rpm = Math.round(speed * 60 / tau)
      put16(data, 0, rpm >> 16)
      put16(data, 2, rpm)
      put16(data, 4, int16(amps * 10))
      put16(data, 6, int16(amps * 1000 / spec.maxCurrentA))
      return { id: 9 << 8 | id, extended: true, data }
    },
  }
}
