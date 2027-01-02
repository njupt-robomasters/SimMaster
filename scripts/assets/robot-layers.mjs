import { readFile } from 'node:fs/promises';

export const LOCAL_ECU = 'local/ecu.json';
const SHARED = /^robots\/shared\/(?:armor-module\.glb|armor-matrix\.png|rear-led\.glb|(?:drivers|controllers)\/[\w-][\w.-]*\.js)$/;
const LOCAL_CONTROLLER = 'local/controller.js';
const PROFILE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const ROBOT_FILE = /\.(?:json|xml|glb|webp|png|jpg|hdr|stl|obj|elf|bin|svg|txt|md)$/i;
const SENSOR_FIELDS = new Set(['id', 'mountLink', 'localPose', 'fovDeg', 'nearPlaneM']);
const WORLD_STABILIZED_FIELDS = new Set(['joint', 'parentJoint', 'sign']);
const LOCAL_FIELDS = [
  'ecu', 'local', 'firmware', 'firmwareControls', 'boards', 'canLinks', 'canMessages',
  'actuators', 'referee', 'superCap', 'motors', 'supercaps',
];

// Engine asset plans use portable relative paths, even for Web-authored robots.
function assetName(name) {
  return /^[\w-][\w.-]{0,127}$/.test(name) && !name.endsWith('.') &&
    !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name);
}

export function firmwareFilename(relative) {
  const match = typeof relative === 'string' && /^local\/firmware\/([\w-][\w.-]*\.elf)$/.exec(relative);
  if (!match || !assetName(match[1])) throw new Error('Invalid board firmware path: ' + relative);
  return match[1];
}

export function robotBundleId(profileId, local) {
  return local ? 'robot-local:' + profileId : 'robot_' + profileId;
}

function robotFile(relPath) {
  const [, id, ...segments] = relPath.split('/');
  const relative = segments.join('/');
  const script = relative === LOCAL_CONTROLLER || /^local\/drivers\/[\w-][\w.-]*\.js$/.test(relative);
  if (id.toLowerCase() === 'shared' || !PROFILE_ID.test(id) || !assetName(id) || (!ROBOT_FILE.test(relative) && !script) ||
      relPath.length > 260 || !segments.every(assetName)) {
    throw new Error('Invalid robot path: ' + relPath);
  }
  const local = segments[0] === 'local';
  if (relative !== 'robot.json' && (segments.length < 2 || !['model', 'physics', 'local'].includes(segments[0]))) {
    throw new Error('Unexpected file in robot root: ' + relPath);
  }
  if (local) {
    if (/^local\/firmware\/|\.elf$/i.test(relative)) firmwareFilename(relative);
  } else {
    if (/(?:\.elf|\.board\.json|\/(?:ecu|motors|supercaps)\.json)$|\/(?:local|firmware)(?:\/|$)/i.test(relative)) {
      throw new Error('Local file in robot body: ' + relPath);
    }
  }
  return { id, relative, local };
}

