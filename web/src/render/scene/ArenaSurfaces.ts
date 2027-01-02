import * as THREE from 'three';
import { COURT_SURFACE_PROFILES, type EnvMapBindableMaterial } from '../ArenaEnvironmentAndLighting';
import {
  bakeInteractivePropMeshUvs, calibrateStructuralPropMaterial, createOpticalCrystalSleeveMaterial,
  prepareInteractivePropLightTarget, type ArenaPropLightTarget,
} from '../ArenaPropMaterials';
import { bakeLocalMatrices } from '../RigidTransforms';
import type { SceneDisposals, SceneResource } from './SceneResources';
import { assignVenueLayers } from './VenueLayers';

const HIDDEN_VENUE_MATERIALS = new Set(['Venue lamp housings', 'Broadcast ceiling panels']);
const VENUE_DETAIL_MATERIALS = new Set(['Venue glass', 'Venue steel', 'Venue booth', 'Venue banner']);

function buildStructuralPropMaterialKey(src: THREE.Material): string {
  if (!(src instanceof THREE.MeshStandardMaterial)) {
    return `${src.uuid}:0`;
  }
  const hasActiveNormal = Boolean(src.normalMap && src.normalScale.x > 0.01);
  return [
    'struct',
    src.type,
    src.name,
    src.color.r.toFixed(4),
    src.color.g.toFixed(4),
    src.color.b.toFixed(4),
    src.roughness.toFixed(4),
    src.metalness.toFixed(4),
    src.emissive.r.toFixed(4),
    src.emissive.g.toFixed(4),
    src.emissive.b.toFixed(4),
    src.emissiveIntensity.toFixed(4),
    src.opacity.toFixed(4),
    src.transparent ? 1 : 0,
    src.alphaTest.toFixed(4),
    src.depthWrite ? 1 : 0,
    src.side,
    src.blending,
    src.polygonOffset ? 1 : 0,
    src.vertexColors ? 1 : 0,
    src.flatShading ? 1 : 0,
    src.map?.uuid ?? '',
    hasActiveNormal ? (src.normalMap?.uuid ?? '') : '',
    hasActiveNormal ? `${src.normalScale.x.toFixed(3)},${src.normalScale.y.toFixed(3)}` : '',
    src.roughnessMap?.uuid ?? '',
    src.metalnessMap?.uuid ?? '',
    src.emissiveMap?.uuid ?? '',
    src.aoMap?.uuid ?? '',
    src.alphaMap?.uuid ?? '',
  ].join('|');
}

function applyMaxAnisotropy(mat: THREE.MeshStandardMaterial, maxAnisotropy: number): void {
  const textures = [
    mat.map,
    mat.normalMap,
    mat.roughnessMap,
    mat.metalnessMap,
    mat.emissiveMap,
    mat.aoMap,
  ];
  for (const t of textures) {
    if (!t) continue;
    let changed = false;
    if (t.anisotropy < maxAnisotropy) {
      t.anisotropy = maxAnisotropy;
      changed = true;
    }
    if (t.minFilter !== THREE.LinearMipmapLinearFilter) {
      t.minFilter = THREE.LinearMipmapLinearFilter;
      changed = true;
    }
    if (t.magFilter !== THREE.LinearFilter) {
      t.magFilter = THREE.LinearFilter;
      changed = true;
    }
    if (!t.generateMipmaps) {
      t.generateMipmaps = true;
      changed = true;
    }
    if (changed) {
      t.needsUpdate = true;
    }
  }
}

function calibrateVenue(m: THREE.MeshStandardMaterial): void {
  if (m.name === 'Venue balcony edge' || m.name === 'Stadium aisle trim') {
    const balcony = m.name === 'Venue balcony edge';
    m.emissiveIntensity = balcony ? 0.72 : 0.16;
    m.color.multiplyScalar(balcony ? 0.10 : 0.04);
    m.roughness = 0.92;
    m.metalness = 0.0;
    m.envMapIntensity = 0.005;
  } else if (m.name === 'Grandstand tiers' || m.name === 'Stadium seats') {
    // Pitch-dark broadcast stands reproducing native render's outside-court spill rolloff (p95 <= 5 sRGB);
    // high metalness with near-zero albedo suppresses dielectric F0=0.04 directional specular stripes.
    m.color.multiplyScalar(0.0085);
    m.roughness = 1.0;
    m.metalness = 0.94;
    m.envMapIntensity = 0.002;
  } else if (VENUE_DETAIL_MATERIALS.has(m.name)) {
    m.color.multiplyScalar(0.14);
    m.envMapIntensity = 0.04;
    if (m.transparent) m.depthWrite = false;
  } else {
    // Retain authored linear emissive factors and maps, including low-output screen graphics.
    m.color.multiplyScalar(0.025);
    m.roughness = 1.0;
    m.metalness = 0.90;
    m.envMapIntensity = 0.004;
  }
}

