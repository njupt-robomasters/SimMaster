import * as THREE from 'three';
import type { Node, NodeBuilder, NodeBuilderContext, NodeFrame, Renderer, TempNode } from 'three/webgpu';
import type { ShaderNodeObject } from 'three/tsl';

type Size = { width: number; height: number };
type WebGpu = typeof import('three/webgpu');
type Tsl = typeof import('three/tsl');
type RendererState = ReturnType<WebGpu['RendererUtils']['resetRendererState']>;
type GradeTexture = ReturnType<Tsl['passTexture']>;

// The drawing buffer can change on every quality swap. The standard RTTNode
// keeps the first size in r175, so the grade pass owns its target and texel size.
export function createDrawingBufferGrade(
  webgpuMod: WebGpu,
  tslMod: Tsl,
  input: ShaderNodeObject<Node>,
) {
  const { NodeUpdateType, nodeObject, uniform } = tslMod;
  // r175's PassTextureNode only calls build() on the producing node. Its
  // declaration requires a full scene PassNode, while this pass draws a quad.
  const passTexture = tslMod.passTexture as (pass: TempNode, texture: THREE.Texture) => GradeTexture;
  // RendererUtils allocates the first state lazily and then reuses it.
  const reset = webgpuMod.RendererUtils.resetRendererState as (
    renderer: Renderer, state?: RendererState,
  ) => RendererState;
  const sizeScratch = new THREE.Vector2();
  const invSizeUniform = uniform(new THREE.Vector2(1 / 1280, 1 / 720));
  const quadMesh = new webgpuMod.QuadMesh();
  let rendererState: RendererState | undefined;
  let warmSize: Size | undefined;

  class DrawingBufferGradeNode extends webgpuMod.TempNode {
    private readonly _renderTarget: THREE.RenderTarget;
    private readonly _material: InstanceType<WebGpu['NodeMaterial']>;
    private readonly _textureNode: GradeTexture;

    constructor(readonly inputNode: ShaderNodeObject<Node>) {
      super('vec4');
      this.updateBeforeType = NodeUpdateType.FRAME;
      this._renderTarget = new webgpuMod.RenderTarget(1, 1, {
        depthBuffer: false,
        type: webgpuMod.HalfFloatType,
        minFilter: webgpuMod.LinearFilter,
        magFilter: webgpuMod.LinearFilter,
      });
      const rtTex = this._renderTarget.texture;
      rtTex.name = 'SimMaster.gradedLdr';
      rtTex.generateMipmaps = false;
      rtTex.wrapS = webgpuMod.ClampToEdgeWrapping;
      rtTex.wrapT = webgpuMod.ClampToEdgeWrapping;
      this._material = new webgpuMod.NodeMaterial();
      this._material.name = 'SimMaster.gradedLdrMat';
      this._textureNode = passTexture(this, rtTex);
    }

    getTextureNode(): GradeTexture {
      return this._textureNode;
    }

    override updateBefore(frame: NodeFrame & { renderer: Renderer }): void {
      const r = frame.renderer;
      rendererState = reset(r, rendererState);
      const size = warmSize ?? r.getDrawingBufferSize(sizeScratch);
      const w = Math.max(1, Math.floor(size.width));
      const h = Math.max(1, Math.floor(size.height));
      if (this._renderTarget.width !== w || this._renderTarget.height !== h) {
        this._renderTarget.setSize(w, h);
      }
      invSizeUniform.value.set(1 / w, 1 / h);
      r.setRenderTarget(this._renderTarget);
      quadMesh.material = this._material;
      quadMesh.render(r);
      webgpuMod.RendererUtils.restoreRendererState(r, rendererState);
    }

    override setup(builder: NodeBuilder & { getSharedContext(): NodeBuilderContext }): GradeTexture {
      this._material.fragmentNode = this.inputNode.context(builder.getSharedContext());
      this._material.needsUpdate = true;
      return this._textureNode;
    }

    override dispose(): void {
      this._renderTarget.dispose();
      this._material.dispose();
      quadMesh.material = null as unknown as THREE.Material;
      (quadMesh as unknown as { dispose?: () => void }).dispose?.();
      rendererState = undefined;
      super.dispose();
    }
  }

  const gradePass = new DrawingBufferGradeNode(input);
  return {
    gradedTexNode: nodeObject(gradePass).getTextureNode(),
    invSizeUniform,
    setWarmSize(size: Size | undefined) { warmSize = size; },
    dispose() { gradePass.dispose(); },
  };
}
