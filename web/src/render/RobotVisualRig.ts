import * as THREE from 'three';
import type { CameraMode, RenderRobotState, RobotModelProgress } from '@/contracts';
import type { AssetModelLoader } from './AssetModelLoader';
import { RobotProfileLoads } from './RobotProfileLoads';
import { readRobotProfile } from './rig/RobotProfile';
import { RobotShadows } from './rig/RobotOverlays';
import { RobotVisualInstance, type RobotVisualResources } from './rig/RobotVisualInstance';

export type { LoadedRobotProfile } from './rig/RobotProfile';
export { COL_REAR_GREEN, ROBOT_LED_EMISSIVE, evaluateHealthStripMask } from './rig/RobotLights';
export {
  OVERHEAD_BAR_GREEN_BORDER, OVERHEAD_BAR_GREEN_BRIGHT_HEX, OVERHEAD_BAR_GREEN_HEX,
  OVERHEAD_BAR_HEIGHT_M, OVERHEAD_BAR_ROOF_CLEARANCE_M, OVERHEAD_BAR_WIDTH_M,
} from './rig/RobotOverlays';

// Track loaded package revisions separately from the live robot IDs.
// One profile can serve several instances with their own lights and poses.
export class RobotVisualRigManager {
  private readonly container = new THREE.Group();
  private readonly resources: RobotVisualResources;
  private readonly profiles: RobotProfileLoads;
  private readonly instances = new Map<number, RobotVisualInstance>();
  private readonly seenRobotIds = new Set<number>();
  private overheadBarsSuppressed = false;

  constructor(
    loader: AssetModelLoader,
    parentScene: THREE.Scene,
    isWebGpu = false,
    maxAnisotropy = 16,
    createProfileLoader: (id: string) => AssetModelLoader = () => loader,
  ) {
    this.resources = {
      shadows: new RobotShadows(),
      envMap: null,
      isWebGpu: Boolean(isWebGpu),
      maxAnisotropy: Math.min(16, Math.max(1, maxAnisotropy)),
    };
    this.profiles = new RobotProfileLoads(loader, createProfileLoader, (id, source, signal, decoded) =>
      readRobotProfile(loader, this.resources.maxAnisotropy, id, source, signal, decoded));
    this.container.name = 'RobotsRoot';
    parentScene.add(this.container);
  }

  setEnvironment(envMap: THREE.Texture | null): void {
    this.resources.envMap = envMap;
    for (const instance of this.instances.values()) instance.rebindEnvironment();
  }

  setOverheadBarsSuppressed(suppressed: boolean): void {
    this.overheadBarsSuppressed = suppressed;
    if (suppressed) {
      for (const instance of this.instances.values()) instance.hideOverheadBar();
    }
  }

  ensureRobotModel(profileId: string, progress?: RobotModelProgress): Promise<void> {
    return this.profiles.ensure(profileId, progress);
  }

  invalidateRobotModel(profileId: string): void {
    for (const [id, instance] of this.instances) {
      if (!instance.usesProfile(profileId)) continue;
      instance.dispose();
      this.instances.delete(id);
    }
    this.profiles.invalidate(profileId);
  }

  syncRobots(
    robots: readonly RenderRobotState[],
    timestampMs: number,
    showOverheadHealthBars: boolean,
    cameraMode: CameraMode,
    previewAimbotCamera: boolean,
    viewedRobotId?: number,
  ): void {
    this.seenRobotIds.clear();
    const view = {
      timeSec: timestampMs * 0.001,
      showBars: showOverheadHealthBars && !this.overheadBarsSuppressed && !previewAimbotCamera,
      cameraMode,
      previewAimbotCamera,
      viewedRobotId,
    };
    for (const robot of robots) {
      this.seenRobotIds.add(robot.robotId);
      const profile = this.profiles.visible(robot.profileId, !!robot.isPlaceholder);
      let instance = this.instances.get(robot.robotId);
      if (!instance) {
        instance = new RobotVisualInstance(this.container, this.resources, robot, profile);
        this.instances.set(robot.robotId, instance);
      }
      instance.sync(robot, profile, view);
    }

    for (const [id, instance] of this.instances) {
      if (this.seenRobotIds.has(id)) continue;
      instance.dispose();
      this.instances.delete(id);
    }
  }

  dispose(): void {
    for (const instance of this.instances.values()) instance.dispose();
    this.instances.clear();
    this.seenRobotIds.clear();
    this.profiles.dispose();
    this.resources.shadows.dispose();
  }
}
