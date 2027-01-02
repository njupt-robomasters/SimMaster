import { mit } from './dm_mit.js'

export const parameters = {
  id: 1, feedbackId: 0, maxTorqueNm: 7, maxCurrentA: 7.5, resistanceOhm: 0.12, backEmfPerRadS: 7 / 7.5,
}

export function create(params) {
  return mit(params, 30, 10)
}
