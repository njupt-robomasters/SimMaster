import { checkId, int16, int32, put16, put32, tau } from './can.js'

export const parameters = {
  id: 1, maxTorqueNm: 0.5, maxCurrentA: 20, resistanceOhm: 0.06, backEmfPerRadS: 0.025,
  inertia: 0.00008, viscosity: 0.00002,
  status1Hz: 0, status4Hz: 0, status5Hz: 0,
}

export function create({ id, status1Hz = 0, status4Hz = 0, status5Hz = 0, ...spec }) {
  checkId(id, 255)
  const rates = [[1, status1Hz], [4, status4Hz], [5, status5Hz]]
  for (const [, hz] of rates) {
    if (!Number.isFinite(hz) || hz < 0 || hz > 1000) throw new RangeError('Invalid VESC status Hz')
  }
  const active = rates.filter(([, hz]) => hz > 0)
  const feedbackChannels = active.map(([tag, hz], index) => {
    const periodUs = Math.round(1e6 / hz)
    return { tag, periodUs, phaseUs: Math.round(index * periodUs / active.length) }
  })
  let targetSpeed = null, torque = 0
  return {
    spec: { ...spec, feedbackMode: 'periodic', feedbackChannels },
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
    feedback(position, speed, _torque, amps, voltage = 24, status = 1) {
      const data = new Uint8Array(8)
      const duty = voltage > 0
        ? Math.max(-1, Math.min(1, (amps * spec.resistanceOhm + speed * spec.backEmfPerRadS) / voltage))
        : 0
      if (status === 4) {
        const positive = position - Math.floor(position / tau) * tau
        put16(data, 0, 300)
        put16(data, 2, 300)
        put16(data, 4, int16(amps * duty * 10))
        put16(data, 6, Math.floor(positive / tau * 18000) % 18000)
        return { id: 16 << 8 | id, extended: true, data }
      }
      if (status === 5) {
        put32(data, 0, int32(position / tau * 6))
        put16(data, 4, int16(voltage * 10))
        return { id: 27 << 8 | id, extended: true, data }
      }
      put32(data, 0, int32(speed * 60 / tau))
      put16(data, 4, int16(amps * 10))
      put16(data, 6, int16(duty * 1000))
      return { id: 9 << 8 | id, extended: true, data }
    },
  }
}
