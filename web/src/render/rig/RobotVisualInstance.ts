import * as THREE from 'three';
import type { CameraMode, RenderRobotState } from '@/contracts';
import { bindMaterialEnvMap } from '../ArenaEnvironmentAndLighting';
import { mountRobotArmor, type RobotArmorDisplay } from '../ArmorDisplay';
import { mujocoGimbalToThreeQuat, mujocoPosToThree, mujocoQuatToThree } from '../CoordinateTransform';
import { RobotLights, tagRobotDynamicCacheKey } from './RobotLights';
import { RobotOverlays, type RobotShadows } from './RobotOverlays';
import { robotMaterialGroup, type LoadedRobotProfile } from './RobotProfile';

export interface RobotVisualResources {
  shadows: RobotShadows;
  envMap: THREE.Texture | null;
  isWebGpu: boolean;
  maxAnisotropy: number;
}

interface RobotView {
  timeSec: number;
  cameraMode: CameraMode;
  viewedRobotId?: number;
  previewAimbotCamera: boolean;
  showBars: boolean;
}

interface BoundLinkRuntime {
  pivotNode: THREE.Object3D;
  restPos: THREE.Vector3;
  restQuat: THREE.Quaternion;
  joint: string;
  axis: THREE.Vector3;
  scale: number;
  slide: boolean;
  rest: number;
  isFpvMount: boolean;
}

const _tmpQuat = new THREE.Quaternion();

function buildWireframePlaceholder(
  team: 'red' | 'blue',
  bodyHeightM: number,
): {
  group: THREE.Group;
  turret: THREE.Group;
  wireMat: THREE.MeshBasicMaterial;
} {
  const group = new THREE.Group();

  const wireMat = new THREE.MeshBasicMaterial({
    color: team === 'red' ? 0xff4540 : 0x3088ff,
    wireframe: true,
    transparent: true,
    opacity: 0.75,
  });
  const coreMat = new THREE.MeshStandardMaterial({
    color: 0x161b24,
    roughness: 0.55,
    metalness: 0.3,
    transparent: true,
    opacity: 0.55,
  });
  const chassisH = Math.max(0.16, bodyHeightM * 0.38);
  const chassisGeo = new THREE.BoxGeometry(0.48, chassisH, 0.44);
  const chassisCore = new THREE.Mesh(chassisGeo, coreMat);
  chassisCore.position.y = chassisH * 0.5;
  group.add(chassisCore);

  const chassisWire = new THREE.Mesh(chassisGeo, wireMat);
  chassisWire.position.y = chassisH * 0.5;
  group.add(chassisWire);

  const turret = new THREE.Group();
  turret.position.y = chassisH + 0.08;
  const turretGeo = new THREE.BoxGeometry(0.24, 0.16, 0.22);
  turret.add(new THREE.Mesh(turretGeo, wireMat));

  const barrelGeo = new THREE.CylinderGeometry(0.016, 0.02, 0.34, 8);
  barrelGeo.rotateZ(-Math.PI * 0.5);
  const barrel = new THREE.Mesh(barrelGeo, wireMat);
  barrel.position.set(0.24, 0.01, 0);
  turret.add(barrel);

  group.add(turret);

  return { group, turret, wireMat };
}

// The instance survives a package becoming ready. Only the articulated body
// (or wireframe placeholder) is replaced, so the camera tags and bars persist.
export class RobotVisualInstance {
  private readonly root = new THREE.Group();
  private readonly visualContainer = new THREE.Group();
  private readonly overlays: RobotOverlays;
  private readonly lights = new RobotLights();
  private readonly links: BoundLinkRuntime[] = [];
  private readonly envBoundMats: THREE.MeshStandardMaterial[] = [];
  private placeholder?: ReturnType<typeof buildWireframePlaceholder>;
  private armor?: RobotArmorDisplay;
  private profileId: string;
  private profile?: LoadedRobotProfile;

  constructor(
    parent: THREE.Group, private readonly resources: Readonly<RobotVisualResources>,
    robot: RenderRobotState, profile: LoadedRobotProfile | undefined,
  ) {
    this.profileId = robot.profileId;
    this.root.name = `Robot_${robot.robotId}`;
    this.root.userData.robotId = robot.robotId;
    this.root.userData.isLocalPlayer = Boolean(robot.isLocalPlayer);
    this.visualContainer.userData.industrialCameraSkipSubtree = true;
    this.root.add(this.visualContainer);
    this.overlays = new RobotOverlays(this.root, robot.robotId, resources.shadows, resources.isWebGpu);
    this.installBody(robot, profile);
    parent.add(this.root);
  }

  usesProfile(id: string): boolean {
    return this.profileId === id;
  }

