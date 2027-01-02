import * as THREE from 'three';
import { createWebGpuLabGridMaterial, createWebGpuLabSkyMaterial } from '../WebGpuNodeMaterials';
import type { ArenaSurfaces } from './ArenaSurfaces';

const LAB_SKY_VERT = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vDir = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const LAB_SKY_FRAG = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vec3 dir = normalize(vDir);
    float skyMix = smoothstep(-0.02, 0.24, dir.y);
    // ACES-calibrated linear RGB matching display sRGB #384557 (horizon) -> #142031 (zenith)
    vec3 horizonCol = vec3(0.0578, 0.0782, 0.1070);
    vec3 zenithCol = vec3(0.0232, 0.0356, 0.0578);
    vec3 col = mix(horizonCol, zenithCol, skyMix);
    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

/**
 * Lit PBR analytic `fwidth()` 1m/5m calibration grid for WebGL2 matching WebGPU's
 * `createWebGpuLabGridMaterial()` (`MeshStandardMaterial`, roughness 0.72, metalness 0.04,
 * direct + IBL lighting, shadow receiving, and post-lighting `scene.fog`).
 */
function createWebGlLabGridMaterial(
  cameraPosUniform: { value: THREE.Vector3 },
): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({
    roughness: 0.72,
    metalness: 0.04,
    fog: true,
  });
  mat.customProgramCacheKey = () => 'simmaster-lab-grid-pbr-v1';
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uCameraPos = cameraPosUniform;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vLabWorldPos;')
      .replace(
        '#include <project_vertex>',
        '#include <project_vertex>\nvLabWorldPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;',
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        '#include <common>\nvarying vec3 vLabWorldPos;\nuniform vec3 uCameraPos;',
      )
      .replace(
        '#include <color_fragment>',
        /* glsl */ `
        #include <color_fragment>
        {
          vec2 worldXZ = vLabWorldPos.xz;
          vec2 fw = max( fwidth( worldXZ ), vec2( 1e-5 ) );

          // 1m minor grid (line width ~2.2 cm)
          vec2 uv1 = worldXZ + 0.5;
          vec2 w1 = clamp( vec2( 0.022 ), fw, vec2( 0.5 ) );
          vec2 aa1 = fw * 1.5;
          vec2 g1 = 1.0 - abs( fract( uv1 ) * 2.0 - 1.0 );
          vec2 l1 = smoothstep( w1 + aa1, w1 - aa1, g1 ) * clamp( vec2( 0.022 ) / w1, 0.0, 1.0 );
          float minorLine = mix( l1.x, 1.0, l1.y );

          // 5m major grid (line width ~4.2 cm)
          vec2 uv5 = worldXZ * 0.2 + 0.5;
          vec2 fw5 = fw * 0.2;
          vec2 w5 = clamp( vec2( 0.0084 ), fw5, vec2( 0.5 ) );
          vec2 aa5 = fw5 * 1.5;
          vec2 g5 = 1.0 - abs( fract( uv5 ) * 2.0 - 1.0 );
          vec2 l5 = smoothstep( w5 + aa5, w5 - aa5, g5 ) * clamp( vec2( 0.0084 ) / w5, 0.0, 1.0 );
          float majorLine = mix( l5.x, 1.0, l5.y );

          // Subtle 1m checker for speed perception
          vec2 tile = floor( worldXZ );
          float checker = mod( abs( tile.x + tile.y ), 2.0 );
          float dist = length( worldXZ - uCameraPos.xz );
          float checkerFade = 1.0 - smoothstep( 14.0, 44.0, dist );
          float gridFade = 1.0 - smoothstep( 28.0, 92.0, dist );

          vec3 gridCol = vec3( 0.048, 0.060, 0.078 ) + checker * checkerFade * vec3( 0.008, 0.010, 0.014 );
          gridCol = mix( gridCol, vec3( 0.14, 0.175, 0.228 ), minorLine * 0.68 * gridFade );
          gridCol = mix( gridCol, vec3( 0.27, 0.335, 0.435 ), majorLine * 0.92 * gridFade );

          // Origin X (+X red) / Z (-Z north blue) crosshairs + white origin pad
          float xAxisMask = ( 1.0 - smoothstep( 0.025, 0.025 + fw.y * 1.5, abs( worldXZ.y ) ) ) * clamp( 0.035 / max( fw.y, 0.035 ), 0.0, 1.0 );
          float zAxisMask = ( 1.0 - smoothstep( 0.025, 0.025 + fw.x * 1.5, abs( worldXZ.x ) ) ) * clamp( 0.035 / max( fw.x, 0.035 ), 0.0, 1.0 );
          float nearX = 1.0 - smoothstep( 2.5, 5.0, abs( worldXZ.x ) );
          float nearZ = 1.0 - smoothstep( 2.5, 5.0, abs( worldXZ.y ) );
          vec3 xCol = worldXZ.x >= 0.0 ? vec3( 0.86, 0.20, 0.24 ) : vec3( 0.45, 0.52, 0.62 );
          vec3 zCol = worldXZ.y <= 0.0 ? vec3( 0.18, 0.62, 0.92 ) : vec3( 0.45, 0.52, 0.62 );
          gridCol = mix( gridCol, xCol, xAxisMask * mix( 0.28, 0.95, nearX ) * gridFade );
          gridCol = mix( gridCol, zCol, zAxisMask * mix( 0.28, 0.95, nearZ ) * gridFade );

          float originDot = 1.0 - smoothstep( 0.075, 0.075 + max( fw.x, fw.y ) * 1.5, max( abs( worldXZ.x ), abs( worldXZ.y ) ) );
          gridCol = mix( gridCol, vec3( 0.92, 0.95, 1.0 ), originDot * gridFade );

          diffuseColor.rgb = gridCol;
        }
        `,
      );
  };
  return mat;
}

