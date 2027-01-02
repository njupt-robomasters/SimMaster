import * as THREE from 'three';
import {
  PROP_GROUP_CROWN_BLUE,
  PROP_GROUP_CROWN_RED,
  PROP_GROUP_OUTPOST_BLUE_FOOT,
  PROP_GROUP_OUTPOST_RED_FOOT,
} from '../PropAssembly';
import type { PropTextures } from './ArenaAssets';

interface StickerPlacement {
  cx: number;
  cy: number;
  cz: number;
  nx: number;
  ny: number;
  nz: number;
}

type StickerMesh = THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;

function buildStickerQuadMesh(
  tex: THREE.Texture,
  widthM: number,
  heightM: number,
  liftM: number,
  placements: readonly StickerPlacement[],
): StickerMesh {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  let vertBase = 0;

  for (const pl of placements) {
    const nLen = Math.hypot(pl.nx, pl.ny, pl.nz);
    if (nLen < 1e-6) continue;
    const nx = pl.nx / nLen;
    const ny = pl.ny / nLen;
    const nz = pl.nz / nLen;

    let ux = -nx * ny;
    let uy = 1 - ny * ny;
    let uz = -nz * ny;
    const uLen = Math.hypot(ux, uy, uz);
    if (uLen < 1e-6) continue;
    ux /= uLen;
    uy /= uLen;
    uz /= uLen;

    let rx = uy * nz - uz * ny;
    let ry = uz * nx - ux * nz;
    let rz = ux * ny - uy * nx;
    const rLen = Math.hypot(rx, ry, rz);
    if (rLen < 1e-6) continue;
    rx /= rLen;
    ry /= rLen;
    rz /= rLen;

    const hw = widthM * 0.5;
    const hh = heightM * 0.5;
    const ox = pl.cx + nx * liftM;
    const oy = pl.cy + ny * liftM;
    const oz = pl.cz + nz * liftM;

    const corners: Array<[number, number, number, number]> = [
      [-hw, hh, 0, 0],
      [hw, hh, 1, 0],
      [hw, -hh, 1, 1],
      [-hw, -hh, 0, 1],
    ];
    for (const [cx, cy, u, v] of corners) {
      positions.push(
        ox + rx * cx + ux * cy,
        oy + ry * cx + uy * cy,
        oz + rz * cx + uz * cy,
      );
      normals.push(nx, ny, nz);
      uvs.push(u, v);
    }

    indices.push(vertBase, vertBase + 2, vertBase + 1);
    indices.push(vertBase, vertBase + 3, vertBase + 2);
    vertBase += 4;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);

  const mat = new THREE.MeshStandardMaterial({
    map: tex,
    alphaTest: 0.45,
    roughness: 0.68,
    metalness: 0.0,
    envMapIntensity: 0.22,
    side: THREE.DoubleSide,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  mesh.castShadow = false;
  return mesh;
}

export function mountDartStickers(
  { baseDart, outpostDart }: PropTextures,
  addStickerToGroup: (group: number, mesh: StickerMesh) => void,
): void {
  if (baseDart) {
    addStickerToGroup(
      PROP_GROUP_CROWN_RED,
      buildStickerQuadMesh(baseDart, 0.124, 0.1144, 0.0014, [
        { cx: 2.41171, cy: 1.3203, cz: -7.50016, nx: 0.46175, ny: 0.88701, nz: 0.0 },
      ]),
    );
    addStickerToGroup(
      PROP_GROUP_CROWN_BLUE,
      buildStickerQuadMesh(baseDart, 0.124, 0.1144, 0.0014, [
        { cx: 25.58988, cy: 1.3203, cz: -7.50016, nx: -0.46175, ny: 0.88701, nz: 0.0 },
      ]),
    );
  }
  if (outpostDart) {
    for (const team of [0, 1] as const) {
      addStickerToGroup(
        team === 0 ? PROP_GROUP_OUTPOST_RED_FOOT : PROP_GROUP_OUTPOST_BLUE_FOOT,
        buildStickerQuadMesh(outpostDart, 0.124, 0.1144, 0.0014, [
          { cx: 0.0739, cy: 1.41581, cz: -0.00009, nx: 0.46175, ny: 0.88701, nz: 0.0 },
        ]),
      );
    }
  }
}