function calibratePerimeter(m: THREE.MeshStandardMaterial): void {
  if (m.name === 'Perimeter rails') {
    m.roughness = 0.58;
    m.metalness = 0.24;
    m.envMapIntensity = 0.36;
  } else if (m.name === 'Perimeter filtered net') {
    m.transparent = true;
    m.depthWrite = false;
    m.opacity = 0.74;
    m.roughness = 0.90;
    m.envMapIntensity = 0.10;
  } else {
    m.roughness = Math.max(0.28, m.roughness);
    m.envMapIntensity = 0.22;
    if (m.emissive && (m.emissive.r > 0.05 || m.emissive.g > 0.05 || m.emissive.b > 0.05)) {
      m.emissiveIntensity = Math.max(2.6, m.emissiveIntensity || 1.0);
    }
  }
}

function calibrateField(m: THREE.MeshStandardMaterial, planarReflections: boolean): void {
  const maxChan = Math.max(m.color.r, m.color.g, m.color.b);
  if (m.name === 'Matte PVC court') {
    // Authentic matte charcoal-slate pebbled PVC court (sRGB ~68..78 matching native 04, uniform L/R)
    m.color.setRGB(
      Math.min(1, m.color.r * 1.55),
      Math.min(1, m.color.g * 1.65),
      Math.min(1, m.color.b * 1.85),
    );
    const profile = planarReflections ? COURT_SURFACE_PROFILES.planar : COURT_SURFACE_PROFILES.off;
    m.roughness = profile.roughness;
    m.metalness = 0.0;
    m.envMapIntensity = profile.envMapIntensity;
    if (m.normalMap) m.normalScale.set(0.22, 0.22);
  } else if (m.name === 'Printed platform deck' || m.name === 'Road deck') {
    // Crisp matte architectural concrete platform decks with de-noised surface micro-relief
    m.color.setRGB(m.color.r * 0.96, m.color.g * 0.97, m.color.b * 0.98);
    m.roughness = 0.94;
    m.metalness = 0.0;
    m.envMapIntensity = 0.14;
    if (m.normalMap) m.normalScale.set(0.28, 0.28);
  } else if (m.name === 'Industrial field concrete') {
    // Matte architectural concrete walls, ramps & plinths calibrated for near-vertical overhead lighting
    m.color.setRGB(
      Math.min(1, m.color.r * 1.44),
      Math.min(1, m.color.g * 1.46),
      Math.min(1, m.color.b * 1.50),
    );
    m.roughness = 0.94;
    m.metalness = 0.0;
    m.envMapIntensity = 0.24;
    if (m.normalMap) m.normalScale.set(0.38, 0.38);
  } else if (m.name === 'CAD (0.521, 0.521, 0.521)') {
    // Central Energy Rune / Tech Core architectural plinth: match native mid-dark steel-grey plinth
    m.color.multiplyScalar(0.52);
    m.roughness = 0.92;
    m.metalness = 0.0;
    m.envMapIntensity = 0.14;
    if (m.normalMap) m.normalScale.set(0.14, 0.14);
  } else if (m.name === 'Energy cell porcelain') {
    // Resource station curved white energy modules: clean matte-satin architectural porcelain sheen
    m.roughness = 0.36;
    m.metalness = 0.02;
    m.envMapIntensity = 0.36;
  } else if (m.name === 'Black powder coated grille' || m.name === 'Fan cast housing') {
    // Perforated blower grilles & cast housings: suppress sub-pixel grazing fireflies while keeping dark charcoal tone
    m.color.setRGB(
      Math.max(m.color.r * 1.15, 0.015),
      Math.max(m.color.g * 1.15, 0.018),
      Math.max(m.color.b * 1.15, 0.022),
    );
    m.roughness = 0.94;
    m.metalness = 0.18;
    if (m.normalMap) m.normalScale.set(0.10, 0.10);
    m.envMapIntensity = 0.18;
  } else if (m.normalMap && m.normalScale.x > 0.08 && maxChan < 0.05) {
    // Dark anodized energy cell separators (`metal-mr` yields eff r≈0.43)
    m.color.setRGB(
      Math.max(m.color.r * 1.15, 0.014),
      Math.max(m.color.g * 1.15, 0.017),
      Math.max(m.color.b * 1.15, 0.022),
    );
    m.roughness = 0.84;
    m.metalness = 0.20;
    m.normalScale.set(0.14, 0.14);
    m.envMapIntensity = 0.36;
  } else {
    m.roughness = Math.max(0.28, m.roughness);
    if (m.normalMap) m.normalScale.set(0.14, 0.14);
    m.envMapIntensity = 0.22;
    if (m.emissive && (m.emissive.r > 0.05 || m.emissive.g > 0.05 || m.emissive.b > 0.05)) {
      m.emissiveIntensity = Math.max(2.6, m.emissiveIntensity || 1.0);
    }
  }
}

