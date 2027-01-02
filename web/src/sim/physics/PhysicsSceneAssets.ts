import type { ArenaId } from '@/contracts';
import { isRobotBodyPath } from '@/contracts/RobotAssetPaths';
import { assetManager } from '@/assets';
import { bytesToHex, sha256Sync } from '@/identity/cryptoPrimitives';
import type { RobotManifest } from '../types';
import { getSharedControllerModules } from './controllerRuntime';
import type { WorkerLoadSceneRequest } from './mujocoWorkerTypes';

export type PhysicsAssetUrlResolver = (relPath: string) => Promise<string>;
export interface CustomPhysicsAssets {
  robotXml: string;
  collisionMeshes: Array<{ relativePath: string; bytes: Uint8Array }>;
  /** Optional custom `local/controller.js` source from an imported robot ZIP. */
  controllerSource?: string;
}

// A same-ID import can replace collision geometry, controller script, or bindings without changing MJCF text.
// Keep a content snapshot rather than retaining a second copy of all the collision buffers.
export function physicsRobotKey(manifest: RobotManifest, custom?: CustomPhysicsAssets): string {
  const meshes = custom?.collisionMeshes.map((mesh) => [mesh.relativePath, bytesToHex(sha256Sync(mesh.bytes))]);
  const controllerHash =
    custom?.controllerSource !== undefined
      ? bytesToHex(sha256Sync(new TextEncoder().encode(custom.controllerSource)))
      : undefined;
  return JSON.stringify([manifest, custom?.robotXml, meshes, controllerHash]);
}

type SceneFiles = Pick<
  WorkerLoadSceneRequest,
  'arenaXml' | 'propsXml' | 'robotXml' | 'collisionMeshes' | 'controllerSource' | 'sharedControllers'
>;

type AssetResult =
  | { ok: true; files: SceneFiles; transferables: Transferable[] }
  | { ok: false; reason: string };

/** Resolve an arena and its robot from the same asset source, with explicit cancellation between phases. */
export class PhysicsSceneAssets {
  private readonly assetBaseUrl: string;

  constructor(
    assetBaseUrl: string | undefined,
    private assetUrlResolver?: PhysicsAssetUrlResolver,
    private readonly fetchImpl?: typeof fetch,
  ) {
    this.assetBaseUrl = (assetBaseUrl ?? './assets').replace(/\/+$/, '');
  }

  get activeFetch(): typeof fetch | null {
    return this.fetchImpl ?? (typeof fetch === 'function' ? fetch : null);
  }

  setAssetUrlResolver(resolver?: PhysicsAssetUrlResolver): void {
    this.assetUrlResolver = resolver;
  }