function createFallbackLabGridTexture(maxAnisotropy: number): THREE.CanvasTexture {
  const size = 1024;
  const canvas =
    typeof document !== 'undefined'
      ? document.createElement('canvas')
      : ({ width: size, height: size, getContext: () => null } as unknown as HTMLCanvasElement);
  canvas.width = size;
  canvas.height = size;
  const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;

  if (ctx) {
    const cell = size / 5;
    for (let iy = 0; iy < 5; iy++) {
      for (let ix = 0; ix < 5; ix++) {
        ctx.fillStyle = (ix + iy) % 2 === 0 ? '#18202c' : '#1c2533';
        ctx.fillRect(ix * cell, iy * cell, cell, cell);
      }
    }

    ctx.strokeStyle = 'rgba(116, 146, 186, 0.55)';
    ctx.lineWidth = 4;
    for (let i = 1; i < 5; i++) {
      const p = i * cell;
      ctx.beginPath();
      ctx.moveTo(p, 0);
      ctx.lineTo(p, size);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, p);
      ctx.lineTo(size, p);
      ctx.stroke();
    }

    ctx.strokeStyle = 'rgba(180, 212, 250, 0.88)';
    ctx.lineWidth = 9;
    ctx.strokeRect(0, 0, size, size);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(80, 80);
  tex.anisotropy = maxAnisotropy;
  tex.needsUpdate = true;
  return tex;
}

// The sky follows the camera continuously. The ground and shadow frustum
// move together in ten-metre steps, so the grid stays fixed in world space.
export class LabFloor {
  private labGridMesh: THREE.Mesh | null = null;
  private labGridCameraPos: { value: THREE.Vector3 } | null = null;
  private labSkyDome: THREE.Mesh | null = null;
  private lastLabSnapX = Number.NaN;
  private lastLabSnapZ = Number.NaN;

  constructor(private readonly updateShadowFrustum: (x: number, z: number) => void) {}

  resetSnap(x = Number.NaN, z = Number.NaN): void {
    this.lastLabSnapX = x;
    this.lastLabSnapZ = z;
  }

  private addSky(arenaGroup: THREE.Group, skyGeo: THREE.SphereGeometry, skyMat: THREE.Material): void {
    this.labSkyDome = new THREE.Mesh(skyGeo, skyMat);
    this.labSkyDome.name = 'LabSkyDome';
    this.labSkyDome.frustumCulled = false;
    this.labSkyDome.renderOrder = -10;
    arenaGroup.add(this.labSkyDome);
  }

