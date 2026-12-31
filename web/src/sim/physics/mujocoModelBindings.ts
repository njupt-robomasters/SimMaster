import type { MainModule, MjModel } from 'mujoco-js';
import type { RobotManifest } from '../types';
import { configureFoldContacts } from './mujocoFoldGuard';
import {
  MAX_REMOTE_ROBOT_PROXIES,
  MJ_OBJ_ACTUATOR,
  MJ_OBJ_BODY,
  MJ_OBJ_GEOM,
  MJ_OBJ_JOINT,
  MJ_OBJ_TENDON,
  type FoldBinding,
  type JointMapping,
  type LegBinding,
  type PropJointBinding,
  type RemoteProxyBinding,
  type RobotJointSlice,
  type RobotModelBindings,
  type WheelBinding,
} from './mujocoWorkerTypes';

export function bindRobotModelMetadata(
  mj: MainModule,
  model: MjModel,
  manifest: RobotManifest,
): RobotModelBindings {
  const baseBodyId = mj.mj_name2id(model, MJ_OBJ_BODY, 'base_link');
  const rootJointId = mj.mj_name2id(model, MJ_OBJ_JOINT, 'root_free');
  const rootQposAdr = rootJointId >= 0 ? model.jnt_qposadr[rootJointId] : 0;
  const rootDofAdr = rootJointId >= 0 ? model.jnt_dofadr[rootJointId] : 0;

  const ownedBodyIds = new Set<number>();
  const bodyRoot = model.body_rootid;
  const bodyMass = model.body_mass;
  let massSum = 0;
  for (let bid = 1; bid < model.nbody; bid++) {
    if (bid === baseBodyId || (bodyRoot && bodyRoot[bid] === baseBodyId)) {
      ownedBodyIds.add(bid);
      if (bodyMass) massSum += bodyMass[bid] ?? 0;
    }
  }

  const remoteProxies: RemoteProxyBinding[] = [];
  const remoteProxyBodyIds = new Set<number>();
  const remoteProxyByBodyId = new Map<number, RemoteProxyBinding>();
  const bodyMocap = model.body_mocapid;
  for (let i = 0; i < MAX_REMOTE_ROBOT_PROXIES; i++) {
    const bid = mj.mj_name2id(model, MJ_OBJ_BODY, `remote_${i}`);
    const gid = mj.mj_name2id(model, MJ_OBJ_GEOM, `remote_${i}_geom`);
    const mocapId = bid >= 0 && bodyMocap ? (bodyMocap[bid] ?? -1) : -1;
    if (bid >= 0 && gid >= 0 && mocapId >= 0) {
      const binding: RemoteProxyBinding = {
        index: i,
        bodyId: bid,
        mocapId,
        geomId: gid,
        activeRobotId: 0,
        pushable: false,
        radiusM: 0.28,
        halfHeightM: 0.25,
      };
      remoteProxies.push(binding);
      remoteProxyBodyIds.add(bid);
      remoteProxyByBodyId.set(bid, binding);
    }
  }

  // Ensure every active local robot collision geom accepts Bit 2 (remote robot obstacle proxies)
  // while preserving arena bit 0 and any manifest-declared self-collision bit 1.
  const geomBody = model.geom_bodyid;
  const geomContype = model.geom_contype;
  const geomConaffinity = model.geom_conaffinity;
  if (geomBody && geomContype && geomConaffinity) {
    const ngeom = model.ngeom | 0;
    for (let g = 0; g < ngeom; g++) {
      if (!ownedBodyIds.has(geomBody[g])) continue;
      const ct = geomContype[g] | 0;
      const ca = geomConaffinity[g] | 0;
      if (ct === 0 && ca === 0) continue;
      geomContype[g] = 2;
      geomConaffinity[g] = ca | 4;
    }
  }

  const freeJointRootBodies = new Set<number>();
  for (let j = 0; j < model.njnt; j++) {
    if (model.jnt_type && model.jnt_type[j] === 0) {
      const jb = model.jnt_bodyid[j];
      freeJointRootBodies.add(bodyRoot ? (bodyRoot[jb] ?? jb) : jb);
    }
  }
  const propBodyIds = new Set<number>();
  for (let bid = 1; bid < model.nbody; bid++) {
    if (ownedBodyIds.has(bid) || remoteProxyBodyIds.has(bid)) continue;
    const rootBid = bodyRoot ? (bodyRoot[bid] ?? bid) : bid;
    if (freeJointRootBodies.has(rootBid)) continue;
    propBodyIds.add(bid);
  }
  const totalMassKg = Math.max(10.0, massSum);
  const yawInertiaKgM2 = Math.max(0.15, model.dof_M0?.[rootDofAdr + 5] || 0.65);

  const actByJoint = new Map<number, number>();
  const allRobotActIds: number[] = [];
  for (let a = 0; a < model.nu; a++) {
    const jId = model.actuator_trnid[a * 2];
    if (jId >= 0) {
      if (!actByJoint.has(jId)) actByJoint.set(jId, a);
      if (ownedBodyIds.has(model.jnt_bodyid[jId])) {
        allRobotActIds.push(a);
      }
    }
  }

  const robotJointSlices: RobotJointSlice[] = [];
  const robotQposIndices: number[] = [];
  const robotDofIndices: number[] = [];
  const propJoints: PropJointBinding[] = [];

  for (let j = 0; j < model.njnt; j++) {
    const jBody = model.jnt_bodyid[j];
    const qAdr = model.jnt_qposadr[j];
    const dAdr = model.jnt_dofadr[j];
    const nextQAdr = j + 1 < model.njnt ? model.jnt_qposadr[j + 1] : model.nq;
    const nextDAdr = j + 1 < model.njnt ? model.jnt_dofadr[j + 1] : model.nv;
    const qLen = Math.max(1, nextQAdr - qAdr);
    const dLen = Math.max(1, nextDAdr - dAdr);

    if (ownedBodyIds.has(jBody)) {
      robotJointSlices.push({ qposAdr: qAdr, qposLen: qLen, dofAdr: dAdr, dofLen: dLen });
      for (let k = 0; k < qLen; k++) robotQposIndices.push(qAdr + k);
      for (let k = 0; k < dLen; k++) robotDofIndices.push(dAdr + k);
    } else {
      const name = readJointName(model, j);
      propJoints.push(classifyPropJoint(model, j, name, qAdr, dAdr));
    }
  }

  const jointMappings: JointMapping[] = [];
  for (const jName of manifest.syncJoints) {
    const jId = mj.mj_name2id(model, MJ_OBJ_JOINT, jName);
    if (jId < 0) continue;
    const directAct = mj.mj_name2id(model, MJ_OBJ_ACTUATOR, jName);
    jointMappings.push({
      name: jName,
      jntId: jId,
      qposAdr: model.jnt_qposadr[jId],
      dofAdr: model.jnt_dofadr[jId],
      actuatorId: directAct >= 0 ? directAct : (actByJoint.get(jId) ?? -1),
    });
  }

  const yawJId = mj.mj_name2id(model, MJ_OBJ_JOINT, manifest.joints.gimbalYaw.joint);
  const pitchJId = mj.mj_name2id(model, MJ_OBJ_JOINT, manifest.joints.gimbalPitch.joint);
  const gimbalYawQposAdr = yawJId >= 0 ? model.jnt_qposadr[yawJId] : -1;
  const gimbalYawDofAdr = yawJId >= 0 ? model.jnt_dofadr[yawJId] : -1;
  const gimbalYawActId = yawJId >= 0 ? (actByJoint.get(yawJId) ?? -1) : -1;
  const gimbalPitchQposAdr = pitchJId >= 0 ? model.jnt_qposadr[pitchJId] : -1;
  const gimbalPitchDofAdr = pitchJId >= 0 ? model.jnt_dofadr[pitchJId] : -1;
  const gimbalPitchActId = pitchJId >= 0 ? (actByJoint.get(pitchJId) ?? -1) : -1;
  const pitchBodyId = pitchJId >= 0 ? model.jnt_bodyid[pitchJId] : -1;

  // Bind symmetric five-bar leg transmissions and zero passive tendons in direct-drive mode
  const legs: LegBinding[] = [];
  for (const trans of Object.values(manifest.transmissions ?? {})) {
    if (trans.type !== 'symmetric_five_bar') continue;
    const [hipName, kneeName] = trans.joints;
    const hipJId = mj.mj_name2id(model, MJ_OBJ_JOINT, hipName);
    const kneeJId = mj.mj_name2id(model, MJ_OBJ_JOINT, kneeName);
    let tendonId = -1;
    if (trans.tendon) {
      tendonId = mj.mj_name2id(model, MJ_OBJ_TENDON, trans.tendon);
      if (tendonId >= 0) {
        if (model.tendon_stiffness) model.tendon_stiffness[tendonId] = 0;
        if (model.tendon_damping) model.tendon_damping[tendonId] = 0;
      }
    }
    if (hipJId >= 0 && kneeJId >= 0) {
      legs.push({
        hipQposAdr: model.jnt_qposadr[hipJId],
        hipDofAdr: model.jnt_dofadr[hipJId],
        hipActId: actByJoint.get(hipJId) ?? -1,
        kneeQposAdr: model.jnt_qposadr[kneeJId],
        kneeDofAdr: model.jnt_dofadr[kneeJId],
        kneeActId: actByJoint.get(kneeJId) ?? -1,
        tendonId,
      });
    }
  }

  let foldBinding: FoldBinding | null = null;
  if (manifest.kinematics.fold) {
    const f = manifest.kinematics.fold;
    const smallYawId = mj.mj_name2id(model, MJ_OBJ_JOINT, f.smallYawJoint);
    const foldPitchId = mj.mj_name2id(model, MJ_OBJ_JOINT, f.pitchJoint);
    const followerId = mj.mj_name2id(model, MJ_OBJ_JOINT, f.followerJoint);
    if (smallYawId >= 0 && foldPitchId >= 0) {
      const foldDofs: number[] = [model.jnt_dofadr[smallYawId], model.jnt_dofadr[foldPitchId]];
      if (followerId >= 0) foldDofs.push(model.jnt_dofadr[followerId]);
      if (gimbalPitchDofAdr >= 0) foldDofs.push(gimbalPitchDofAdr);
      if (gimbalYawDofAdr >= 0) foldDofs.push(gimbalYawDofAdr);
      foldBinding = {
        geometry: f,
        smallYawQpos: model.jnt_qposadr[smallYawId],
        foldPitchQpos: model.jnt_qposadr[foldPitchId],
        followerQpos: followerId >= 0 ? model.jnt_qposadr[followerId] : -1,
        foldDofs,
        movingBodies: configureFoldContacts(model, foldDofs),
      };
    }
  }

  const wheels: WheelBinding[] = [];
  const wheelBodySet = new Set<number>();
  const bodyParent = model.body_parentid;
  const bodyPos = model.body_pos;
  const jntAxis = model.jnt_axis;

  for (const wName of manifest.kinematics.wheelJoints) {
    const jId = mj.mj_name2id(model, MJ_OBJ_JOINT, wName);
    if (jId < 0) continue;
    const body = model.jnt_bodyid[jId];
    wheelBodySet.add(body);
    let x = 0;
    let y = 0;
    for (let anc = body; anc > baseBodyId && anc > 0; anc = bodyParent[anc]) {
      x += bodyPos[3 * anc] ?? 0;
      y += bodyPos[3 * anc + 1] ?? 0;
    }
    const axisX = jntAxis[3 * jId] ?? 0;
    const axisY = jntAxis[3 * jId + 1] ?? 1;
    wheels.push({
      actId: actByJoint.get(jId) ?? -1,
      dofAdr: model.jnt_dofadr[jId],
      bodyId: body,
      x: axisY,
      y: -axisX,
      rotation: -y * axisY - x * axisX,
    });
  }

  const wheelContactBodyIds = new Set(wheelBodySet);
  for (const bid of ownedBodyIds) {
    if (wheelContactBodyIds.has(bodyParent[bid])) wheelContactBodyIds.add(bid);
  }

  const isBalanceWheelLeg = legs.length > 0 && wheels.length <= 2;
  if (isBalanceWheelLeg) {
    // Use the housing's own low sliding friction against rough ground and walls.
    // A 16 ms response spreads a sharp edge impact across several substeps.
    // The 16 cm rolling friction length represents a broad bumper contact.
    // These are passive collision constraints, separate from tire friction.
    for (let g = 0; g < model.ngeom; g++) {
      if (model.geom_bodyid[g] !== baseBodyId) continue;
      model.geom_priority[g] = Math.max(1, model.geom_priority[g]);
      model.geom_condim[g] = 6;
      if (model.geom_solref[2 * g] > 0) model.geom_solref[2 * g] = Math.max(0.016, model.geom_solref[2 * g]);
      model.geom_friction[3 * g + 2] = Math.max(0.16, model.geom_friction[3 * g + 2]);
    }
  }

  return {
    isBalanceWheelLeg,
    baseBodyId,
    pitchBodyId,
    rootQposAdr,
    rootDofAdr,
    totalMassKg,
    yawInertiaKgM2,
    ownedBodyIds,
    propBodyIds,
    remoteProxies,
    remoteProxyBodyIds,
    remoteProxyByBodyId,
    robotJointSlices,
    robotQposIndices,
    robotDofIndices,
    jointMappings,
    allRobotActIds,
    legs,
    wheels,
    wheelContactBodyIds,
    pyramidalCone: mj.mj_isPyramidal(model) !== 0,
    hasRollerContacts: wheelContactBodyIds.size > wheelBodySet.size,
    propJoints,
    gimbalYawQposAdr,
    gimbalYawDofAdr,
    gimbalYawActId,
    gimbalPitchQposAdr,
    gimbalPitchDofAdr,
    gimbalPitchActId,
    foldBinding,
  };
}