  private async fetchPhysicsAsset(
    relPath: string,
    fetchImpl: typeof fetch,
  ): Promise<Response> {
    const cleanRel = relPath.replace(/^\.?\/*assets\//i, '').replace(/^\/+/, '');
    const fallbackUrl = `${this.assetBaseUrl}/${cleanRel}`;

    if (this.assetUrlResolver) {
      let resolvedUrl: string | null = null;
      try {
        resolvedUrl = await this.assetUrlResolver(cleanRel);
      } catch {
        resolvedUrl = null;
      }
      if (resolvedUrl) {
        try {
          const resp = await fetchImpl(resolvedUrl);
          if (resp.ok || resolvedUrl === fallbackUrl) {
            return resp;
          }
        } catch {
          if (resolvedUrl === fallbackUrl) {
            throw new Error(`Failed to fetch physics asset ${resolvedUrl}`);
          }
        }
      }
    } else if (!this.fetchImpl) {
      // Offline PWA launch without explicit resolver/mocked fetch: consult IndexedDB AssetManager first
      try {
        const cachedBlob = await assetManager.getBlob(cleanRel);
        if (cachedBlob) {
          return new Response(cachedBlob, { status: 200 });
        }
      } catch {
        // Gracefully fall back to direct fetchImpl below
      }
    }

    return fetchImpl(fallbackUrl);
  }

  async load(
    arenaId: ArenaId,
    manifest: RobotManifest,
    fetchImpl: typeof fetch,
    isStale: () => boolean,
    customPhysicsAssets?: CustomPhysicsAssets,
  ): Promise<AssetResult | undefined> {
    const arenaRelPath = `arenas/${arenaId}/physics/mujoco.xml`;
    const propsRelPath = arenaId === 'rmuc2027_7v7' ? `arenas/${arenaId}/physics/props.xml` : null;
    const robotRelBase = customPhysicsAssets
      ? ''
      : `robots/${encodeURIComponent(manifest.profileId)}`;
    if (!isRobotBodyPath(manifest.physicsPath)) return { ok: false, reason: '战车物理文件路径无效' };
    const robotRelPath = customPhysicsAssets ? null : `${robotRelBase}/${manifest.physicsPath}`;
    const controllerRelPath = customPhysicsAssets ? null : `${robotRelBase}/local/controller.js`;

    // Fetch the arena and robot MJCF files first so invalid body paths reject before touching local/.
    const [arenaXmlResp, propsResp, robotXmlResp] = await Promise.all([
      this.fetchPhysicsAsset(arenaRelPath, fetchImpl),
      propsRelPath ? this.fetchPhysicsAsset(propsRelPath, fetchImpl) : Promise.resolve(null),
      robotRelPath ? this.fetchPhysicsAsset(robotRelPath, fetchImpl) : Promise.resolve(null),
    ]);
    if (isStale()) return;

    if (!arenaXmlResp.ok) {
      return {
        ok: false,
        reason: `赛场物理文件加载失败 (${arenaXmlResp.status} ${this.assetBaseUrl}/${arenaRelPath})`,
      };
    }

    if (!customPhysicsAssets && (!robotXmlResp || !robotXmlResp.ok)) {
      return {
        ok: false,
        reason: `战车物理文件加载失败 (${robotXmlResp?.status ?? 0} ${this.assetBaseUrl}/${robotRelPath})`,
      };
    }

    const [arenaXml, propsXml, robotXml] = await Promise.all([
      arenaXmlResp.text(),
      propsResp && propsResp.ok ? propsResp.text() : Promise.resolve(undefined),
      customPhysicsAssets
        ? Promise.resolve(customPhysicsAssets.robotXml)
        : robotXmlResp!.text(),
    ]);
    if (isStale()) return;

    let fetchedController: string | undefined = customPhysicsAssets?.controllerSource;
    const sharedControllers = getSharedControllerModules();

    const collisionMeshes: Array<{ relativePath: string; bytes: ArrayBuffer }> = [];
    const transferables: Transferable[] = [];

    if (customPhysicsAssets) {
      for (const m of customPhysicsAssets.collisionMeshes) {
        const copy = m.bytes.slice().buffer;
        collisionMeshes.push({ relativePath: m.relativePath, bytes: copy });
        transferables.push(copy);
      }
    } else {
      const meshPaths: string[] = [];
      const seenMeshes = new Set<string>();
      const regex = /<mesh[^>]+file="([^"]+)"/g;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(robotXml)) !== null) {
        if (!seenMeshes.has(match[1])) {
          seenMeshes.add(match[1]);
          meshPaths.push(match[1]);
        }
      }

      if (!meshPaths.every(isRobotBodyPath)) return { ok: false, reason: '战车碰撞网格路径无效' };
      const physicsDir = manifest.physicsPath.slice(0, manifest.physicsPath.lastIndexOf('/') + 1);

      // Fetch collision .stl meshes concurrently alongside the optional direct-control script.
      const [meshResults, controllerResp] = await Promise.all([
        Promise.all(
          meshPaths.map(async (rel) => {
            const meshRelPath = `${robotRelBase}/${physicsDir}${rel}`;
            const meshResp = await this.fetchPhysicsAsset(meshRelPath, fetchImpl);
            if (!meshResp.ok) {
              return { ok: false as const, rel, status: meshResp.status };
            }
            const buf = await meshResp.arrayBuffer();
            return { ok: true as const, rel, buf };
          }),
        ),
        controllerRelPath
          ? this.fetchPhysicsAsset(controllerRelPath, fetchImpl).catch(() => null)
          : Promise.resolve(null),
      ]);

      for (const res of meshResults) {
        if (isStale()) return;
        if (!res.ok) {
          return { ok: false, reason: `碰撞网格加载失败 (${res.status} ${res.rel})` };
        }
        collisionMeshes.push({ relativePath: res.rel, bytes: res.buf });
        transferables.push(res.buf);
      }

      if (controllerResp && controllerResp.ok) {
        fetchedController = await controllerResp.text();
        if (isStale()) return;
      }
    }

    const controllerSource =
      fetchedController && fetchedController.trim().length > 0 ? fetchedController : undefined;
    return {
      ok: true,
      files: {
        arenaXml,
        propsXml,
        robotXml,
        collisionMeshes,
        controllerSource,
        sharedControllers,
      },
      transferables,
    };
  }
}