/** Only published, independent extensions are eligible for firmware staging. */
export function publishedLocalProfiles(manifest) {
  const profiles = new Map();
  const bodies = new Set();
  const ids = new Set();
  for (const file of manifest.files) {
    if (!file.path.startsWith('robots/')) continue;
    if (SHARED.test(file.path)) {
      if (file.bundleId !== 'core') throw new Error('Incorrect shared robot layer: ' + file.path);
      continue;
    }
    const { id, relative, local } = robotFile(file.path);
    const bundle = manifest.bundles[file.bundleId];
    ids.add(id);
    if (relative === 'robot.json') bodies.add(id);
    if (file.bundleId !== robotBundleId(id, local) || bundle?.kind !== (local ? 'robot-local' : 'robot') ||
        bundle.dependencies?.length !== 1 || bundle.dependencies[0] !== (local ? robotBundleId(id, false) : 'core')) {
      throw new Error('Incorrect robot layer: ' + file.path);
    }
    if (!local) continue;
    if (!profiles.has(id)) profiles.set(id, new Set());
    profiles.get(id).add(relative);
  }
  for (const id of ids) {
    if (!bodies.has(id)) throw new Error('Missing robots/' + id + '/robot.json');
    const files = profiles.get(id);
    if (files && !files.has(LOCAL_ECU) && !(files.size === 1 && files.has(LOCAL_CONTROLLER))) {
      throw new Error('Missing robots/' + id + '/' + LOCAL_ECU);
    }
  }
  const extensions = new Set([...profiles.keys()].map(id => robotBundleId(id, true)));
  const bodyBundles = new Set([...bodies].map(id => robotBundleId(id, false)));
  for (const [key, bundle] of Object.entries(manifest.bundles)) {
    if (bundle.kind === 'robot' && !bodyBundles.has(key)) throw new Error('Missing robot files for ' + key);
    if (bundle.kind === 'robot-local' && !extensions.has(key)) {
      throw new Error('Missing local robot files for ' + key);
    }
  }
  // A controller-only extension has no board firmware to stage.
  return new Map([...profiles].filter(([, files]) => files.has(LOCAL_ECU)));
}

async function document(files, profileId, relative) {
  const file = files.get(relative);
  if (!file) throw new Error('Missing robots/' + profileId + '/' + relative);
  return JSON.parse(await readFile(file, 'utf8'));
}

function checkBody(body, id, files) {
  if (body.schemaVersion !== 4 || body.profileId !== id ||
      typeof body.displayNameKey !== 'string' || !body.displayNameKey.trim()) {
    throw new Error('Expected matching robot.json v4 for ' + id);
  }
  for (const key of LOCAL_FIELDS) {
    if (Object.hasOwn(body, key)) throw new Error(id + '/robot.json contains local field ' + key);
  }
  for (const kind of ['industrialCameras', 'lidars']) {
    for (const sensor of body.mounts?.[kind] ?? []) {
      for (const key of Object.keys(sensor)) {
        if (SENSOR_FIELDS.has(key)) continue;
        const offset = sensor.imuOffsetM;
        if (kind === 'lidars' && key === 'imuOffsetM' && Array.isArray(offset) &&
            offset.length === 3 && offset.every(Number.isFinite)) continue;
        throw new Error('Only physical sensor mounts belong in ' + id + '/robot.json');
      }
    }
  }
  for (const key of ['visualPath', 'materialsPath', 'physicsPath']) {
    const relative = body[key];
    if (!files.has(relative) || !relative.startsWith(key === 'physicsPath' ? 'physics/' : 'model/')) {
      throw new Error(id + '/robot.json requires a body file for ' + key + ': ' + relative);
    }
  }
  for (const key of ['roles', 'capabilitySlots', 'syncJoints']) {
    const names = body[key];
    if (!Array.isArray(names) || !names.length || names.some(name => typeof name !== 'string' || !name.trim()) ||
        new Set(names).size !== names.length) throw new Error('Expected unique nonempty ' + key + ' in ' + id);
  }
  if (!Array.isArray(body.kinematics?.wheelJoints) || body.kinematics.wheelJoints.length < 2) {
    throw new Error('Expected body syncJoints and wheelJoints in ' + id);
  }
  const synced = new Set(body.syncJoints);
  const required = [...body.kinematics.wheelJoints];
  for (const joint of [body.joints?.gimbalYaw, body.joints?.gimbalPitch]) {
    if (!Array.isArray(joint?.offsetMj) || joint.offsetMj.length !== 3 || !joint.offsetMj.every(Number.isFinite)) {
      throw new Error('Missing gimbal offsetMj in ' + id + '/robot.json');
    }
    required.push(joint.joint);
  }
  const fold = body.kinematics.fold;
  if (fold) required.push(fold.smallYawJoint, fold.pitchJoint);
  for (const tx of Object.values(body.transmissions ?? {})) required.push(tx.wheelJoint, ...tx.joints);
  if (synced.size > 64 || required.some(name => !synced.has(name))) {
    throw new Error('Expected unique body syncJoints covering all driven joints in ' + id);
  }
  if (body.worldStabilizedJoints !== undefined) {
    if (!Array.isArray(body.worldStabilizedJoints)) {
      throw new Error('Invalid worldStabilizedJoints in ' + id + '/robot.json');
    }
    const parentOf = new Map();
    for (const entry of body.worldStabilizedJoints) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
          Object.keys(entry).some(key => !WORLD_STABILIZED_FIELDS.has(key)) ||
          typeof entry.joint !== 'string' || !synced.has(entry.joint) || parentOf.has(entry.joint) ||
          (entry.parentJoint !== undefined && (typeof entry.parentJoint !== 'string' || !synced.has(entry.parentJoint))) ||
          (entry.sign !== undefined && entry.sign !== 1 && entry.sign !== -1)) {
        throw new Error('Invalid worldStabilizedJoints in ' + id + '/robot.json');
      }
      parentOf.set(entry.joint, entry.parentJoint);
    }
    for (const joint of parentOf.keys()) {
      const visited = new Set([joint]);
      let cur = parentOf.get(joint);
      while (cur !== undefined) {
        if (visited.has(cur)) throw new Error('Cyclic worldStabilizedJoints in ' + id + '/robot.json');
        visited.add(cur);
        cur = parentOf.get(cur);
      }
    }
  }
  const launcher = body.launcher;
  if (launcher !== undefined) {
    const positive = value => Number.isFinite(value) && value > 0;
    if (!positive(launcher?.wheelRadiusM) || !positive(launcher?.shotsPerRev) || Object.keys(launcher).length !== 2) {
      throw new Error('Invalid launcher geometry in ' + id + '/robot.json');
    }
  }
}

