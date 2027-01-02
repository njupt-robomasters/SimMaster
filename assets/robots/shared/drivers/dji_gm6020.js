import { dji } from './dji.js'

export const parameters = { id: 1 }

export function create({ id }) {
  return dji(id, { maxTorqueNm: 2.223, maxCurrentA: 3, resistanceOhm: 0.8 }, 16384, true)
}
