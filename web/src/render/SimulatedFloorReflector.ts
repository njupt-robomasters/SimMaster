import * as THREE from 'three';
import type { QualityPreset } from '@/contracts';

/**
 * Dedicated real-time roughness-aware planar floor reflector for `模拟光追` (`simulatedRayTracing`)
 * supporting both Three.js WebGPU (`WebGPURenderer` + TSL `MeshBasicNodeMaterial`) and
 * WebGL2 (`WebGLRenderer` + GLSL `ShaderMaterial`) with zero edits to `ArenaSceneManager`.
 *
 * Design goals:
 *  - Zero overhead when `simulatedRayTracing === false` (`off` or lightweight `planar` mode).
 *  - Half-res capped HDR reflection target (`<= 576px` wide, 0 MSAA, shadows paused during mirror pass).
 *  - 9-tap anisotropic GGX-stretched blur + Karis per-tap HDR soft-shoulder compression (zero LED firefly shimmer).
 *  - Physically-grounded Schlick Fresnel grazing response (`N = +Y`), distance rolloff & smooth arena edge fade.
 *  - Backend-exact oblique near-plane clip matrix (`[0, 1]` NDC Z on WebGPU vs `[-1, 1]` NDC Z on WebGL2).
 *  - Deterministic leak-free disposal of geometry, material, and offscreen RenderTarget.
 */

export interface ReflectorRendererLike {
  autoClear?: boolean;
  shadowMap: {
    enabled: boolean;
    autoUpdate?: boolean;
    needsUpdate?: boolean;
  };
  getRenderTarget?: () => THREE.RenderTarget | null;
  setRenderTarget?: (target: THREE.RenderTarget | null) => void;
  getMRT?: () => unknown;
  setMRT?: (mrt: unknown) => void;
  render(scene: THREE.Scene, camera: THREE.Camera): unknown;
}

export interface SimulatedReflectionRenderOptions {
  isLabFlat: boolean;
  isWebGpu: boolean;
  viewportWidth: number;
  viewportHeight: number;
  preset: QualityPreset;
  previewAimbot: boolean;
}

const DEFAULT_ARENA_HALF_W = 14.0;
const DEFAULT_ARENA_HALF_D = 7.5;
const LAB_FLAT_HALF_EXTENT = 24.0;
const OVERLAY_Y_LIFT = 0.0028;
const OBLIQUE_CLIP_BIAS = 0.004;

export const SIMULATED_REFLECTION_GLSL_VERT = /* glsl */ `
  uniform mat4 uTextureMatrix;
  varying vec4 vReflectCoord;
  varying vec3 vWorldPos;

  void main() {
    vec4 worldPos = modelMatrix * vec4(position, 1.0);
    vWorldPos = worldPos.xyz;
    vReflectCoord = uTextureMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * viewMatrix * worldPos;
  }
`;

