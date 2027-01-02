import { isSafeRelativePath } from '@/contracts/RobotAssetPaths';
import type { RobotManifest } from '../types';
import { decodeUtf8, type RobotZipValidationIssue } from './validation';

interface ParsedXmlSummary {
  bodies: Set<string>;
  jointBodies: Map<string, string>;
  actuators: Set<string>;
  meshFiles: string[];
  hasMujocoRoot: boolean;
  hasInclude: boolean;
  baseLinkFound: boolean;
  rootFreeCount: number;
  baseLinkHasRootFree: boolean;
  invalidJointType: string | null;
}

/**
 * Lightweight, dependency-free MJCF XML structural parser that works identically
 * in browsers, Web Workers, and Node/Vitest without relying on DOMParser.
 */
function inspectMujocoXml(xml: string): ParsedXmlSummary {
  const bodies = new Set<string>();
  const jointBodies = new Map<string, string>();
  const actuators = new Set<string>();
  const meshFiles: string[] = [];

  // Strip XML comments
  const cleaned = xml.replace(/<!--[\s\S]*?-->/g, '');
  const hasMujocoRoot = /<mujoco[\s>]/i.test(cleaned) && /<\/mujoco>/i.test(cleaned);
  const hasInclude = /<include[\s/>]/i.test(cleaned);

  let baseLinkFound = false;
  let rootFreeCount = 0;
  let baseLinkHasRootFree = false;
  let invalidJointType: string | null = null;

  const bodyStack: string[] = [];
  let inActuator = false;
  let inAsset = false;

  const tokenRegex = /<\/?([a-zA-Z_][\w:-]*)([^>]*?)(\/?)>/g;
  let match: RegExpExecArray | null;

  const getAttr = (attrs: string, name: string): string | null => {
    const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`);
    const m = re.exec(attrs);
    return m ? (m[1] ?? m[2] ?? '') : null;
  };

  while ((match = tokenRegex.exec(cleaned)) !== null) {
    const full = match[0];
    const tag = match[1].toLowerCase();
    const attrs = match[2] ?? '';
    const selfClosing = match[3] === '/';
    const isClosing = full.startsWith('</');

    if (isClosing) {
      if (tag === 'body' && bodyStack.length > 0) bodyStack.pop();
      else if (tag === 'actuator') inActuator = false;
      else if (tag === 'asset') inAsset = false;
      continue;
    }

    if (tag === 'actuator' && !selfClosing) {
      inActuator = true;
      continue;
    }
    if (tag === 'asset' && !selfClosing) {
      inAsset = true;
      continue;
    }

    if (tag === 'body') {
      const name = getAttr(attrs, 'name') ?? '';
      if (name) {
        bodies.add(name);
        if (name === 'base_link') baseLinkFound = true;
      }
      if (!selfClosing) bodyStack.push(name);
      continue;
    }

    if (tag === 'freejoint') {
      rootFreeCount++;
      const name = getAttr(attrs, 'name');
      const currentBody = bodyStack[bodyStack.length - 1] ?? null;
      if (currentBody === 'base_link' && name === 'root_free') {
        baseLinkHasRootFree = true;
      }
      continue;
    }

    if (tag === 'joint' && bodyStack.length > 0) {
      const name = getAttr(attrs, 'name');
      const jType = getAttr(attrs, 'type') ?? 'hinge';
      if (jType !== 'hinge' && jType !== 'slide') {
        invalidJointType = jType;
      }
      if (name) {
        jointBodies.set(name, bodyStack[bodyStack.length - 1]);
      }
      continue;
    }

    if (inActuator) {
      const jName = getAttr(attrs, 'joint');
      if (jName) actuators.add(jName);
      continue;
    }

    if (inAsset && tag === 'mesh') {
      const file = getAttr(attrs, 'file');
      if (file) meshFiles.push(file);
    }
  }

  return {
    bodies,
    jointBodies,
    actuators,
    meshFiles,
    hasMujocoRoot,
    hasInclude,
    baseLinkFound,
    rootFreeCount,
    baseLinkHasRootFree,
    invalidJointType,
  };
}

export function readRobotPhysics(
  physicsBytes: Uint8Array,
  manifest: RobotManifest,
  files: ReadonlyMap<string, Uint8Array>,
  errors: RobotZipValidationIssue[],
) {
  const robotXml = decodeUtf8(physicsBytes);
  const xmlInfo = inspectMujocoXml(robotXml);
  if (!xmlInfo.hasMujocoRoot || xmlInfo.hasInclude) {
    errors.push({
      stage: 'physicsPath',
      severity: 'error',
      message: 'Expected a self-contained <mujoco> XML without <include> tags.',
    });
  }
  if (!xmlInfo.baseLinkFound || !xmlInfo.baseLinkHasRootFree || xmlInfo.rootFreeCount !== 1) {
    errors.push({
      stage: 'physicsPath',
      severity: 'error',
      message: 'Expected a single base_link body with a root_free freejoint.',
    });
  }
  if (xmlInfo.invalidJointType) {
    errors.push({
      stage: 'physicsPath',
      severity: 'error',
      message: `Unsupported joint type '${xmlInfo.invalidJointType}' below base_link.`,
    });
  }

  for (const jointName of manifest.syncJoints) {
    if (!xmlInfo.jointBodies.has(jointName)) {
      errors.push({
        stage: 'physicsPath',
        severity: 'error',
        message: `syncJoints references missing XML joint '${jointName}'.`,
      });
    }
  }
  for (const { joint, link } of Object.values(manifest.joints)) {
    if (xmlInfo.jointBodies.get(joint) !== link) {
      errors.push({ stage: 'physicsPath', severity: 'error', message: `Joint '${joint}' must belong to '${link}'.` });
    }
  }

  const requiredMotors = new Set<string>([
    manifest.joints.gimbalYaw.joint,
    manifest.joints.gimbalPitch.joint,
    ...manifest.kinematics.wheelJoints,
  ]);
  if (manifest.kinematics.fold) {
    const { smallYawJoint, pitchJoint, followerJoint } = manifest.kinematics.fold;
    requiredMotors.add(smallYawJoint);
    requiredMotors.add(pitchJoint);
    if (!xmlInfo.jointBodies.has(followerJoint)) {
      errors.push({ stage: 'physicsPath', severity: 'error', message: `Missing follower joint '${followerJoint}'.` });
    }
  }
  for (const drive of Object.values(manifest.transmissions ?? {})) {
    for (const joint of drive.joints) requiredMotors.add(joint);
  }
  for (const motor of requiredMotors) {
    if (!xmlInfo.actuators.has(motor)) {
      errors.push({
        stage: 'physicsPath',
        severity: 'error',
        message: `Missing actuator for synchronized joint '${motor}'.`,
      });
    }
  }

  // Check mountLinks exist in physics bodies
  const mountLinks = [
    manifest.mounts.muzzle.mountLink,
    manifest.mounts.fpv.mountLink,
    manifest.mounts.tpv.mountLink,
    ...(manifest.mounts.industrialCameras ?? []).map((s) => s.mountLink),
    ...(manifest.mounts.lidars ?? []).map((s) => s.mountLink),
  ];
  if (manifest.mounts.rearLed) mountLinks.push(manifest.mounts.rearLed.mountLink);
  if (manifest.mounts.speedMonitor) mountLinks.push(manifest.mounts.speedMonitor.mountLink);
  for (const link of mountLinks) {
    if (!xmlInfo.bodies.has(link)) {
      errors.push({
        stage: 'physicsPath',
        severity: 'error',
        message: `Missing physics body for mountLink '${link}'.`,
      });
    }
  }

  // Check referenced collision STL meshes exist in archive
  const physicsDir = manifest.physicsPath.includes('/')
    ? manifest.physicsPath.slice(0, manifest.physicsPath.lastIndexOf('/'))
    : '';
  const collisionMeshes: Array<{ relativePath: string; bytes: Uint8Array }> = [];
  for (const meshRel of xmlInfo.meshFiles) {
    if (!isSafeRelativePath(meshRel)) {
      errors.push({ stage: 'physicsPath', severity: 'error', message: `Unsafe mesh path '${meshRel}'.` });
      continue;
    }
    const zipKey = physicsDir ? `${physicsDir}/${meshRel}` : meshRel;
    const meshBytes = files.get(zipKey);
    if (!meshBytes) {
      errors.push({
        stage: 'physicsPath',
        severity: 'error',
        message: `Missing referenced collision mesh '${zipKey}'.`,
      });
    } else {
      collisionMeshes.push({ relativePath: meshRel, bytes: meshBytes });
    }
  }
  return { robotXml, bodies: xmlInfo.bodies, collisionMeshes };
}