  rebindEnvironment(): void {
    for (const material of this.envBoundMats) {
      bindMaterialEnvMap(material, this.resources.envMap, this.resources.isWebGpu);
    }
  }

  hideOverheadBar(): void {
    this.overlays.hideBar();
  }

  sync(robot: RenderRobotState, profile: LoadedRobotProfile | undefined, view: RobotView): void {
    if (this.profileId !== robot.profileId || this.profile !== profile) {
      this.releaseBody();
      this.profileId = robot.profileId;
      this.installBody(robot, profile);
    }

    this.root.userData.robotId = robot.robotId;
    this.root.userData.isLocalPlayer = Boolean(robot.isLocalPlayer);
    mujocoPosToThree(robot.position, this.root.position);
    mujocoQuatToThree(robot.orientation, this.root.quaternion);

    const attached = view.viewedRobotId === undefined ? robot.isLocalPlayer : robot.robotId === view.viewedRobotId;
    const hideEntireSelf = attached && view.previewAimbotCamera;
    const hideFpvMount = attached && view.cameraMode === 1;
    this.visualContainer.visible = !hideEntireSelf;

    if (this.placeholder) {
      mujocoGimbalToThreeQuat(robot.gimbalYawRad, robot.gimbalPitchRad, this.placeholder.turret.quaternion);
      this.placeholder.wireMat.color.set(robot.team === 'red' ? 0xff4540 : 0x3088ff);
    } else if (profile) {
      this.updateLinks(profile, robot, hideFpvMount);
      this.lights.update(robot, view.timeSec, view.previewAimbotCamera, this.armor, profile.healthBarUvReversed);
    }

    // Spectators always see overhead bars; seated robots follow room rules while never blocking FPV.
    const showBar = view.showBars && !hideFpvMount;
    this.overlays.update(robot, hideEntireSelf, showBar);
  }

  private updateLinks(profile: LoadedRobotProfile, robot: RenderRobotState, hideFpvMount: boolean): void {
    for (const link of this.links) {
      let q = robot.joints[link.joint];
      if (q === undefined) {
        if (profile.gimbalYawJointName && link.joint === profile.gimbalYawJointName) {
          q = robot.gimbalYawRad;
        } else if (profile.gimbalPitchJointName && link.joint === profile.gimbalPitchJointName) {
          q = robot.gimbalPitchRad;
        } else {
          q = link.rest;
        }
      }
      const scaled = q * link.scale;
      if (link.slide) {
        link.pivotNode.position.copy(link.restPos).addScaledVector(link.axis, scaled);
      } else {
        _tmpQuat.setFromAxisAngle(link.axis, scaled);
        link.pivotNode.quaternion.copy(link.restQuat).multiply(_tmpQuat);
      }
      if (link.isFpvMount) {
        link.pivotNode.visible = !hideFpvMount;
      }
    }
  }

  private installBody(robot: RenderRobotState, profile: LoadedRobotProfile | undefined): void {
    this.profile = profile;
    this.overlays.setProfile(profile);
    if (!profile) {
      this.placeholder = buildWireframePlaceholder(robot.team, 0.56);
      this.visualContainer.add(this.placeholder.group);
      return;
    }

    const cloned = profile.templateRoot.clone(true);
    this.cloneMaterials(cloned, profile, robot.robotId);
    const namedNodes = new Map<string, THREE.Object3D>();
    cloned.traverse(node => {
      if (node.name) namedNodes.set(node.name, node);
    });
    this.bindLinks(profile, namedNodes);
    this.lights.mountHeatStrip(profile.manifest.mounts, namedNodes, robot.robotId, this.resources.isWebGpu);

    const mounts = profile.manifest.mounts?.armor;
    if (profile.armorModule && mounts?.length) {
      const armor = mountRobotArmor(profile.armorModule, mounts, namedNodes);
      if (this.resources.isWebGpu) tagRobotDynamicCacheKey(armor.screen, 'armor-screen:' + robot.robotId);
      this.bindEnvironment(armor.screen);
      this.bindEnvironment(armor.body);
      this.armor = armor;
    }
    this.visualContainer.add(cloned);
  }

  private bindEnvironment(mat: THREE.MeshStandardMaterial): void {
    bindMaterialEnvMap(mat, this.resources.envMap, this.resources.isWebGpu);
    this.envBoundMats.push(mat);
  }