export const SIMULATED_REFLECTION_GLSL_FRAG = /* glsl */ `
  precision highp float;

  uniform sampler2D tReflection;
  uniform vec2 uTexelSize;
  uniform float uBlurRadius;
  uniform float uStrength;
  uniform vec2 uBoundsHalf;
  uniform vec2 uCenterXZ;
  uniform float uIsLabFlat;

  varying vec4 vReflectCoord;
  varying vec3 vWorldPos;

  vec3 sampleKaris(vec2 uv) {
    vec2 safeUv = clamp(uv, vec2(0.002), vec2(0.998));
    vec3 c = max(texture2D(tReflection, safeUv).rgb, vec3(0.0));
    float peak = max(c.r, max(c.g, c.b));
    return c / (1.0 + 0.35 * peak);
  }

  void main() {
    vec2 baseUv = vReflectCoord.xy / max(vReflectCoord.w, 1e-4);
    vec2 stepUv = uTexelSize * vec2(uBlurRadius * 0.85, uBlurRadius * 1.45);
    vec2 diagUv = stepUv * 1.32;

    // 9-tap anisotropic GGX-stretched soft kernel (eliminates thin-edge & LED shimmer)
    vec3 refl = sampleKaris(baseUv) * 0.24;
    refl += sampleKaris(baseUv + vec2(stepUv.x, 0.0)) * 0.11;
    refl += sampleKaris(baseUv - vec2(stepUv.x, 0.0)) * 0.11;
    refl += sampleKaris(baseUv + vec2(0.0, stepUv.y)) * 0.11;
    refl += sampleKaris(baseUv - vec2(0.0, stepUv.y)) * 0.11;
    refl += sampleKaris(baseUv + vec2(diagUv.x, diagUv.y)) * 0.08;
    refl += sampleKaris(baseUv + vec2(-diagUv.x, diagUv.y)) * 0.08;
    refl += sampleKaris(baseUv + vec2(diagUv.x, -diagUv.y)) * 0.08;
    refl += sampleKaris(baseUv + vec2(-diagUv.x, -diagUv.y)) * 0.08;

    // Schlick Fresnel grazing response on horizontal court normal (0, 1, 0)
    vec3 toCam = cameraPosition - vWorldPos;
    float viewDist = length(toCam);
    vec3 viewDir = toCam / max(viewDist, 1e-4);
    float noV = clamp(viewDir.y, 0.0, 1.0);
    float fresnel = mix(0.14, 1.0, pow(1.0 - noV, 3.2));

    // Smooth arena boundary / lab-flat radial fade + gentle distance rolloff
    vec2 relXZ = vWorldPos.xz - uCenterXZ;
    float edgeX = 1.0 - smoothstep(max(0.1, uBoundsHalf.x - 0.85), max(0.2, uBoundsHalf.x - 0.04), abs(relXZ.x));
    float edgeZ = 1.0 - smoothstep(max(0.1, uBoundsHalf.y - 0.85), max(0.2, uBoundsHalf.y - 0.04), abs(relXZ.y));
    float rectFade = edgeX * edgeZ;
    float radialFade = 1.0 - smoothstep(10.0, 22.0, length(relXZ));
    float boundsFade = mix(rectFade, radialFade, uIsLabFlat);
    float distFade = 1.0 - smoothstep(26.0, 58.0, viewDist);

    float weight = clamp(fresnel * uStrength * boundsFade * distFade, 0.0, 0.88);
    // Output linear HDR directly into EffectComposer's HalfFloatType buffer (matching WebGPU
    // MeshBasicNodeMaterial); OutputPass applies ACESFilmic tone mapping & Linear->sRGB once.
    gl_FragColor = vec4(refl, weight);
  }
`;

/**
 * Compute capped half-res reflection render target dimensions aligned to 8px buckets
 * so minor CSS layout jitter never reallocates GPU render targets.
 */
export function computeSimulatedReflectionSize(
  viewportWidth: number,
  viewportHeight: number,
  preset: QualityPreset,
): { width: number; height: number } {
  const safeW = Math.max(64, viewportWidth || 1280);
  const safeH = Math.max(64, viewportHeight || 720);
  const aspect = Math.max(0.5, Math.min(3.0, safeW / safeH));
  const maxWidth = preset === 'ultra' ? 640 : 512;
  const rawW = Math.max(128, Math.min(maxWidth, Math.round(safeW * 0.45)));
  const rawH = Math.max(96, Math.min(400, Math.round(rawW / aspect)));
  const width = Math.max(128, Math.round(rawW / 8) * 8);
  const height = Math.max(96, Math.round(rawH / 8) * 8);
  return { width, height };
}

/**
 * Apply Lengyel oblique near-plane clipping to `projectionMatrix` for a planar mirror,
 * matching Three.js's exact coordinate system conventions (`[0, 1]` NDC Z on WebGPU vs `[-1, 1]` on WebGL2).
 */