function readJointName(model: MjModel, jntId: number): string {
  try {
    const adr = model.name_jntadr?.[jntId];
    const names = model.names;
    if (adr === undefined || !names) return `jnt_${jntId}`;
    let out = '';
    for (let i = adr; i < names.length; i++) {
      const ch = names[i];
      if (ch === 0) break;
      out += String.fromCharCode(ch);
    }
    return out || `jnt_${jntId}`;
  } catch {
    return `jnt_${jntId}`;
  }
}

function classifyPropJoint(
  model: MjModel,
  jntId: number,
  name: string,
  qposAdr: number,
  dofAdr: number,
): PropJointBinding {
  const side: 0 | 1 = name.includes('_blue_') ? 1 : 0;
  const rangeLow = model.jnt_range ? (model.jnt_range[2 * jntId] ?? 0) : 0;
  const rangeHigh = model.jnt_range ? (model.jnt_range[2 * jntId + 1] ?? 0) : 0;

  if (name === 'energy_rotor') {
    return { name, qposAdr, dofAdr, channel: 'energy', side: 0, offset: 0, scale: 1, target: 0 };
  }
  if (name === 'outpost_red_rotor' || name === 'outpost_blue_rotor') {
    return { name, qposAdr, dofAdr, channel: 'outpost', side, offset: 0, scale: 1, target: 0 };
  }
  if (name === 'station_red_door' || name === 'station_blue_door') {
    return {
      name,
      qposAdr,
      dofAdr,
      channel: 'door',
      side,
      offset: rangeLow,
      scale: rangeHigh - rangeLow,
      target: rangeLow,
    };
  }
  if (/^base_(red|blue)_(petal|link)_/.test(name)) {
    return {
      name,
      qposAdr,
      dofAdr,
      channel: 'base',
      side,
      offset: rangeLow,
      scale: rangeHigh - rangeLow,
      target: rangeLow,
    };
  }
  if (name === 'base_red_crown' || name === 'base_blue_crown') {
    const hasRange = rangeHigh > rangeLow;
    return {
      name,
      qposAdr,
      dofAdr,
      channel: 'crown',
      side,
      offset: 0,
      scale: 1,
      target: 0,
      minTarget: hasRange ? rangeLow : -0.28,
      maxTarget: hasRange ? rangeHigh : 0.28,
    };
  }
  const coreMatch = /^core_(red|blue)_(turn|shoulder|elbow|wrist|yaw|spin|roll|lift|pitch)$/.exec(
    name,
  );
  if (coreMatch) {
    const suffix = coreMatch[2] as
      | 'turn'
      | 'shoulder'
      | 'elbow'
      | 'wrist'
      | 'yaw'
      | 'spin'
      | 'roll'
      | 'lift'
      | 'pitch';
    const hasRange = rangeHigh > rangeLow;
    return {
      name,
      qposAdr,
      dofAdr,
      channel: `core_${suffix}`,
      side: coreMatch[1] === 'blue' ? 1 : 0,
      offset: 0,
      scale: 1,
      target: 0,
      minTarget: hasRange ? rangeLow : suffix === 'lift' ? -0.25 : undefined,
      maxTarget: hasRange ? rangeHigh : suffix === 'lift' ? 0.25 : undefined,
    };
  }
  const q0 = model.qpos0?.[qposAdr] ?? 0;
  return { name, qposAdr, dofAdr, channel: 'static', side, offset: q0, scale: 0, target: q0 };
}
