import { dji } from './dji.js'

export const parameters = { id: 1, feedbackHz: 100 }

export function create({ id, feedbackHz }) {
  return dji(id, { maxTorqueNm: 1.8, maxCurrentA: 10, resistanceOhm: 0.16 }, 10000, false, feedbackHz)
}