export function applyObliqueNearClipPlane(
  projectionMatrix: THREE.Matrix4,
  planeInViewSpace: THREE.Plane,
  isWebGpu: boolean,
  clipBias = OBLIQUE_CLIP_BIAS,
): void {
  const elements = projectionMatrix.elements;
  const cx = planeInViewSpace.normal.x;
  const cy = planeInViewSpace.normal.y;
  const cz = planeInViewSpace.normal.z;
  const cw = planeInViewSpace.constant;

  const qx = (Math.sign(cx) + elements[8]) / elements[0];
  const qy = (Math.sign(cy) + elements[9]) / elements[5];
  const qz = -1.0;
  const qw = (1.0 + elements[10]) / elements[14];

  const dot = cx * qx + cy * qy + cz * qz + cw * qw;
  if (!Number.isFinite(dot) || Math.abs(dot) < 1e-6) return;

  const scale = (isWebGpu ? 1.0 : 2.0) / dot;
  elements[2] = cx * scale;
  elements[6] = cy * scale;
  elements[10] = isWebGpu ? cz * scale - clipBias : cz * scale + 1.0 - clipBias;
  elements[14] = cw * scale;
}

interface WebGpuReflectorUniforms {
  uTexelSize: { value: THREE.Vector2 };
  uBlurRadius: { value: number };
  uStrength: { value: number };
  uBoundsHalf: { value: THREE.Vector2 };
  uCenterXZ: { value: THREE.Vector2 };
  uIsLabFlat: { value: number };
}

interface WebGlReflectorUniforms {
  tReflection: THREE.IUniform<THREE.Texture | null>;
  uTextureMatrix: THREE.IUniform<THREE.Matrix4>;
  uTexelSize: THREE.IUniform<THREE.Vector2>;
  uBlurRadius: THREE.IUniform<number>;
  uStrength: THREE.IUniform<number>;
  uBoundsHalf: THREE.IUniform<THREE.Vector2>;
  uCenterXZ: THREE.IUniform<THREE.Vector2>;
  uIsLabFlat: THREE.IUniform<number>;
}

interface SavedLightShadowState {
  shadow: THREE.LightShadow | null;
  autoUpdate: boolean;
  needsUpdate: boolean;
}

const BIAS_MATRIX = new THREE.Matrix4().set(
  0.5, 0.0, 0.0, 0.5,
  0.0, 0.5, 0.0, 0.5,
  0.0, 0.0, 0.5, 0.5,
  0.0, 0.0, 0.0, 1.0,
);

export class SimulatedFloorReflector {
  private readonly scene: THREE.Scene;
  private readonly isWebGpu: boolean;

  private renderTarget: THREE.RenderTarget | null = null;
  private geometry: THREE.PlaneGeometry | null = null;
  private material: THREE.Material | null = null;
  private overlayMesh: THREE.Mesh | null = null;
  private webglUniforms: WebGlReflectorUniforms | null = null;
  private webgpuUniforms: WebGpuReflectorUniforms | null = null;

  private webgpuInitPromise: Promise<void> | null = null;
  private failed = false;
  private disposed = false;

  // Arena bounds & plane coordinates
  private planeY = 0.0;
  private halfW = DEFAULT_ARENA_HALF_W;
  private halfD = DEFAULT_ARENA_HALF_D;
  private centerX = 0.0;
  private centerZ = 0.0;
  private isLabFlat = false;

  // Reusable math scratch objects (zero per-frame allocations)
  private readonly virtualCamera = new THREE.PerspectiveCamera();
  private readonly planeNormal = new THREE.Vector3(0, 1, 0);
  private readonly planePoint = new THREE.Vector3(0, 0, 0);
  private readonly cameraPos = new THREE.Vector3();
  private readonly viewVec = new THREE.Vector3();
  private readonly lookAtPos = new THREE.Vector3();
  private readonly targetVec = new THREE.Vector3();
  private readonly rotMat = new THREE.Matrix4();
  private readonly reflectorPlane = new THREE.Plane();
  private readonly textureMatrix = new THREE.Matrix4();
  private readonly scratchBox = new THREE.Box3();
  private readonly scratchMeshBox = new THREE.Box3();
  private readonly _savedLightStates: SavedLightShadowState[] = [];

  constructor(scene: THREE.Scene, isWebGpu: boolean) {
    this.scene = scene;
    this.isWebGpu = isWebGpu;
  }

  get mesh(): THREE.Mesh | null {
    return this.overlayMesh;
  }

  get activeRenderTarget(): THREE.RenderTarget | null {
    return this.renderTarget;
  }

