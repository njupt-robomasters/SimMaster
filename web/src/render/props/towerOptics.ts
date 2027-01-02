import * as THREE from 'three';
import type { ArenaPropLightTarget } from './arenaPropSetup';

// RMUC 2027 V1.1.0 diffuser coordinates in metres, before articulated motion.
export function stripU(p: THREE.Vector3, role: number): number {
  if (role === 16) {
    // Two strips on the sides of the post, one on the forward face (outpost local).
    return 0.5 + (p.x > 0.08 ? p.z : p.x) / 0.04;
  }
  if (role !== 2) return 0.5;
  // Project onto the tangent of each of the three 120° shields relative to 7v7 glTF center (14, 0, -7.5).
  // The STEP shield centre is offset from the straight crystal axis by 1.6 mm on blue.
  const lx = -(p.x - 14);
  const lz = -(p.z + 7.5);
  const x = Math.abs(lx) - (lx > 0 ? 11.611 : 11.6126);
  const across = x > 0 ? lz : Math.sqrt(0.75) * x + 0.5 * Math.abs(lz) + 0.0216;
  return 0.5 + across / 0.0234;
}

export function bakeGuideUvs(mesh: THREE.Mesh, base: boolean): THREE.BufferGeometry {
  const geometry = mesh.geometry.clone();
  const positions = geometry.getAttribute('position');
  const uvs = new Float32Array(positions.count * 2);
  const p = new THREE.Vector3();
  mesh.updateWorldMatrix(true, false);
  for (let i = 0; i < positions.count; ++i) {
    p.fromBufferAttribute(positions, i).applyMatrix4(mesh.matrixWorld);
    const gz = base ? -(p.z + 7.5) : p.z;
    uvs[i * 2] = 0.5 + gz / 0.057;
    uvs[i * 2 + 1] = 0.5 + (p.y - (base ? 1.24087 : 1.33638)) / 0.0552;
  }
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  mesh.geometry = geometry;
  return geometry;
}

export function guideLens(): THREE.DataTexture {
  const size = 64;
  const pixels = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const radius = Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2) * 2 / size;
      const inner = 1 - THREE.MathUtils.smoothstep(radius, 0.4, 0.92);
      const i = (y * size + x) * 4;
      pixels[i] = Math.round(4 + 128 * inner);
      pixels[i + 1] = 255;
      pixels[i + 2] = Math.round(28 + 118 * inner);
      pixels[i + 3] = 255;
    }
  }
  const texture = new THREE.DataTexture(pixels, size, size);
  texture.magFilter = texture.minFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}

// The HP mask already includes the opening gain and waterline. Apply the
// cylinder's incidence profile before grading, independently for each view.
export function installColumnOptics(targets: readonly ArenaPropLightTarget[], tsl?: typeof import('three/tsl')): void {
  for (const { lightRole, team, material } of targets) {
    if (lightRole !== 3 && lightRole !== 10) continue;
    const core = lightRole === 3;
    const color: [number, number, number] = team === 0 ? [1, 0.78, 0.20] : [0.34, 0.92, 1];
    if (tsl) {
      const { dot, float, materialEmissive, mix, normalView, positionViewDirection, smoothstep, uv, vec3 } = tsl;
      const face = dot(normalView, positionViewDirection).saturate();
      const peak = team === 0 ? materialEmissive.r : materialEmissive.b;
      const h = uv().y;
      const center = smoothstep(0.38, 0.98, face).mul(smoothstep(0.01, 0.10, h))
        .mul(float(1).sub(smoothstep(0.81, 1.0, h)));
      const emission = core
        ? mix(materialEmissive, vec3(...color).mul(peak), center)
        : materialEmissive.mul(float(0.28).add(face.mul(face).mul(0.92)));
      // Three's standard-material adapter forwards the node override while
      // keeping the same live material references for animated HP.
      Object.assign(material, { emissiveNode: emission });
    } else {
      material.onBeforeCompile = shader => {
        const profile = core ? /* glsl */ `
          float h = vEmissiveMapUv.y;
          float center = smoothstep(0.38, 0.98, face) * smoothstep(0.01, 0.10, h)
            * (1.0 - smoothstep(0.81, 1.0, h));
          float peak = max(totalEmissiveRadiance.r, totalEmissiveRadiance.b);
          totalEmissiveRadiance = mix(totalEmissiveRadiance, vec3(${color.join(', ')}) * peak, center);`
          : 'totalEmissiveRadiance *= 0.28 + 0.92 * face * face;';
        shader.fragmentShader = shader.fragmentShader.replace('#include <emissivemap_fragment>', /* glsl */ `
          #include <emissivemap_fragment>
          float face = clamp(dot(normal, normalize(vViewPosition)), 0.0, 1.0);
          ${profile}
        `);
      };
    }
  }
}
