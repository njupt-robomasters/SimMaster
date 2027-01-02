import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { MeshoptDecoder } from 'meshoptimizer';

const PRODUCTION_MATERIAL_GROUPS = new Set([
  'plate', 'cnc', 'armor_body', 'led_housing', 'sensor_body',
  'rubber', 'friction_rubber', 'motor', 'armor_screen', 'health_bar', 'aux_led',
]);

// Measure indexed geometry: several finishes can share the same POSITION buffer.
// Meshopt stores dimensions as normalized coordinates with a per-node scale.
function pointsMillimeters(primitive, scale) {
  const position = primitive.getAttribute('POSITION');
  const indices = new Set(primitive.getIndices().getArray());
  return Array.from(indices, index => position.getElement(index, []).map((v, i) => v * scale[i] * 1000));
}

function bounds(points) {
  return [0, 1, 2].map(axis => {
    const coords = points.map(p => p[axis]);
    const min = Math.min(...coords);
    const max = Math.max(...coords);
    return { axis, span: max - min, mid: (max + min) / 2 };
  }).sort((a, b) => a.span - b.span);
}

function checkRollers(points, thickness, gap) {
  // Split along the longest dimension. The two hubs can have slightly offset axes.
  const { axis, mid } = bounds(points)[2];
  const left = points.filter(p => p[axis] < mid);
  const right = points.filter(p => p[axis] > mid);
  for (const wheel of [left, right]) {
    const spans = bounds(wheel).map(d => d.span);
    assert.ok([thickness, 60, 60].every((mm, i) => Math.abs(spans[i] - mm) < 0.5),
      `expected a 60 mm friction wheel, measured ${spans} mm`);
  }
  const clearance = Math.min(...right.map(p => p[axis])) - Math.max(...left.map(p => p[axis]));
  assert.ok(Math.abs(clearance - gap) < 0.5, `roller clearance ${clearance} mm`);
}

const samples = [
  { id: 'wheel_leg', wheels: 2, diameter: 120, thickness: 21, gap: 13 },
  { id: 'tunnel_sentry', wheels: 4, diameter: 130, thickness: 14, gap: 14 },
];
for (const { id, wheels, diameter, thickness, gap } of samples) {
  test(`${id} ships separate black tire treads and a pair of white launcher rollers`, async () => {
    await MeshoptDecoder.ready;
    const io = new NodeIO().registerExtensions(ALL_EXTENSIONS)
      .registerDependencies({ 'meshopt.decoder': MeshoptDecoder });
    const model = new URL(`../../assets/robots/${id}/model/`, import.meta.url);
    const materialsDoc = JSON.parse(await readFile(new URL('materials.json', model), 'utf8'));
    const { materials } = materialsDoc;
    assert.equal(materialsDoc.nir905CalibrationApplied, undefined, `${id} production materials.json must not inject nir905 metadata`);
    assert.equal(materialsDoc.nir905Calibration, undefined, `${id} production materials.json must not inject nir905 metadata`);
    const root = (await io.readBinary(await readFile(new URL('robot.glb', model)))).getRoot();
    const tires = new Map();
    const rollers = [];
    const seen = new Set();
    for (const node of root.listNodes()) {
      const mesh = node.getMesh();
      if (!mesh) continue;
      for (const primitive of mesh.listPrimitives()) {
        const surface = primitive.getMaterial();
        const name = surface.getName();
        seen.add(name);
        const { partId, materialGroup: group, nir905 } = materials[name];
        assert.equal(partId, mesh.getName(), name);
        assert.ok(PRODUCTION_MATERIAL_GROUPS.has(group), `Unknown production materialGroup "${group}" for ${name}`);
        assert.equal(nir905, undefined, `Production materials.json entry "${name}" must not carry unshipped nir905 block`);
        if (group !== 'rubber' && group !== 'friction_rubber') continue;
        const rgb = surface.getBaseColorFactor().slice(0, 3);
        assert.equal(surface.getMetallicFactor(), 0, name);
        assert.ok(surface.getRoughnessFactor() >= 0.8, name);
        const points = pointsMillimeters(primitive, node.getScale());
        if (group === 'rubber') {
          assert.ok(Math.max(...rgb) < 0.05, name);
          if (!tires.has(partId)) tires.set(partId, []);
          tires.get(partId).push(...points);
        } else {
          assert.ok(Math.min(...rgb) > 0.7, name);
          rollers.push(...points);
        }
      }
    }
    const rear = new Set(['health_bar', 'aux_led', 'led_housing']);
    const body = Object.keys(materials).filter(name => !rear.has(materials[name].materialGroup));
    assert.deepEqual(seen, new Set(body));
    assert.equal(tires.size, wheels);
    for (const [partId, points] of tires) {
      const outer = bounds(points)[2].span;
      assert.ok(Math.abs(outer - diameter) < 1, `${partId} tread measures ${outer} mm`);
    }
    assert.ok(rollers.length, 'the launcher requires a separate white rubber surface');
    checkRollers(rollers, thickness, gap);
  });
}