  async build(
    arenaGroup: THREE.Group,
    surfaces: ArenaSurfaces,
    isWebGpu: boolean,
    maxAnisotropy: number,
    isCurrent: () => boolean,
  ): Promise<void> {
    const planeGeo = new THREE.PlaneGeometry(400, 400);
    planeGeo.rotateX(-Math.PI * 0.5);

    const skyGeo = new THREE.SphereGeometry(160, 32, 16);

    if (!isWebGpu) {
      // WebGL2: seamless studio sky-dome gradient + lit PBR analytic fwidth() infinite grid
      const skyMat = new THREE.ShaderMaterial({
        vertexShader: LAB_SKY_VERT,
        fragmentShader: LAB_SKY_FRAG,
        side: THREE.BackSide,
        depthWrite: false,
        fog: false,
      });
      this.addSky(arenaGroup, skyGeo, skyMat);

      const cameraPosUniform = { value: new THREE.Vector3() };
      const gridMat = createWebGlLabGridMaterial(cameraPosUniform);
      this.labGridCameraPos = cameraPosUniform;
      this.labGridMesh = new THREE.Mesh(planeGeo, gridMat);
      this.labGridMesh.receiveShadow = true;
      arenaGroup.add(this.labGridMesh);
      surfaces.own(planeGeo, skyGeo, skyMat, gridMat);
      return;
    }

    // Either TSL factory may finish after a switch or a failure of the other factory.
    const [sky, grid] = await Promise.allSettled([
      createWebGpuLabSkyMaterial(),
      createWebGpuLabGridMaterial(),
    ]);
    const current = isCurrent();
    if (current && sky.status === 'fulfilled' && grid.status === 'fulfilled') {
      this.addSky(arenaGroup, skyGeo, sky.value);
      this.labGridMesh = new THREE.Mesh(planeGeo, grid.value);
      this.labGridMesh.receiveShadow = true;
      arenaGroup.add(this.labGridMesh);
      surfaces.own(planeGeo, skyGeo, sky.value, grid.value);
      return;
    }

    skyGeo.dispose();
    if (sky.status === 'fulfilled') sky.value.dispose();
    if (grid.status === 'fulfilled') grid.value.dispose();
    if (!current) {
      planeGeo.dispose();
      return;
    }
    const failed = [sky, grid].find(result => result.status === 'rejected');
    console.warn('[ArenaSceneManager] WebGPU lab_flat TSL fallback:', failed?.reason);
    const gridTex = createFallbackLabGridTexture(maxAnisotropy);
    const mat = new THREE.MeshStandardMaterial({
      map: gridTex,
      roughness: 0.72,
      metalness: 0.04,
    });
    this.labGridMesh = new THREE.Mesh(planeGeo, mat);
    this.labGridMesh.receiveShadow = true;
    arenaGroup.add(this.labGridMesh);
    surfaces.own(planeGeo, mat, gridTex);
  }

  update(cameraPosThree: THREE.Vector3, cameraFar?: number): void {
    if (this.labSkyDome) {
      this.labSkyDome.position.copy(cameraPosThree);
      const scale =
        cameraFar && Number.isFinite(cameraFar) && cameraFar < 190
          ? Math.max(0.25, (cameraFar * 0.85) / 160)
          : 1.0;
      if (Math.abs(this.labSkyDome.scale.x - scale) > 1e-4) {
        this.labSkyDome.scale.setScalar(scale);
      }
    }
    if (this.labGridMesh) {
      const snapX = Math.floor(cameraPosThree.x * 0.1) * 10;
      const snapZ = Math.floor(cameraPosThree.z * 0.1) * 10;
      this.labGridMesh.position.set(snapX, 0, snapZ);
      if (this.labGridCameraPos) {
        this.labGridCameraPos.value.copy(cameraPosThree);
      }
      if (snapX !== this.lastLabSnapX || snapZ !== this.lastLabSnapZ) {
        this.lastLabSnapX = snapX;
        this.lastLabSnapZ = snapZ;
        this.updateShadowFrustum(snapX, snapZ);
      }
    }
  }
}