// A venue and an assembled arena have separate lifetimes. Each instance owns
// its material clones and generated geometry, never the loader's templates.
export class ArenaSurfaces {
  private readonly owned: SceneResource[] = [];
  private readonly courts: EnvMapBindableMaterial[] = [];
  private readonly standard: EnvMapBindableMaterial[] = [];
  private readonly venueEmitters = new Map<THREE.MeshStandardMaterial, { color: THREE.Color; gain: number }>();
  private industrial = false;
  private readonly lightTargets: ArenaPropLightTarget[] = [];

  constructor(
    private readonly maxAnisotropy: number,
    private readonly disposals: SceneDisposals,
    private readonly isWebGpu = false,
  ) {}

  get courtMaterials(): readonly EnvMapBindableMaterial[] {
    return this.courts;
  }

  get materials(): readonly EnvMapBindableMaterial[] {
    return this.standard;
  }

  // Calibrated background gain for the industrial ISP. Both passes use the
  // same display textures. Restore the authored strength exactly on return.
  setIndustrialView(industrial: boolean): void {
    if (this.industrial === industrial) return;
    this.industrial = industrial;
    // Three r175 observes emissive colour, but skips intensity-only changes.
    for (const [material, { color, gain }] of this.venueEmitters) {
      material.emissive.copy(color).multiplyScalar(industrial ? gain : 1);
    }
  }

  get lights(): readonly ArenaPropLightTarget[] {
    return this.lightTargets;
  }

  own(...resources: SceneResource[]): void {
    this.owned.push(...resources);
  }

  ownDecal(material: THREE.Material): void {
    this.owned.push(material);
    if ('envMap' in material) this.standard.push(material as EnvMapBindableMaterial);
  }