function checkLocal(body, ecu, files, sharedDrivers) {
  const label = body.profileId + '/' + LOCAL_ECU;
  if (ecu.schemaVersion !== 2 || !Array.isArray(ecu.boards) || !ecu.boards.length || ecu.boards.length > 32) {
    throw new Error('Expected ECU v2 with 1..32 boards in ' + label);
  }
  const declared = new Set();
  const boardIds = new Set();
  for (const { boardId, firmwarePath, type, mountLink, clockMHz } of ecu.boards) {
    if (typeof boardId !== 'string' || !PROFILE_ID.test(boardId) || boardIds.has(boardId.toLowerCase())) {
      throw new Error('Invalid or duplicate board ID in ' + label + ': ' + boardId);
    }
    if (typeof type !== 'string' || !type.trim() || typeof mountLink !== 'string' || !mountLink.trim()) {
      throw new Error('Missing board type or mount link in ' + label + ': ' + boardId);
    }
    if (!Number.isInteger(clockMHz) || clockMHz < 1 || clockMHz > 1000) {
      throw new Error('Invalid clockMHz in ' + label + ': ' + boardId);
    }
    boardIds.add(boardId.toLowerCase());
    firmwareFilename(firmwarePath);
    if (!files.has(firmwarePath)) throw new Error('Missing firmware for ' + label + ': ' + firmwarePath);
    declared.add(firmwarePath);
  }
  for (const file of files.keys()) {
    if ((file.startsWith('local/firmware/') || /\.elf$/i.test(file)) && !declared.has(file)) {
      throw new Error('Undeclared firmware in ' + body.profileId + ': ' + file);
    }
  }
  const actuators = ecu.actuators ?? [];
  if (!Array.isArray(actuators) || !Array.isArray(ecu.transmissions ?? [])) {
    throw new Error('Expected actuator and transmission arrays in ' + label);
  }
  const devices = [...actuators, ...(ecu.transmissions ?? [])];
  if (ecu.superCap) devices.push(ecu.superCap);
  if (ecu.referee?.type === 'can_relay') devices.push(ecu.referee);
  for (const { driver } of devices) {
    const local = files.has(driver) && driver.startsWith('local/drivers/') && driver.endsWith('.js');
    if (!local && !sharedDrivers.has(driver)) throw new Error('Missing device driver in ' + label + ': ' + driver);
  }
  const bindings = new Map();
  for (const { transmission, transmissionInput } of actuators) {
    if (transmission === undefined && transmissionInput === undefined) continue;
    const inputs = bindings.get(transmission) ?? new Set();
    if (!transmission || !transmissionInput || inputs.has(transmissionInput)) {
      throw new Error('Invalid transmission input in ' + label);
    }
    inputs.add(transmissionInput);
    bindings.set(transmission, inputs);
  }
  for (const tx of ecu.transmissions ?? []) {
    const link = body.transmissions?.[tx.name];
    const inputs = bindings.get(tx.name);
    if (!link || link.mirror !== tx.mirror || !Array.isArray(tx.joints) || link.joints.length !== tx.joints.length ||
        tx.joints.some((joint, i) => joint !== link.joints[i]) || !inputs || !Array.isArray(tx.inputs) ||
        tx.inputs.length !== inputs.size || new Set(tx.inputs).size !== inputs.size || !tx.inputs.every(id => inputs.has(id))) {
      throw new Error('Transmission does not match body in ' + label + ': ' + tx.name);
    }
    bindings.delete(tx.name);
  }
  if (bindings.size) throw new Error('Unknown transmission in ' + label);
  const launcher = ecu.launcher;
  if (launcher !== undefined) {
    const names = new Set(actuators.map(a => a.name));
    const ids = [launcher?.left, launcher?.right, launcher?.feeder];
    if (!body.launcher || new Set(ids).size !== 3 || !ids.every(id => typeof id === 'string' && id && names.has(id)) ||
        Object.keys(launcher).length !== 3) {
      throw new Error('Expected body geometry and three distinct launcher actuators in ' + label);
    }
  }
}

