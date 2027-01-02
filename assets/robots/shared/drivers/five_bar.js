export const parameters = {
  thigh: [0, 0], calf: [0, 0], activeLinkM: 0.21, passiveLinkM: 0.248,
}

export function create({ thigh, calf, activeLinkM: active, passiveLinkM: passive }, mirror) {
  if (!(active > 0 && passive > 0) || Math.abs(mirror) !== 1) throw new RangeError('Invalid five-bar geometry')
  const diff = active * active - passive * passive
  return {
    // One row per drive input: shaft position, d/d(hip), d/d(knee).
    sample(hip, knee) {
      const c = Math.cos(knee), s = Math.sin(knee)
      const dx = c * calf[0] + s * calf[1], dz = -s * calf[0] + c * calf[1]
      const x = thigh[0] + dx, z = thigh[1] + dz
      const length = Math.max(1e-6, Math.hypot(x, z))
      const center = Math.PI / 2 + mirror * (hip + Math.atan2(-x, -z))
      const dl = (x * dz - z * dx) / length
      const ds = (x * dx + z * dz) / (length * length)
      const cosine = (length * length + diff) / (2 * active * length)
      const spread = Math.acos(Math.min(0.999999, Math.max(-0.999999, cosine)))
      const derivative = -(1 - diff / (length * length)) * dl / (2 * active * Math.sin(spread))
      return [
        Math.PI - center - spread, -mirror, -mirror * ds - derivative,
        spread - center, -mirror, -mirror * ds + derivative,
      ]
    },
  }
}
