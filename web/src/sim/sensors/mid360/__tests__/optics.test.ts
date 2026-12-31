import { expect, it, vi } from 'vitest';
import { evaluateMid360LayeredRay, RMUC_905NM_MATERIAL_PRESETS } from '../../Mid360ReflectivityModel';

it('attenuates the far return through both close acrylic layers without drawing a second glass echo', () => {
  const next = vi.fn(() => 0);
  const ray = evaluateMid360LayeredRay([
    { surfaceId: 'front', material: 'acrylic_fence', rangeM: 2, cosTheta: 1 },
    { surfaceId: 'back', material: 'acrylic_fence', rangeM: 2.1, cosTheta: 1 },
    { surfaceId: 'wall', material: 'concrete_wall', rangeM: 5, cosTheta: 1 },
  ], {
    rng: { next, nextGaussian: () => 0 },
    sensorConfig: { returnMode: 'dual', dualReturnMinSeparationM: 0.3 },
    disableDropout: true, disableNoise: true,
  });

  const { acrylic_fence: glass, concrete_wall: wall } = RMUC_905NM_MATERIAL_PRESETS;
  const ior = glass.ior ?? 1.52;
  const reflection = ((ior - 1) / (ior + 1)) ** 2;
  const oneWay = glass.t_glass * (1 - reflection);
  expect(next).toHaveBeenCalledOnce();
  expect(ray.returns.map(hit => hit.surfaceId)).toEqual(['front', 'wall']);
  expect(ray.returns[1].rawIntensity).toBeCloseTo(150 * wall.rho_d * oneWay ** 4, 10);
});
