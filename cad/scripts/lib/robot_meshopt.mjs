// Offline codec for robot_models.py. Use the same Meshopt bitstream as the asset builder.
import { readFileSync, writeFileSync } from 'node:fs';
import { MeshoptDecoder, MeshoptEncoder } from 'meshoptimizer';

const bytes = readFileSync(0);
const boundary = bytes.indexOf(10);
const { encode, views } = JSON.parse(bytes.subarray(0, boundary));
const data = bytes.subarray(boundary + 1);
await (encode ? MeshoptEncoder : MeshoptDecoder).ready;
const chunks = views.map(({ byteOffset, byteLength, count, byteStride, mode, filter }) => {
  const input = data.subarray(byteOffset, byteOffset + byteLength);
  if (input.length !== byteLength) throw new Error('Truncated Meshopt input');
  if (encode) return MeshoptEncoder.encodeGltfBuffer(input, count, byteStride, mode);
  const output = Buffer.alloc(count * byteStride);
  MeshoptDecoder.decodeGltfBuffer(output, count, byteStride, input, mode, filter);
  return output;
});
writeFileSync(1, Buffer.concat([Buffer.from(JSON.stringify(chunks.map(chunk => chunk.length)) + '\n'), ...chunks]));
