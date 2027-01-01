import type { MainModule } from 'mujoco-js';
import type { Vec3Tuple } from '@/contracts';
import type { RobotManifest } from '../types';
import { MAX_REMOTE_ROBOT_PROXIES, type WorkerLoadSceneRequest } from './mujocoWorkerTypes';

export { bindRobotModelMetadata } from './mujocoModelBindings';
export { restorePropJoints, updatePropTargets } from './mujocoPropJoints';
export { syncRemoteRobotProxies } from './mujocoRobotProxies';

export function composeCombinedSceneXml(req: WorkerLoadSceneRequest, sceneDir: string): string {
  const arenaAssets = extractInnerTag(req.arenaXml, 'asset');
  const arenaWorld = extractInnerTag(req.arenaXml, 'worldbody');
  const propsAssets = req.propsXml ? extractInnerTag(req.propsXml, 'asset') : '';
  const propsWorld = req.propsXml ? extractInnerTag(req.propsXml, 'worldbody') : '';
  const robotAssets = prefixRobotMeshPaths(extractInnerTag(req.robotXml, 'asset'), sceneDir);
  const robotWorld = applyRobotCollisionBitmask(
    applySpawnToBaseBody(
      extractInnerTag(req.robotXml, 'worldbody'),
      req.spawnPosition,
      req.spawnYawRad,
    ),
  );
  const remoteProxiesWorld = buildRemoteRobotProxyBodiesXml(MAX_REMOTE_ROBOT_PROXIES);
  const rawTendon = extractInnerTag(req.robotXml, 'tendon');
  const robotTendon = rawTendon ? zeroDirectDriveLegTendonsXml(rawTendon, req.robotManifest) : '';
  const robotEquality = extractInnerTag(req.robotXml, 'equality');
  const robotActuator = extractInnerTag(req.robotXml, 'actuator');
  const robotContact = extractInnerTag(req.robotXml, 'contact');

  // Bound each MjData scratch arena explicitly. Legacy contact-count hints
  // reserve hundreds of MiB in both the solver and the projection state.
  return `<?xml version="1.0" encoding="utf-8"?>
<mujoco model="simmaster_scene">
  <compiler angle="radian" autolimits="true" />
  <option timestep="0.0025" gravity="0 0 -9.81" integrator="implicitfast" solver="Newton" iterations="36">
    <flag multiccd="disable" />
  </option>
  <size memory="16M" />
  <asset>
    ${arenaAssets}
    ${propsAssets}
    ${robotAssets}
  </asset>
  <worldbody>
    ${arenaWorld}
    ${propsWorld}
    ${robotWorld}
    ${remoteProxiesWorld}
  </worldbody>
  ${robotContact ? `<contact>${robotContact}</contact>` : ''}
  ${robotTendon ? `<tendon>${robotTendon}</tendon>` : ''}
  ${robotEquality ? `<equality>${robotEquality}</equality>` : ''}
  ${robotActuator ? `<actuator>${robotActuator}</actuator>` : ''}
</mujoco>`;
}

/** Stages arena, props, robot XMLs, collision meshes, and composed scene XML in isolated MEMFS dir. */
export function writeSceneToMemfs(
  fs: MainModule['FS'],
  req: WorkerLoadSceneRequest,
  sceneDir: string,
): string {
  ensureDir(fs, `${sceneDir}/arena`);
  ensureDir(fs, `${sceneDir}/robot/collision`);

  fs.writeFile(`${sceneDir}/arena/arena.xml`, req.arenaXml);
  if (req.propsXml) {
    fs.writeFile(`${sceneDir}/arena/props.xml`, req.propsXml);
  }
  fs.writeFile(`${sceneDir}/robot/robot.xml`, req.robotXml);

  for (const mesh of req.collisionMeshes) {
    const cleanRel = mesh.relativePath.replace(/^\/+/, '');
    const fullPath = `${sceneDir}/robot/${cleanRel}`;
    const parentDir = fullPath.slice(0, fullPath.lastIndexOf('/'));
    ensureDir(fs, parentDir);
    fs.writeFile(fullPath, new Uint8Array(mesh.bytes));
  }

  const sceneXml = composeCombinedSceneXml(req, sceneDir);
  const sceneXmlPath = `${sceneDir}/scene.xml`;
  fs.writeFile(sceneXmlPath, sceneXml);
  return sceneXmlPath;
}

export function ensureDir(fs: MainModule['FS'], dirPath: string): void {
  const parts = dirPath.split('/').filter(Boolean);
  let cur = '';
  for (const part of parts) {
    cur += `/${part}`;
    if (!fs.analyzePath(cur, false).exists) {
      fs.mkdir(cur);
    }
  }
}

