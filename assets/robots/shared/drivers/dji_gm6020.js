import { dji } from './dji.js'

export const parameters = { id: 1, feedbackHz: 100 }

export function create({ id, feedbackHz }) {
  return dji(id, { maxTorqueNm: 2.223, maxCurrentA: 3, resistanceOhm: 0.8 }, 16384, true, feedbackHz)
}