  private cloneMaterials(cloned: THREE.Object3D, profile: LoadedRobotProfile, robotId: number): void {
    const cache = new Map<THREE.Material, THREE.Material>();
    const remap = (src: THREE.Material): THREE.Material => {
      const already = cache.get(src);
      if (already) return already;
      const copy = src.clone();
      cache.set(src, copy);
      if (copy instanceof THREE.MeshStandardMaterial) {
        const group = robotMaterialGroup(profile.materialsCfg, copy.name);
        if (group === 'aux_led' || group === 'health_bar') {
          this.lights.bindMaterial(copy, group, robotId, this.resources.isWebGpu);
        } else {
          tuneRobotMaterial(copy, group);
        }
        if (copy.map) copy.map.anisotropy = this.resources.maxAnisotropy;
        this.bindEnvironment(copy);
      }
      return copy;
    };

    cloned.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      obj.castShadow = true;
      obj.receiveShadow = true;
      if (Array.isArray(obj.material)) {
        obj.material = obj.material.map(remap);
      } else if (obj.material) {
        obj.material = remap(obj.material);
      }
    });
  }

  private bindLinks(profile: LoadedRobotProfile, namedNodes: Map<string, THREE.Object3D>): void {
    const linksCfg = profile.materialsCfg.links ?? {};
    for (const [linkName, cfg] of Object.entries(linksCfg)) {
      const node = namedNodes.get(linkName);
      if (!node) continue;

      const axis = new THREE.Vector3(cfg.axis[0], cfg.axis[1], cfg.axis[2]);
      if (axis.lengthSq() < 1e-12) continue;
      axis.normalize();

      let pivotNode: THREE.Object3D = node;
      const xmlPivot = profile.xmlPivotsThree.get(linkName);
      const hasNonUnitScale =
        Math.abs(node.scale.x - 1) > 1e-3 ||
        Math.abs(node.scale.y - 1) > 1e-3 ||
        Math.abs(node.scale.z - 1) > 1e-3;
      const pivotDiffers = xmlPivot ? node.position.distanceToSquared(xmlPivot) > 1e-7 : false;

      if (xmlPivot && (hasNonUnitScale || pivotDiffers) && node.parent) {
        const parent = node.parent;
        const pivotGroup = new THREE.Group();
        pivotGroup.name = `${linkName}__pivot`;
        pivotGroup.position.copy(xmlPivot);
        parent.add(pivotGroup);
        parent.remove(node);
        node.position.sub(xmlPivot);
        pivotGroup.add(node);
        pivotNode = pivotGroup;
        namedNodes.set(linkName, pivotGroup);
      }

      this.links.push({
        pivotNode,
        restPos: pivotNode.position.clone(),
        restQuat: pivotNode.quaternion.clone(),
        joint: cfg.joint,
        axis,
        scale: Number.isFinite(cfg.scale) ? cfg.scale : 1,
        slide: Boolean(cfg.slide),
        rest: Number.isFinite(cfg.rest) ? cfg.rest : 0,
        isFpvMount: Boolean(profile.fpvMountLinkName && linkName === profile.fpvMountLinkName),
      });
    }
  }

  // Package geometry stays with the loader. The mounted screens share one
  // instance-specific UV clone, and placeholder geometry is always local.
  private releaseBody(): void {
    const owned = new Set<THREE.Material | THREE.BufferGeometry>();
    if (this.armor) owned.add(this.armor.geometry);
    this.visualContainer.traverse(obj => {
      if (!(obj instanceof THREE.Mesh)) return;
      if (this.placeholder) owned.add(obj.geometry);
      const materials = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const material of materials) owned.add(material);
    });
    for (const resource of owned) resource.dispose();
    this.visualContainer.clear();
    this.armor = undefined;
    this.placeholder = undefined;
    this.links.length = 0;
    this.envBoundMats.length = 0;
    this.lights.resetBindings();
  }

  dispose(): void {
    this.root.removeFromParent();
    this.releaseBody();
    this.overlays.dispose();
    this.lights.dispose();
  }
}

/** Keep the model's PBR surfaces. Only functional parts need runtime overrides. */
function tuneRobotMaterial(mat: THREE.MeshStandardMaterial, group: string): void {
  switch (group) {
    case 'rubber':
    case 'friction_rubber': {
      if (group === 'friction_rubber') mat.color.setRGB(0.80, 0.80, 0.80);
      else mat.color.setRGB(0.015, 0.017, 0.021);
      mat.map = mat.roughnessMap = mat.metalnessMap = mat.emissiveMap = null;
      mat.emissive.setRGB(0, 0, 0);
      mat.metalness = 0.0;
      mat.roughness = 0.90;
      mat.envMapIntensity = 0.08;
      break;
    }
    default: {
      mat.roughness = Math.max(0.28, mat.roughness);
      mat.envMapIntensity = Math.min(0.32, Math.max(0.18, mat.envMapIntensity));
      break;
    }
  }
  mat.needsUpdate = true;
}