export function removeDirRecursive(fs: MainModule['FS'], dirPath: string): void {
  try {
    if (!fs.analyzePath(dirPath, false).exists) return;
    const entries: string[] = fs.readdir(dirPath);
    for (const entry of entries) {
      if (entry === '.' || entry === '..') continue;
      const child = `${dirPath}/${entry}`;
      try {
        const stat = fs.stat(child, false);
        if (fs.isDir(stat.mode)) {
          removeDirRecursive(fs, child);
        } else {
          fs.unlink(child);
        }
      } catch {
        // ignore single-entry cleanup errors
      }
    }
    fs.rmdir(dirPath);
  } catch {
    // ignore cleanup errors
  }
}

function applyRobotCollisionBitmask(robotWorldInner: string): string {
  return robotWorldInner.replace(/<geom\b([^>]*?)(\/?)>/gi, (full, rawAttrs: string, slash: string) => {
    const ctMatch = /\bcontype="([^"]*)"/i.exec(rawAttrs);
    const caMatch = /\bconaffinity="([^"]*)"/i.exec(rawAttrs);
    const parsedCt = ctMatch ? Number.parseInt(ctMatch[1], 10) : 1;
    const parsedCa = caMatch ? Number.parseInt(caMatch[1], 10) : 1;
    const ct = Number.isFinite(parsedCt) ? parsedCt : 1;
    const ca = Number.isFinite(parsedCa) ? parsedCa : 1;
    if (ct === 0 && ca === 0) return full;

    const nextCa = ca | 4; // Preserve arena bit 0 & any self-collision bit 1, enable remote obstacle bit 2
    let attrs = rawAttrs;
    attrs = ctMatch
      ? attrs.replace(/\bcontype="[^"]*"/i, 'contype="2"')
      : `${attrs} contype="2"`;
    attrs = caMatch
      ? attrs.replace(/\bconaffinity="[^"]*"/i, `conaffinity="${nextCa}"`)
      : `${attrs} conaffinity="${nextCa}"`;
    return `<geom${attrs}${slash}>`;
  });
}

function buildRemoteRobotProxyBodiesXml(count: number): string {
  const chunks: string[] = [];
  for (let i = 0; i < count; i++) {
    const parkZ = (60.0 + i * 2.0).toFixed(1);
    // Bodies MUST compile with a non-zero broad-phase mask so MuJoCo registers them in the
    // collision BVH/pair table; runtime sync parks inactive slots to contype=0 conaffinity=0.
    chunks.push(
      `<body name="remote_${i}" mocap="true" pos="0 0 ${parkZ}"><geom name="remote_${i}_geom" type="cylinder" size="0.28 0.25" contype="4" conaffinity="2" group="2" friction="0.15 0.005 0.001" solref="0.006 1" solimp="0.95 0.99 0.001" /></body>`,
    );
  }
  return chunks.join('\n    ');
}

function extractInnerTag(xml: string, tag: string): string {
  const regex = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'gi');
  const chunks: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(xml)) !== null) {
    chunks.push(match[1]);
  }
  return chunks.join('\n');
}

function prefixRobotMeshPaths(robotAssetInner: string, sceneDir: string): string {
  return robotAssetInner.replace(/file="([^"]+)"/g, (_m, relPath: string) => {
    const clean = relPath.replace(/^\/+/, '');
    return `file="${sceneDir}/robot/${clean}"`;
  });
}

function zeroDirectDriveLegTendonsXml(robotTendonInner: string, manifest: RobotManifest): string {
  const legTendons = new Set<string>();
  for (const t of Object.values(manifest.transmissions ?? {})) {
    if (t.tendon) legTendons.add(t.tendon);
  }
  if (legTendons.size === 0) return robotTendonInner;
  return robotTendonInner.replace(/<spatial\b([^>]*)>/gi, (full, attrs: string) => {
    const nameMatch = /name="([^"]+)"/.exec(attrs);
    if (!nameMatch || !legTendons.has(nameMatch[1])) return full;
    const zeroed = attrs
      .replace(/\bstiffness="[^"]*"/gi, 'stiffness="0"')
      .replace(/\bdamping="[^"]*"/gi, 'damping="0"');
    return `<spatial${zeroed}>`;
  });
}

function applySpawnToBaseBody(robotWorldInner: string, spawn: Vec3Tuple, yawRad: number): string {
  const halfYaw = yawRad * 0.5;
  const qw = Math.cos(halfYaw).toFixed(6);
  const qz = Math.sin(halfYaw).toFixed(6);
  const posStr = `${spawn.x.toFixed(5)} ${spawn.y.toFixed(5)} ${spawn.z.toFixed(5)}`;
  const quatStr = `${qw} 0 0 ${qz}`;

  return robotWorldInner.replace(/<body\s+name="base_link"([^>]*)>/, (_m, attrs: string) => {
    const cleaned = attrs.replace(/\spos="[^"]*"/g, '').replace(/\squat="[^"]*"/g, '');
    return `<body name="base_link" pos="${posStr}" quat="${quatStr}"${cleaned}>`;
  });
}
