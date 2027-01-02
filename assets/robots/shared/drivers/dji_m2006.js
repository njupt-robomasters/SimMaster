import { dji } from './dji.js'

export const parameters = { id: 1 }

export function create({ id }) {
  return dji(id, { maxTorqueNm: 1.8, maxCurrentA: 10, resistanceOhm: 0.16 }, 10000)
}
