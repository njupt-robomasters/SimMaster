import { checkId, decode, encode, put16, wrap } from './can.js'

export function mit({ id, feedbackId, ...spec }, speedRange, torqueRange) {
  checkId(id)
  checkId(feedbackId)
  let enabled = false
  let goal = 0, goalSpeed = 0, kp = 0, kd = 0, demand = 0
  function reset() {
    enabled = false
    kp = kd = demand = 0
  }
  return {
    spec: { ...spec, feedbackMode: 'reply' }, reset,
    onCanRx(frame) {
      const d = frame.data
      if (frame.extended || frame.id !== id || d.length !== 8) return false
      if (d[7] >= 0xfb && d[7] <= 0xfd && d.subarray(0, 7).every(byte => byte === 255)) {
        reset()
        enabled = d[7] === 0xfc
        return true
      }
      goal = decode(d[0] << 8 | d[1], Math.PI)
      goalSpeed = decode(d[2] << 4 | d[3] >> 4, speedRange, 4095)
      kp = ((d[3] & 15) << 8 | d[4]) * 500 / 4095
      kd = (d[5] << 4 | d[6] >> 4) * 5 / 4095
      demand = decode((d[6] & 15) << 8 | d[7], torqueRange, 4095)
      return true
    },
    effort(position, speed) {
      return enabled ? demand + kp * (goal - wrap(position)) + kd * (goalSpeed - speed) : 0
    },
    feedback(position, speed, torque) {
      const data = new Uint8Array(8)
      data[0] = (enabled ? 16 : 0) | (id & 15)
      put16(data, 1, encode(wrap(position), Math.PI))
      const v = encode(speed, speedRange, 4095)
      const t = encode(torque, torqueRange, 4095)
      data[3] = v >> 4
      data[4] = v << 4 | t >> 8
      data[5] = t
      data[6] = data[7] = 30
      return { id: feedbackId, data }
    },
  }
}