  clone(template: THREE.Object3D, kind: 'field' | 'venue' | 'perimeter', planarReflections = false): THREE.Object3D {
    const root = template.clone(true);
    bakeLocalMatrices(root);
    const isVenue = kind === 'venue';
    if (isVenue) assignVenueLayers(root);
    const clonedMatCache = new Map<THREE.Material, THREE.Material>();

    root.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      let isTransparent = false;
      let hideMesh = false;

      const processMat = (src: THREE.Material): THREE.Material => {
        const cached = clonedMatCache.get(src);
        if (cached) {
          if (cached.transparent) isTransparent = true;
          if (isVenue && HIDDEN_VENUE_MATERIALS.has(cached.name)) hideMesh = true;
          return cached;
        }
        const m = src.clone();
        clonedMatCache.set(src, m);
        this.owned.push(m);
        if (m instanceof THREE.MeshStandardMaterial) {
          applyMaxAnisotropy(m, this.maxAnisotropy);
          if (isVenue) {
            if (HIDDEN_VENUE_MATERIALS.has(m.name)) hideMesh = true;
            calibrateVenue(m);
            const color = m.emissive.clone();
            // Preserve screen contrast. Reserve the highest background level
            // for neutral overhead lighting, away from saturated team LEDs.
            const peak = Math.max(color.r, color.g, color.b) * m.emissiveIntensity;
            if (peak > 0) {
              const white = Math.min(color.r, color.g, color.b) * m.emissiveIntensity;
              const gain = Math.min(0.4, (white > peak * 0.9 ? 0.88 : 0.60) / peak);
              this.venueEmitters.set(m, { color, gain });
            }
          } else if (kind === 'field') {
            calibrateField(m, planarReflections);
          } else {
            calibratePerimeter(m);
          }
          if (m.transparent) isTransparent = true;
          if (kind === 'field' && m.name === 'Matte PVC court') this.courts.push(m);
          else this.standard.push(m);
        }
        return m;
      };

      if (Array.isArray(obj.material)) {
        obj.material = obj.material.map(processMat);
      } else if (obj.material) {
        obj.material = processMat(obj.material);
      }

      if (hideMesh) {
        obj.visible = false;
      }
      obj.receiveShadow = kind === 'field' && !isTransparent;
      obj.castShadow = obj.receiveShadow && !obj.name.toLowerCase().includes('floor');
    });
    return root;
  }

  preparePropNodeMaterials(
    node: THREE.Object3D,
    overrideTeam: 0 | 1 | null,
    structuralMatCache: Map<string, THREE.Material>,
    armorAtlas: THREE.Texture,
  ): void {
    // Each team and moving joint drives its own emissive state.
    const interactiveMatCache = new Map<string, THREE.Material>();
    node.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;

      let meshIsTranslucent = false;

      const process = (src: THREE.Material): THREE.Material => {
        const extras = (src.userData ?? {}) as {
          lightRole?: number;
          team?: number;
          slot?: number;
          joint?: number;
        };
        const lightRole = Number(extras.lightRole ?? 0);
        const cacheKey = src.uuid;

        if (lightRole === 0) {
          const existingByUuid = structuralMatCache.get(cacheKey);
          if (existingByUuid) {
            if (existingByUuid.transparent) meshIsTranslucent = true;
            return existingByUuid;
          }
          const structSig = buildStructuralPropMaterialKey(src);
          const existingBySig = structuralMatCache.get(structSig);
          if (existingBySig) {
            structuralMatCache.set(cacheKey, existingBySig);
            if (existingBySig.transparent) meshIsTranslucent = true;
            return existingBySig;
          }

          const cloned = src.clone();
          structuralMatCache.set(cacheKey, cloned);
          structuralMatCache.set(structSig, cloned);
          this.owned.push(cloned);

          if (cloned instanceof THREE.MeshStandardMaterial) {
            applyMaxAnisotropy(cloned, this.maxAnisotropy);
            calibrateStructuralPropMaterial(cloned);
            this.standard.push(cloned);
          }
          if (cloned.transparent) {
            meshIsTranslucent = true;
          }
          return cloned;
        }

        const existing = interactiveMatCache.get(cacheKey);
        if (existing) {
          bakeInteractivePropMeshUvs(obj, lightRole, Number(extras.slot ?? 0), this.owned);
          if (existing.transparent) meshIsTranslucent = true;
          return existing;
        }
        const team: 0 | 1 =
          overrideTeam !== null ? overrideTeam : Number(extras.team ?? 0) === 1 ? 1 : 0;

        // Upgrade Base crystal sleeve (lightRole === 10) to optical MeshPhysicalMaterial (clearcoat + IOR 1.49)
        const cloned =
          lightRole === 10 && src instanceof THREE.MeshStandardMaterial
            ? createOpticalCrystalSleeveMaterial(src, team)
            : src.clone();
        interactiveMatCache.set(cacheKey, cloned);
        this.owned.push(cloned);

        if (cloned instanceof THREE.MeshStandardMaterial) {
          applyMaxAnisotropy(cloned, this.maxAnisotropy);

          const target = prepareInteractivePropLightTarget(
            obj,
            cloned,
            lightRole,
            team,
            Number(extras.slot ?? 0),
            Number(extras.joint ?? 0),
            this.owned,
            armorAtlas,
            this.isWebGpu,
          );
          if (lightRole === 10 || cloned.transparent) {
            meshIsTranslucent = true;
          }
          // Bind explicit envMap on ALL prop light targets (including unlit Energy Rune / Tech Core diffusers & Crystal Sleeve)
          this.standard.push(cloned);
          this.lightTargets.push(target);
        }
        return cloned;
      };

      if (Array.isArray(obj.material)) {
        obj.material = obj.material.map(process);
      } else if (obj.material) {
        obj.material = process(obj.material);
      }

      obj.castShadow = !meshIsTranslucent;
      obj.receiveShadow = !meshIsTranslucent;
      if (meshIsTranslucent) {
        obj.renderOrder = 6;
      }
    });
  }

  dispose(): void {
    this.courts.length = 0;
    this.standard.length = 0;
    this.lightTargets.length = 0;
    this.venueEmitters.clear();
    this.industrial = false;
    this.disposals.retire(this.owned.splice(0));
  }
}
