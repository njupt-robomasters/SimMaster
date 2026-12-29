export interface ParsedGlbSummary {
  nodes: Set<string>;
  materials: string[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// The second Meshopt buffer is virtual. Every decoded view must point back to the embedded BIN.
function hasMeshoptFallback(gltf: Record<string, unknown>, buffers: unknown[], maxBytes: number): boolean {
  const ext = 'EXT_meshopt_compression';
  if (buffers.length !== 2 || !Array.isArray(gltf.extensionsRequired) || !gltf.extensionsRequired.includes(ext) ||
      !Array.isArray(gltf.bufferViews)) return false;

  const fallback = buffers[1];
  if (!isObject(fallback) || 'uri' in fallback || typeof fallback.byteLength !== 'number' ||
      !Number.isInteger(fallback.byteLength) || fallback.byteLength < 1 || fallback.byteLength > maxBytes ||
      !isObject(fallback.extensions) || !isObject(fallback.extensions[ext]) ||
      fallback.extensions[ext].fallback !== true) return false;

  let decoded = false;
  for (const view of gltf.bufferViews) {
    if (view?.buffer === 0) continue;
    if (view?.buffer !== 1 || view.extensions?.[ext]?.buffer !== 0) return false;
    decoded = true;
  }
  return decoded;
}

function inspectLinks(nodes: unknown): Set<string> | string {
  if (!Array.isArray(nodes)) return 'Missing GLB nodes.';
  const children = new Set<number>();
  for (const node of nodes) {
    if (!isObject(node) || (node.name != null && typeof node.name !== 'string')) return 'Invalid GLB node.';
    if (node.children === undefined) continue;
    if (!Array.isArray(node.children)) return 'Invalid GLB children.';
    for (const child of node.children) {
      if (!Number.isInteger(child) || child < 0 || child >= nodes.length || children.has(child)) {
        return 'Invalid GLB child index.';
      }
      children.add(child);
    }
  }

  // Match RobotPackageValidator.CheckLinks and render/assets/resident.cpp. Quantization can
  // add mesh-only leaves that share their parent's transform instead of consuming a link.
  const names = new Set<string>();
  let links = 0;
  for (const [index, node] of nodes.entries()) {
    if (node.name) names.add(node.name);
    else if (children.has(index) && 'mesh' in node && !node.children?.length) continue;
    links++;
  }
  return names.has('base_link') && links <= 28 ? names : 'GLB must contain base_link and at most 28 links.';
}

export function inspectRobotGlb(
  gltf: Record<string, unknown>, binLength: number, maxDecodedBytes: number,
): ParsedGlbSummary | string {
  const buffers = gltf.buffers;
  if (!Array.isArray(buffers) || !isObject(buffers[0]) ||
      (buffers.length !== 1 && !hasMeshoptFallback(gltf, buffers, maxDecodedBytes))) {
    return 'GLB must contain one embedded BIN buffer.';
  }
  if ('uri' in buffers[0]) return 'GLB buffers must be embedded.';
  if (gltf.images !== undefined && (!Array.isArray(gltf.images) ||
      gltf.images.some(image => !isObject(image) || 'uri' in image))) {
    return 'GLB images must be embedded.';
  }
  const length = buffers[0].byteLength;
  if (typeof length !== 'number' || !Number.isInteger(length) || length < 0 || binLength < length || binLength - length > 3) {
    return 'Invalid GLB binary chunk length.';
  }
  const nodes = inspectLinks(gltf.nodes);
  if (typeof nodes === 'string') return nodes;
  if (!Array.isArray(gltf.materials) || gltf.materials.some(m => typeof m?.name !== 'string' || !m.name.trim())) {
    return 'GLB materials must have names.';
  }
  return { nodes, materials: gltf.materials.map(m => m.name) };
}