  /**
   * Synchronize reflector plane footprint and elevation from the loaded `ArenaRoot`
   * without requiring any coupling or edits to `ArenaSceneManager`.
   */
  syncArenaBounds(arenaId: string): void {
    this.isLabFlat = arenaId === 'lab_flat';
    if (this.isLabFlat) {
      this.planeY = 0.0;
      this.halfW = LAB_FLAT_HALF_EXTENT;
      this.halfD = LAB_FLAT_HALF_EXTENT;
      this.centerX = 0.0;
      this.centerZ = 0.0;
      this.applyOverlayTransform();
      return;
    }

    const arenaRoot = this.scene.getObjectByName('ArenaRoot');
    let foundCourt = false;
    this.scratchBox.makeEmpty();

    if (arenaRoot) {
      arenaRoot.updateMatrixWorld(true);
      arenaRoot.traverse((obj) => {
        if (!(obj instanceof THREE.Mesh) || !obj.visible) return;
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        const isCourtMesh = mats.some((m) => m && m.name === 'Matte PVC court');
        if (!isCourtMesh) return;
        this.scratchMeshBox.setFromObject(obj);
        if (!this.scratchMeshBox.isEmpty()) {
          this.scratchBox.union(this.scratchMeshBox);
          foundCourt = true;
        }
      });

      if (!foundCourt) {
        this.scratchBox.setFromObject(arenaRoot);
      }
    }

    if (!this.scratchBox.isEmpty()) {
      const minX = this.scratchBox.min.x;
      const maxX = this.scratchBox.max.x;
      const minZ = this.scratchBox.min.z;
      const maxZ = this.scratchBox.max.z;
      const spanW = Math.max(4.0, (maxX - minX) * 0.5);
      const spanD = Math.max(4.0, (maxZ - minZ) * 0.5);
      this.halfW = Math.min(40.0, spanW);
      this.halfD = Math.min(40.0, spanD);
      this.centerX = (minX + maxX) * 0.5;
      this.centerZ = (minZ + maxZ) * 0.5;
      // Top surface of Matte PVC court sits at y ≈ 0 (guard against tall fallback ArenaRoot bounding box)
      this.planeY = foundCourt && Math.abs(this.scratchBox.max.y) < 0.08 ? this.scratchBox.max.y : 0.0;
    } else {
      this.planeY = 0.0;
      this.halfW = DEFAULT_ARENA_HALF_W;
      this.halfD = DEFAULT_ARENA_HALF_D;
      this.centerX = 0.0;
      this.centerZ = 0.0;
    }

    this.applyOverlayTransform();
  }

  setEnabled(enabled: boolean): void {
    if (this.overlayMesh) {
      this.overlayMesh.visible = enabled && !this.failed;
    }
  }

  setOverlayVisible(visible: boolean): void {
    if (this.overlayMesh) {
      this.overlayMesh.visible = visible;
    }
  }

