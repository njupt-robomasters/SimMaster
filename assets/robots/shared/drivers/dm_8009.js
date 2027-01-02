import { mit } from './dm_mit.js'

export const parameters = {
  id: 1, feedbackId: 0, maxTorqueNm: 40, maxCurrentA: 40, resistanceOhm: 0.04, backEmfPerRadS: 1,
}

export function create(params) {
  return mit(params, 45, 54)
}
