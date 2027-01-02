import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { patchWebGl2PackedVec3VertexFormat } from '../ThreeDevice';
import { padPackedQuantizedVec3Attributes } from '../../model/GlbAssets';

const GL_BYTE = 0x1400;
const GL_UNSIGNED_BYTE = 0x1401;
const GL_SHORT = 0x1402;
const GL_UNSIGNED_SHORT = 0x1403;
const GL_FLOAT = 0x1406;

describe('patchWebGl2PackedVec3VertexFormat', () => {
  it('promotes 4-lane-padded VEC3 8/16-bit integer attributes to size=4 for 4-lane hardware fetch', () => {
    const spy = vi.fn();
    const gl = { vertexAttribPointer: spy };
    patchWebGl2PackedVec3VertexFormat(gl);
    // Idempotent when called twice on the same WebGL2 context.
    patchWebGl2PackedVec3VertexFormat(gl);

    gl.vertexAttribPointer(0, 3, GL_SHORT, true, 8, 0);
    gl.vertexAttribPointer(1, 3, GL_UNSIGNED_SHORT, true, 16, 8);
    gl.vertexAttribPointer(2, 3, GL_BYTE, true, 4, 0);
    gl.vertexAttribPointer(3, 3, GL_UNSIGNED_BYTE, false, 8, 4);

    expect(spy.mock.calls).toEqual([
      [0, 4, GL_SHORT, true, 8, 0],
      [1, 4, GL_UNSIGNED_SHORT, true, 16, 8],
      [2, 4, GL_BYTE, true, 4, 0],
      [3, 4, GL_UNSIGNED_BYTE, false, 8, 4],
    ]);
  });

  it('leaves FLOAT, tightly packed, non-VEC3, or stride-overflowing attributes untouched', () => {
    const spy = vi.fn();
    const gl = { vertexAttribPointer: spy };
    patchWebGl2PackedVec3VertexFormat(gl);

    gl.vertexAttribPointer(0, 3, GL_FLOAT, false, 12, 0);
    gl.vertexAttribPointer(1, 3, GL_SHORT, true, 0, 0); // tightly packed stride=0
    gl.vertexAttribPointer(2, 3, GL_SHORT, true, 6, 0); // packed stride=6 < 8
    gl.vertexAttribPointer(3, 3, GL_SHORT, true, 12, 6); // offset+8 = 14 > 12
    gl.vertexAttribPointer(4, 2, GL_SHORT, true, 8, 0); // VEC2
    gl.vertexAttribPointer(5, 4, GL_SHORT, true, 8, 0); // already VEC4

    expect(spy.mock.calls).toEqual([
      [0, 3, GL_FLOAT, false, 12, 0],
      [1, 3, GL_SHORT, true, 0, 0],
      [2, 3, GL_SHORT, true, 6, 0],
      [3, 3, GL_SHORT, true, 12, 6],
      [4, 2, GL_SHORT, true, 8, 0],
      [5, 4, GL_SHORT, true, 8, 0],
    ]);
  });
});

describe('padPackedQuantizedVec3Attributes', () => {
  it('pads tightly-packed VEC3 integer BufferAttributes to stride-4 InterleavedBufferAttribute while keeping already-interleaved buffers zero-copy', () => {
    const scene = new THREE.Scene();

    const packedGeo = new THREE.BufferGeometry();
    packedGeo.setAttribute('position', new THREE.BufferAttribute(new Int16Array([100, -200, 300, -400, 500, -600]), 3, true));
    packedGeo.setAttribute('normal', new THREE.BufferAttribute(new Int8Array([0, 127, 0, 127, 0, 0]), 3, true));
    packedGeo.setAttribute('uv', new THREE.BufferAttribute(new Uint16Array([0, 65535, 32768, 0]), 2, true));
    packedGeo.setAttribute('color', new THREE.BufferAttribute(new Float32Array([1, 0, 0, 0, 1, 0]), 3, false));
    scene.add(new THREE.Mesh(packedGeo));

    const alreadyInterleaved = new THREE.InterleavedBufferAttribute(
      new THREE.InterleavedBuffer(new Int16Array([10, 20, 30, 0, 40, 50, 60, 0]), 4),
      3,
      0,
      true,
    );
    const interleavedGeo = new THREE.BufferGeometry();
    interleavedGeo.setAttribute('position', alreadyInterleaved);
    scene.add(new THREE.Mesh(interleavedGeo));

    padPackedQuantizedVec3Attributes({ scene } as unknown as GLTF);

    const pos = packedGeo.getAttribute('position') as THREE.InterleavedBufferAttribute;
    expect(pos.isInterleavedBufferAttribute).toBe(true);
    expect(pos.itemSize).toBe(3);
    expect(pos.normalized).toBe(true);
    expect(pos.data.stride).toBe(4);
    expect(Array.from(pos.data.array as Int16Array)).toEqual([100, -200, 300, 32767, -400, 500, -600, 32767]);
    expect([pos.getX(1), pos.getY(1), pos.getZ(1)]).toEqual([-400 / 32767, 500 / 32767, -600 / 32767]);

    const norm = packedGeo.getAttribute('normal') as THREE.InterleavedBufferAttribute;
    expect(norm.isInterleavedBufferAttribute).toBe(true);
    expect(norm.data.stride).toBe(4);
    expect(Array.from(norm.data.array as Int8Array)).toEqual([0, 127, 0, 127, 127, 0, 0, 127]);

    // VEC2 and Float32 stay untouched; already-interleaved keeps exact object identity.
    expect((packedGeo.getAttribute('uv') as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute).toBeFalsy();
    expect((packedGeo.getAttribute('color') as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute).toBeFalsy();
    expect(interleavedGeo.getAttribute('position')).toBe(alreadyInterleaved);
  });
});