  /**
   * Ensure resources are ready (sync on WebGL2, one-time async TSL build on WebGPU) and render
   * the soft-blurred planar reflection target prior to the main scene pass.
   */
  updateAndRender(
    renderer: ReflectorRendererLike,
    mainCamera: THREE.PerspectiveCamera,
    options: SimulatedReflectionRenderOptions,
  ): boolean {
    if (this.disposed || this.failed) return false;

    const { width, height } = computeSimulatedReflectionSize(
      options.viewportWidth,
      options.viewportHeight,
      options.preset,
    );

    if (!this.overlayMesh) {
      if (this.isWebGpu) {
        if (!this.webgpuInitPromise) {
          this.webgpuInitPromise = this.initWebGpuResources(width, height);
        }
        return false;
      }
      this.initWebGlResources(width, height);
    }

    if (!this.overlayMesh || !this.renderTarget) return false;

    if (
      typeof renderer.setRenderTarget !== 'function' ||
      typeof renderer.getRenderTarget !== 'function'
    ) {
      this.overlayMesh.visible = false;
      return false;
    }

    if (this.renderTarget.width !== width || this.renderTarget.height !== height) {
      this.renderTarget.setSize(width, height);
    }

    // Track snapped center on infinite lab_flat calibration grid
    this.isLabFlat = options.isLabFlat;
    if (options.isLabFlat) {
      this.centerX = Math.round(mainCamera.position.x / 5) * 5;
      this.centerZ = Math.round(mainCamera.position.z / 5) * 5;
      this.halfW = LAB_FLAT_HALF_EXTENT;
      this.halfD = LAB_FLAT_HALF_EXTENT;
      this.planeY = 0.0;
      this.applyOverlayTransform();
    }

    // Never render planar reflection when camera is below or coplanar with the floor
    this.cameraPos.setFromMatrixPosition(mainCamera.matrixWorld);
    if (this.cameraPos.y <= this.planeY + 0.025) {
      this.overlayMesh.visible = false;
      return false;
    }

    // Compute mirrored virtual camera across y = planeY
    this.planeNormal.set(0, 1, 0);
    this.planePoint.set(this.centerX, this.planeY, this.centerZ);

    this.viewVec.subVectors(this.planePoint, this.cameraPos).reflect(this.planeNormal).negate().add(this.planePoint);

    this.rotMat.extractRotation(mainCamera.matrixWorld);
    this.lookAtPos.set(0, 0, -1).applyMatrix4(this.rotMat).add(this.cameraPos);
    this.targetVec.subVectors(this.planePoint, this.lookAtPos).reflect(this.planeNormal).negate().add(this.planePoint);

    const vcam = this.virtualCamera;
    vcam.fov = mainCamera.fov;
    vcam.aspect = mainCamera.aspect;
    vcam.near = mainCamera.near;
    vcam.far = mainCamera.far;
    vcam.zoom = mainCamera.zoom;
    vcam.coordinateSystem = options.isWebGpu
      ? THREE.WebGPUCoordinateSystem
      : THREE.WebGLCoordinateSystem;
    vcam.position.copy(this.viewVec);
    vcam.up.set(0, 1, 0).applyMatrix4(this.rotMat).reflect(this.planeNormal);
    vcam.lookAt(this.targetVec);
    vcam.updateMatrixWorld();
    vcam.updateProjectionMatrix();

    // Update WebGL projective UV matrix BEFORE oblique near-plane modifies Z row
    this.overlayMesh.updateMatrixWorld();
    this.textureMatrix.copy(BIAS_MATRIX);
    this.textureMatrix.multiply(vcam.projectionMatrix);
    this.textureMatrix.multiply(vcam.matrixWorldInverse);
    this.textureMatrix.multiply(this.overlayMesh.matrixWorld);

    // Apply oblique near-plane clip so nothing at or below the court floor leaks into the reflection
    this.reflectorPlane.setFromNormalAndCoplanarPoint(this.planeNormal, this.planePoint);
    this.reflectorPlane.applyMatrix4(vcam.matrixWorldInverse);
    applyObliqueNearClipPlane(vcam.projectionMatrix, this.reflectorPlane, options.isWebGpu);

    // Calibrated reflection intensity & roughness blur spread
    const baseStrength = options.isLabFlat ? 0.50 : 0.62;
    const strength = options.previewAimbot ? baseStrength * 0.72 : baseStrength;
    const blurRadius = options.preset === 'ultra' ? 2.5 : 2.8;

    if (this.webglUniforms) {
      this.webglUniforms.tReflection.value = this.renderTarget.texture;
      this.webglUniforms.uTextureMatrix.value.copy(this.textureMatrix);
      this.webglUniforms.uTexelSize.value.set(1 / width, 1 / height);
      this.webglUniforms.uBlurRadius.value = blurRadius;
      this.webglUniforms.uStrength.value = strength;
      this.webglUniforms.uBoundsHalf.value.set(this.halfW, this.halfD);
      this.webglUniforms.uCenterXZ.value.set(this.centerX, this.centerZ);
      this.webglUniforms.uIsLabFlat.value = options.isLabFlat ? 1.0 : 0.0;
    } else if (this.webgpuUniforms) {
      this.webgpuUniforms.uTexelSize.value.set(1 / width, 1 / height);
      this.webgpuUniforms.uBlurRadius.value = blurRadius;
      this.webgpuUniforms.uStrength.value = strength;
      this.webgpuUniforms.uBoundsHalf.value.set(this.halfW, this.halfD);
      this.webgpuUniforms.uCenterXZ.value.set(this.centerX, this.centerZ);
      this.webgpuUniforms.uIsLabFlat.value = options.isLabFlat ? 1.0 : 0.0;
    }

    // Pause shadow map updates so the reflection pass reuses the already-baked shadow map at 0 shadow cost
    // (reuses hoisted `_savedLightStates` entries -> 0 per-frame allocations)
    let savedCount = 0;
    for (const child of this.scene.children) {
      const light = child as THREE.Light & { shadow?: THREE.LightShadow };
      if (!light.isLight || !light.shadow || !light.castShadow) continue;
      let entry = this._savedLightStates[savedCount];
      if (!entry) {
        entry = { shadow: null, autoUpdate: false, needsUpdate: false };
        this._savedLightStates.push(entry);
      }
      entry.shadow = light.shadow;
      entry.autoUpdate = light.shadow.autoUpdate;
      entry.needsUpdate = light.shadow.needsUpdate;
      savedCount += 1;
      light.shadow.autoUpdate = false;
      light.shadow.needsUpdate = false;
    }

    const prevRendererShadowAutoUpdate = renderer.shadowMap.autoUpdate;
    const prevTarget = renderer.getRenderTarget();
    const prevMrt = typeof renderer.getMRT === 'function' ? renderer.getMRT() : undefined;
    const prevAutoClear = renderer.autoClear;

    this.overlayMesh.visible = false;
    let renderedOk = false;

    try {
      if ('autoUpdate' in renderer.shadowMap) {
        renderer.shadowMap.autoUpdate = false;
      }
      if (typeof renderer.setMRT === 'function') {
        renderer.setMRT(null);
      }
      renderer.setRenderTarget(this.renderTarget);
      if (typeof renderer.autoClear === 'boolean') {
        renderer.autoClear = true;
      }
      renderer.render(this.scene, vcam);
      renderedOk = true;
    } catch (err) {
      this.failed = true;
      console.warn(
        '[SimulatedFloorReflector] Reflection pass unavailable on this GPU context, falling back to PBR IBL:',
        err,
      );
    } finally {
      if (typeof renderer.setMRT === 'function' && prevMrt !== undefined) {
        renderer.setMRT(prevMrt);
      }
      renderer.setRenderTarget(prevTarget);
      if (typeof renderer.autoClear === 'boolean' && prevAutoClear !== undefined) {
        renderer.autoClear = prevAutoClear;
      }
      if ('autoUpdate' in renderer.shadowMap && prevRendererShadowAutoUpdate !== undefined) {
        renderer.shadowMap.autoUpdate = prevRendererShadowAutoUpdate;
      }
      for (let i = 0; i < savedCount; i++) {
        const s = this._savedLightStates[i];
        if (s.shadow) {
          s.shadow.autoUpdate = s.autoUpdate;
          s.shadow.needsUpdate = s.needsUpdate;
          s.shadow = null;
        }
      }
      this.overlayMesh.visible = renderedOk && !this.disposed;
    }

    return renderedOk;
  }

