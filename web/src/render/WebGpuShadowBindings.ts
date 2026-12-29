interface TextureBinding {
  isSampledTexture?: boolean;
  generation?: number;
  texture: { isDepthTexture?: boolean; isRenderTargetTexture?: boolean; version: number };
}

interface Drawable {
  getBindings(): { bindings: TextureBinding[] }[];
}

export interface WebGpuShadowNodes {
  needsRefresh(drawable: Drawable): boolean;
}

/**
 * Three r175 skips unchanged objects sharing a node material. Its observer
 * compares material textures but misses ShadowNode's depth and color targets.
 * Reflection and industrial cameras may draw before the main camera resizes
 * the shadow map. Check the actual bound generation on each subsequent use,
 * including objects that were out of view at the time of the resize.
 */
export function trackShadowBindings(nodes: WebGpuShadowNodes): void {
  const needsRefresh = nodes.needsRefresh.bind(nodes);
  const targets = new WeakMap<Drawable, TextureBinding[]>();
  nodes.needsRefresh = drawable => {
    if (needsRefresh(drawable)) return true;
    let sampled = targets.get(drawable);
    if (!sampled) {
      sampled = [];
      for (const group of drawable.getBindings()) {
        for (const binding of group.bindings) {
          if (binding.isSampledTexture && (binding.texture.isRenderTargetTexture || binding.texture.isDepthTexture)) {
            sampled.push(binding);
          }
        }
      }
      targets.set(drawable, sampled);
    }
    for (const binding of sampled) {
      if (binding.generation !== binding.texture.version) return true;
    }
    return false;
  };
}