/**
 * Discover profiles from actual files, including body-only vehicles. Local packs
 * depend on their own body. A body never depends on a board or an ELF.
 */
export async function collectRobotBundles(items) {
  const profiles = new Map();
  const ids = new Set();
  const paths = new Set();
  const sharedDrivers = new Set();
  for (const { relPath, fullPath } of items) {
    if (relPath.startsWith('robots/shared/drivers/') && SHARED.test(relPath)) {
      sharedDrivers.add(relPath.slice('robots/'.length));
    }
    if (!relPath.startsWith('robots/') || SHARED.test(relPath)) continue;
    const { id, relative } = robotFile(relPath);
    if (!profiles.has(id)) {
      if (ids.has(id.toLowerCase())) throw new Error('Duplicate robot profile: ' + id);
      ids.add(id.toLowerCase());
      profiles.set(id, new Map());
    }
    if (paths.has(relPath.toLowerCase())) throw new Error('Duplicate robot path: ' + relPath);
    paths.add(relPath.toLowerCase());
    profiles.get(id).set(relative, fullPath);
  }

  const bundles = {};
  for (const id of [...profiles.keys()].sort()) {
    const files = profiles.get(id);
    const body = await document(files, id, 'robot.json');
    checkBody(body, id, files);
    const bodyId = robotBundleId(id, false);
    bundles[bodyId] = { kind: 'robot', labelKey: body.displayNameKey, stage: 1, dependencies: ['core'] };
    const local = [...files.keys()].filter(file => file.startsWith('local/'));
    if (!local.length) continue;
    if (local.length !== 1 || local[0] !== LOCAL_CONTROLLER) {
      checkLocal(body, await document(files, id, LOCAL_ECU), files, sharedDrivers);
    }
    bundles[robotBundleId(id, true)] = {
      kind: 'robot-local', labelKey: body.displayNameKey, stage: 2, dependencies: [bodyId],
    };
  }
  return bundles;
}