  private initWebGlResources(width: number, height: number): void {
    const rt = new THREE.WebGLRenderTarget(width, height, {
      type: THREE.HalfFloatType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: true,
      stencilBuffer: false,
      samples: 0,
    });
    rt.texture.name = 'SimMaster.SimulatedFloorReflection';
    rt.texture.generateMipmaps = false;

    const uniforms: WebGlReflectorUniforms = {
      tReflection: { value: rt.texture },
      uTextureMatrix: { value: new THREE.Matrix4() },
      uTexelSize: { value: new THREE.Vector2(1 / width, 1 / height) },
      uBlurRadius: { value: 2.6 },
      uStrength: { value: 0.62 },
      uBoundsHalf: { value: new THREE.Vector2(this.halfW, this.halfD) },
      uCenterXZ: { value: new THREE.Vector2(this.centerX, this.centerZ) },
      uIsLabFlat: { value: this.isLabFlat ? 1.0 : 0.0 },
    };

    const mat = new THREE.ShaderMaterial({
      name: 'SimMaster.SimulatedFloorReflectorWebGL',
      uniforms: uniforms as unknown as Record<string, THREE.IUniform>,
      vertexShader: SIMULATED_REFLECTION_GLSL_VERT,
      fragmentShader: SIMULATED_REFLECTION_GLSL_FRAG,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.FrontSide,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
      toneMapped: false,
    });

    this.renderTarget = rt;
    this.webglUniforms = uniforms;
    this.material = mat;
    this.mountOverlayMesh(mat);
  }

