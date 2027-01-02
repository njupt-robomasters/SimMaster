export function create() {
  return {
    onRefereeTx(bytes) {
      const frames = []
      for (let offset = 0; offset < bytes.length; offset += 8) {
        frames.push({ id: 0, data: bytes.subarray(offset, offset + 8) })
      }
      return frames
    },
    onCanRx({ id, extended, data }) {
      return !extended && id === 1 ? data : []
    },
  }
}
