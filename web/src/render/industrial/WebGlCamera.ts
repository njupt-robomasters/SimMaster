import * as THREE from 'three';
import {
  CameraTargets, hideExcludedObjectsForIndustrialPass, restoreHiddenObjects, type CameraFrame,
} from './CameraTargets';
import type { IndustrialFrameEncoder } from './IndustrialFrameEncoder';
import { WebGlPixelReadback } from './WebGlPixelReadback';
import {
  INDUSTRIAL_POST_VERTEX_SHADER, INDUSTRIAL_POST_FRAGMENT_SHADER, INDUSTRIAL_BAYER_POST_FRAGMENT_SHADER,
} from './WebGlShaders';

/** Synchronous WebGL reads arrive bottom-up. Async PBO reads are flipped by the shader. */
export class WebGlCameraTargets extends CameraTargets<THREE.WebGLRenderTarget> {
  readonly rgbaBottomUp: Uint8Array<ArrayBuffer>;
  readonly bayerBottomUp: Uint8Array<ArrayBuffer>;

  constructor(width: number, height: number, samples: number) {
    super(THREE.WebGLRenderTarget, width, height, samples);
    this.rgbaBottomUp = new Uint8Array(width * height * 4);
    this.bayerBottomUp = new Uint8Array(width * height);
  }
}

function uniforms() {
  return {
    tHdr: { value: null as THREE.Texture | null },
    uExposure: { value: 0.125 },
    uTemperature: { value: 0 },
    uTint: { value: 0 },
    uGamma: { value: 1 },
    uSaturation: { value: 1 },
    uContrast: { value: 1 },
    uFlipY: { value: 0 },
  };
}

function createPost<U extends Record<string, THREE.IUniform>>(
  geometry: THREE.PlaneGeometry, name: string, fragmentShader: string, uniforms: U,
) {
  const material = new THREE.ShaderMaterial({
    name, uniforms, vertexShader: INDUSTRIAL_POST_VERTEX_SHADER, fragmentShader,
    depthTest: false, depthWrite: false, toneMapped: false,
  });
  const quad = new THREE.Mesh(geometry, material);
  quad.frustumCulled = false;
  const scene = new THREE.Scene();
  scene.add(quad);
  return { uniforms, scene, material };
}

function createCameraPost() {
  const geometry = new THREE.PlaneGeometry(2, 2);
  const rgba = createPost(geometry, 'IndustrialCameraPostPass', INDUSTRIAL_POST_FRAGMENT_SHADER, uniforms());
  const bayer = createPost(geometry, 'IndustrialCameraBayerPostPass', INDUSTRIAL_BAYER_POST_FRAGMENT_SHADER, {
    ...uniforms(), uInvWidth: { value: 1 / 1440 }, uHeight: { value: 1080 },
  });
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  return { geometry, camera, rgba, bayer };
}

export class WebGlCamera {
  private readonly readback = new WebGlPixelReadback();
  private post: ReturnType<typeof createCameraPost> | null = null;

  constructor(private readonly encoder: IndustrialFrameEncoder) {}

  poll(renderer: THREE.WebGLRenderer, targets: WebGlCameraTargets): void {
    this.readback.poll(renderer, targets, this.encoder);
  }

  capture(frame: CameraFrame, renderer: THREE.WebGLRenderer, targets: WebGlCameraTargets): void {
    const post = this.post ??= createCameraPost();
    const { width, height } = targets;
    const packed = this.encoder.codec === 'bayer_rg8' ? targets.packed : null;
    const target = packed ?? targets.ldr;
    const pass = packed ? post.bayer : post.rgba;
    const source = packed ? targets.bayerBottomUp : targets.rgbaBottomUp;
    const mode = this.readback.prepare(renderer, targets, Boolean(packed));
    if (mode === 'busy') return;

    const prevTarget = renderer.getRenderTarget();
    const prevExposure = renderer.toneMappingExposure;
    const prevToneMapping = renderer.toneMapping;
    const hidden = hideExcludedObjectsForIndustrialPass(frame.scene, frame.localRobotId);
    try {
      renderer.setRenderTarget(targets.hdr);
      if (typeof renderer.clear === 'function') renderer.clear();
      renderer.render(frame.scene, frame.camera);

      const u = pass.uniforms;
      u.tHdr.value = targets.hdr.texture;
      u.uExposure.value = frame.grading.exposure;
      u.uTemperature.value = frame.grading.temperature;
      u.uTint.value = frame.grading.tint;
      u.uGamma.value = frame.grading.gamma;
      u.uSaturation.value = frame.grading.saturation;
      u.uContrast.value = frame.grading.contrast;
      u.uFlipY.value = mode === 'pbo' ? 1 : 0;
      if (packed) {
        post.bayer.uniforms.uInvWidth.value = 1 / width;
        post.bayer.uniforms.uHeight.value = height;
      }
      renderer.setRenderTarget(target);
      renderer.render(pass.scene, post.camera);
      if (mode === 'pbo') {
        if (this.readback.submit(frame)) return;
        // A failed fence requires another draw without the PBO's shader flip.
        u.uFlipY.value = 0;
        renderer.render(pass.scene, post.camera);
      }
      renderer.readRenderTargetPixels(target, 0, 0, target.width, height, source);
    } finally {
      restoreHiddenObjects(hidden);
      renderer.setRenderTarget(prevTarget);
      renderer.toneMapping = prevToneMapping;
      renderer.toneMappingExposure = prevExposure;
    }

    const dst = packed ? targets.bayer : targets.rgba;
    const rowBytes = target.width * 4;
    for (let y = 0; y < height; y++) {
      const start = (height - 1 - y) * rowBytes;
      dst.set(source.subarray(start, start + rowBytes), y * rowBytes);
    }
    if (packed) this.encoder.emitBayer(targets, frame);
    else this.encoder.emitRgba(targets, frame);
  }

  reset(): void { this.readback.reset(); }

  dispose(): void {
    this.reset();
    this.post?.rgba.material.dispose();
    this.post?.bayer.material.dispose();
    this.post?.geometry.dispose();
    this.post = null;
  }
}