  private async initWebGpuResources(width: number, height: number): Promise<void> {
    try {
      const [webgpuMod, tslMod] = await Promise.all([
        import('three/webgpu'),
        import('three/tsl'),
      ]);
      if (this.disposed) return;

      const rt = new webgpuMod.RenderTarget(width, height, {
        type: THREE.HalfFloatType,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        depthBuffer: true,
        stencilBuffer: false,
      });
      const rtTex = rt.texture as THREE.Texture;
      rtTex.name = 'SimMaster.SimulatedFloorReflectionWebGPU';
      rtTex.generateMipmaps = false;

      const {
        Fn,
        abs,
        cameraPosition,
        clamp,
        float,
        length,
        max,
        mix,
        positionWorld,
        pow,
        smoothstep,
        texture,
        uniform,
        vec2,
        vec3,
        viewportUV,
      } = tslMod;

      const uTexelSize = uniform(new THREE.Vector2(1 / width, 1 / height));
      const uBlurRadius = uniform(2.6);
      const uStrength = uniform(0.62);
      const uBoundsHalf = uniform(new THREE.Vector2(this.halfW, this.halfD));
      const uCenterXZ = uniform(new THREE.Vector2(this.centerX, this.centerZ));
      const uIsLabFlat = uniform(this.isLabFlat ? 1.0 : 0.0);

      const sampleKaris = (sampleUv: ReturnType<typeof clamp>) => {
        const c = max(texture(rtTex, sampleUv).rgb, vec3(0.0, 0.0, 0.0));
        const peak = max(c.r, max(c.g, c.b));
        return c.div(float(1.0).add(peak.mul(0.35)));
      };

      const reflectionColorNode = Fn(() => {
        const baseUv = viewportUV.flipX();
        const stepUv = uTexelSize.mul(vec2(uBlurRadius.mul(0.85), uBlurRadius.mul(1.45)));
        const diagUv = stepUv.mul(1.32);
        const uvMin = vec2(0.002, 0.002);
        const uvMax = vec2(0.998, 0.998);

        const c0 = sampleKaris(clamp(baseUv, uvMin, uvMax)).mul(0.24);
        const c1 = sampleKaris(clamp(baseUv.add(vec2(stepUv.x, float(0.0))), uvMin, uvMax)).mul(0.11);
        const c2 = sampleKaris(clamp(baseUv.sub(vec2(stepUv.x, float(0.0))), uvMin, uvMax)).mul(0.11);
        const c3 = sampleKaris(clamp(baseUv.add(vec2(float(0.0), stepUv.y)), uvMin, uvMax)).mul(0.11);
        const c4 = sampleKaris(clamp(baseUv.sub(vec2(float(0.0), stepUv.y)), uvMin, uvMax)).mul(0.11);
        const c5 = sampleKaris(clamp(baseUv.add(vec2(diagUv.x, diagUv.y)), uvMin, uvMax)).mul(0.08);
        const c6 = sampleKaris(clamp(baseUv.add(vec2(diagUv.x.negate(), diagUv.y)), uvMin, uvMax)).mul(0.08);
        const c7 = sampleKaris(clamp(baseUv.add(vec2(diagUv.x, diagUv.y.negate())), uvMin, uvMax)).mul(0.08);
        const c8 = sampleKaris(clamp(baseUv.sub(vec2(diagUv.x, diagUv.y)), uvMin, uvMax)).mul(0.08);

        return c0.add(c1).add(c2).add(c3).add(c4).add(c5).add(c6).add(c7).add(c8);
      })();

      const reflectionOpacityNode = Fn(() => {
        const toCam = cameraPosition.sub(positionWorld);
        const viewDist = length(toCam);
        const viewDir = toCam.div(max(viewDist, float(1e-4)));
        const noV = clamp(viewDir.y, float(0.0), float(1.0));
        const fresnel = mix(float(0.14), float(1.0), pow(float(1.0).sub(noV), float(3.2)));

        const relXZ = positionWorld.xz.sub(uCenterXZ);
        const edgeX = float(1.0).sub(
          smoothstep(max(float(0.1), uBoundsHalf.x.sub(0.85)), max(float(0.2), uBoundsHalf.x.sub(0.04)), abs(relXZ.x)),
        );
        const edgeZ = float(1.0).sub(
          smoothstep(max(float(0.1), uBoundsHalf.y.sub(0.85)), max(float(0.2), uBoundsHalf.y.sub(0.04)), abs(relXZ.y)),
        );
        const rectFade = edgeX.mul(edgeZ);
        const radialFade = float(1.0).sub(smoothstep(float(10.0), float(22.0), length(relXZ)));
        const boundsFade = mix(rectFade, radialFade, uIsLabFlat);
        const distFade = float(1.0).sub(smoothstep(float(26.0), float(58.0), viewDist));

        return clamp(fresnel.mul(uStrength).mul(boundsFade).mul(distFade), float(0.0), float(0.88));
      })();

      const mat = new webgpuMod.MeshBasicNodeMaterial({
        transparent: true,
        depthTest: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        side: THREE.FrontSide,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      });
      mat.name = 'SimMaster.SimulatedFloorReflectorWebGPU';
      mat.colorNode = reflectionColorNode;
      mat.opacityNode = reflectionOpacityNode;

      if (this.disposed) {
        rt.dispose();
        mat.dispose();
        return;
      }

      this.renderTarget = rt as unknown as THREE.RenderTarget;
      this.webgpuUniforms = {
        uTexelSize: uTexelSize as unknown as { value: THREE.Vector2 },
        uBlurRadius: uBlurRadius as unknown as { value: number },
        uStrength: uStrength as unknown as { value: number },
        uBoundsHalf: uBoundsHalf as unknown as { value: THREE.Vector2 },
        uCenterXZ: uCenterXZ as unknown as { value: THREE.Vector2 },
        uIsLabFlat: uIsLabFlat as unknown as { value: number },
      };
      this.material = mat;
      this.mountOverlayMesh(mat);
    } catch (err) {
      this.failed = true;
      console.warn(
        '[SimulatedFloorReflector] WebGPU TSL reflector init failed, falling back to PBR IBL:',
        err,
      );
    }
  }

