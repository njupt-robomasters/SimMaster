import { dji } from './dji.js'

// The output torque varies with the fitted gearbox. C620 current scaling is fixed.
export const parameters = { id: 1, maxTorqueNm: 6, feedbackHz: 100 }

export function create({ id, maxTorqueNm, feedbackHz }) {
  return dji(id, { maxTorqueNm, maxCurrentA: 20, resistanceOhm: 0.09 }, 16384, false, feedbackHz)
}