  private mountOverlayMesh(material: THREE.Material): void {
    const geo = new THREE.PlaneGeometry(1, 1);
    geo.rotateX(-Math.PI * 0.5);
    const mesh = new THREE.Mesh(geo, material);
    mesh.name = 'SimulatedFloorReflector';
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.frustumCulled = false;
    mesh.renderOrder = 2;
    mesh.visible = false;

    this.geometry = geo;
    this.overlayMesh = mesh;
    this.applyOverlayTransform();
    this.scene.add(mesh);
  }

  private applyOverlayTransform(): void {
    if (!this.overlayMesh) return;
    this.overlayMesh.position.set(this.centerX, this.planeY + OVERLAY_Y_LIFT, this.centerZ);
    this.overlayMesh.scale.set(this.halfW * 2, 1, this.halfD * 2);
    this.overlayMesh.updateMatrixWorld();
  }

  dispose(): void {
    this.disposed = true;
    this.webgpuInitPromise = null;

    if (this.overlayMesh) {
      this.scene.remove(this.overlayMesh);
      this.overlayMesh = null;
    }
    this.geometry?.dispose();
    this.geometry = null;
    this.material?.dispose();
    this.material = null;
    this.renderTarget?.dispose();
    this.renderTarget = null;
    this.webglUniforms = null;
    this.webgpuUniforms = null;
    this._savedLightStates.length = 0;
  }
}
