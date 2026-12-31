import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AssetManifest } from '@/contracts';
import { describe, expect, it, vi } from 'vitest';
import { Zip, ZipDeflate, zipSync } from 'fflate';
import { resolveAssetObjectUrl, resolveImportedModelBuffer } from '@/app/runtime/bundleCatalogResolver';
import { AssetManager } from '@/assets';
import { AssetModelLoader } from '@/render/AssetModelLoader';
import { loadRobotZipPackage, loadRobotZipPackageSync, WebLocalSession } from '../index';
import { addVec3, rotateVec3ByQuat, vec3 } from '../math3d';

function utf8(str: string): Uint8Array {
  return new TextEncoder().encode(str);
}

/** Constructs a valid minimal GLB 2.0 binary buffer containing specified node and material names */
function buildMinimalValidGlb(nodeNames: string[], materialNames: string[], overrides = {}): Uint8Array {
  const gltfJson = JSON.stringify({
    asset: { version: '2.0' },
    buffers: [{ byteLength: 4 }],
    nodes: nodeNames.map((name) => ({ name })),
    materials: materialNames.map((name) => ({ name })),
    ...overrides,
  });
  let jsonBytes = utf8(gltfJson);
  const jsonPad = (4 - (jsonBytes.byteLength % 4)) % 4;
  if (jsonPad > 0) {
    const padded = new Uint8Array(jsonBytes.byteLength + jsonPad);
    padded.set(jsonBytes);
    padded.fill(0x20, jsonBytes.byteLength); // space padding per GLB spec
    jsonBytes = padded;
  }

  const binBytes = new Uint8Array([0, 0, 0, 0]);
  const totalLen = 12 + 8 + jsonBytes.byteLength + 8 + binBytes.byteLength;
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);

  // Header
  view.setUint32(0, 0x46546c67, true); // "glTF"
  view.setUint32(4, 2, true); // version 2
  view.setUint32(8, totalLen, true);

  // JSON chunk
  view.setUint32(12, jsonBytes.byteLength, true);
  view.setUint32(16, 0x4e4f534a, true); // "JSON"
  out.set(jsonBytes, 20);

  // BIN chunk
  const binOff = 20 + jsonBytes.byteLength;
  view.setUint32(binOff, binBytes.byteLength, true);
  view.setUint32(binOff + 4, 0x004e4942, true); // "BIN\0"
  out.set(binBytes, binOff + 8);

  return out;
}

function buildValidPackageFiles(prefix = ''): Record<string, Uint8Array> {
  const p = (rel: string) => `${prefix}${rel}`;
  const manifest = {
    schemaVersion: 4,
    profileId: 'custom_omni',
    displayNameKey: 'custom.OmniInfantry',
    roles: ['Infantry'],
    capabilitySlots: ['Chassis', 'Gimbal', 'Launcher17mm', 'Armor', 'Camera'],
    visualPath: 'model/robot.glb',
    materialsPath: 'model/materials.json',
    physicsPath: 'physics/robot.xml',
    coordinateConvention: 'mujoco_z_up',
    standingPose: {
      baseHeightM: 0.12,
      wheelRadiusM: 0.06,
      collisionRadiusM: 0.3,
      collisionHeightM: 0.45,
      bodyHeightM: 0.45,
    },
    joints: {
      gimbalYaw: { link: 'yaw_link', joint: 'yaw_joint', axisMj: [0, 0, 1], offsetMj: [0, 0, 0.08] },
      gimbalPitch: {
        link: 'pitch_link',
        joint: 'pitch_joint',
        axisMj: [0, 1, 0],
        minDeg: -25,
        maxDeg: 35,
        offsetMj: [0, 0, 0.14],
      },
    },
    directDrive: {
      maxSpeedMps: 3.8,
      accelMps2: 24,
      reverseBrakeMps2: 32,
      stopDecelMps2: 20,
      chassisFollowGain: 9,
      chassisFollowMaxRateRadS: 7,
      spinTopRateRadS: 9,
      spinTopAccelRadS2: 100,
      jumpVelocityMps: 0,
      gravityMps2: 9.81,
      maxStepHeightM: 0.1,
      maxSlopeDeg: 30,
    },
    syncJoints: ['wheel_l_joint', 'wheel_r_joint', 'yaw_joint', 'pitch_joint'],
    kinematics: {
      canStrafe: true,
      canJump: false,
      wheelJoints: ['wheel_l_joint', 'wheel_r_joint'],
    },
    mounts: {
      armor: [
        { id: 0, side: 'front', parentLink: 'base_link', localPosMj: [0.25, 0, 0], outwardNormalMj: [1, 0, 0] },
        { id: 1, side: 'left', parentLink: 'base_link', localPosMj: [0, 0.25, 0], outwardNormalMj: [0, 1, 0] },
      ],
      muzzle: { mountLink: 'pitch_link', localPose: { xyz: [0.25, 0, 0] } },
      fpv: { mountLink: 'pitch_link', localPose: { xyz: [0.12, 0, 0.05] }, fovDeg: 64 },
      tpv: { mountLink: 'base_link', distanceM: 1.6, heightOffsetM: 0.5, lookAheadHeightM: 0.3, fovDeg: 60 },
      industrialCameras: [{ id: 'aim', mountLink: 'pitch_link', localPose: { xyz: [0.12, 0, 0.05] } }],
    },
  };

  const materials = {
    schemaVersion: 2,
    profileId: 'custom_omni',
    materials: {
      'base_link.cnc': { partId: 'base_link', materialGroup: 'cnc' },
    },
    links: {
      wheel_l_link: { joint: 'wheel_l_joint', axis: [0, 1, 0] },
      wheel_r_link: { joint: 'wheel_r_joint', axis: [0, 1, 0] },
      yaw_link: { joint: 'yaw_joint', axis: [0, 0, 1] },
      pitch_link: { joint: 'pitch_joint', axis: [0, 1, 0] },
    },
  };

  const robotXml = `<?xml version="1.0" encoding="utf-8"?>
<mujoco model="custom_omni">
  <asset>
    <mesh name="base_col" file="collision/base.stl" />
  </asset>
  <worldbody>
    <body name="base_link" pos="0 0 0.12">
      <freejoint name="root_free" />
      <body name="wheel_l_link"><joint name="wheel_l_joint" type="hinge" axis="0 1 0" /></body>
      <body name="wheel_r_link"><joint name="wheel_r_joint" type="hinge" axis="0 1 0" /></body>
      <body name="yaw_link">
        <joint name="yaw_joint" type="hinge" axis="0 0 1" />
        <body name="pitch_link">
          <joint name="pitch_joint" type="hinge" axis="0 1 0" />
        </body>
      </body>
    </body>
  </worldbody>
  <actuator>
    <motor name="m_wl" joint="wheel_l_joint" />
    <motor name="m_wr" joint="wheel_r_joint" />
    <motor name="m_yaw" joint="yaw_joint" />
    <motor name="m_pitch" joint="pitch_joint" />
  </actuator>
</mujoco>`;

  const ecu = {
    schemaVersion: 2,
    boards: [
      { boardId: 'main', type: 'C_BOARD', mountLink: 'base_link', firmwarePath: 'firmware/main.elf' },
    ],
  };

  const glb = buildMinimalValidGlb(
    ['base_link', 'wheel_l_link', 'wheel_r_link', 'yaw_link', 'pitch_link'],
    ['base_link.cnc'],
  );

  return {
    [p('robot.json')]: utf8(JSON.stringify(manifest)),
    [p('model/robot.glb')]: glb,
    [p('model/materials.json')]: utf8(JSON.stringify(materials)),
    [p('physics/robot.xml')]: utf8(robotXml),
    [p('physics/collision/base.stl')]: new Uint8Array([1, 2, 3, 4]),
    [p('ecu.json')]: utf8(JSON.stringify(ecu)),
    [p('firmware/main.elf')]: new Uint8Array([0x7f, 0x45, 0x4c, 0x46]),
  };
}

describe('RobotZipLoader — Drag-and-Drop Robot Zip Validation', () => {
  it('reads the launcher from the ZIP ECU and rejects invalid telemetry conversions', () => {
    const files = buildValidPackageFiles();
    const ecu = JSON.parse(new TextDecoder().decode(files['ecu.json']));
    const launcher = { left: 'flyLeft', right: 'flyRight', feeder: 'feed', wheelRadiusM: 0.03, shotsPerRev: 3.9 };
    const load = (patch: Partial<typeof launcher>) => {
      files['ecu.json'] = utf8(JSON.stringify({ ...ecu, launcher: { ...launcher, ...patch } }));
      const result = loadRobotZipPackageSync(zipSync(files));
      result.package?.dispose();
      return result;
    };
    expect(load({}).package?.manifest.launcher).toEqual(launcher);
    for (const patch of [{ wheelRadiusM: 0 }, { shotsPerRev: -1 }, { feeder: '' }]) {
      expect(load(patch).errors[0]).toMatchObject({ stage: 'ecu.json', message: expect.stringContaining('launcher') });
    }
  });

  it('uses the ZIP ECU for firmware controls, ignores robot.json substitution and rejects incomplete labels', () => {
    const files = buildValidPackageFiles();
    const control = { 'zh-CN': '站立', 'en-US': 'Stand' };
    const binding = { key: 'V', label: control };
    const firmwareControls = { vt13: { pause: control }, keyboard: [binding] };
    const fromFile = (name: string) => JSON.parse(new TextDecoder().decode(files[name]));
    const ecu = fromFile('ecu.json');
    files['robot.json'] = utf8(JSON.stringify({ ...fromFile('robot.json'), firmwareControls }));
    const load = (controls?: unknown) => {
      files['ecu.json'] = utf8(JSON.stringify({ ...ecu, firmwareControls: controls }));
      const result = loadRobotZipPackageSync(zipSync(files));
      result.package?.dispose();
      return result;
    };
    expect(load().package?.manifest.firmwareControls).toBeUndefined();
    expect(load(firmwareControls).package?.manifest.firmwareControls).toEqual(firmwareControls);
    for (const malformed of [
      { vt13: { pause: { 'zh-CN': '站立' } }, keyboard: [] },
      { vt13: { unknown: control }, keyboard: [] },
      { vt13: {}, keyboard: [binding, binding] },
      { vt13: {}, keyboard: [{ key: '', label: control }] },
    ]) {
      const invalid = load(malformed);
      expect(invalid.valid).toBe(false);
      expect(invalid.errors[0]).toMatchObject({ stage: 'ecu.json', message: expect.stringContaining('firmwareControls') });
    }
  });

  it.each(['wheel_leg', 'tunnel_sentry'])('imports the complete published %s package with a localized wrapper', async profileId => {
    const root = resolve(__dirname, '../../../../assets');
    const manifest: AssetManifest = JSON.parse(readFileSync(resolve(root, 'manifest.json'), 'utf8'));
    const prefix = 'robots/' + profileId + '/';
    const files: Record<string, Uint8Array> = {};
    for (const file of manifest.files) {
      if (file.path.startsWith(prefix)) {
        files['我的战车 1/' + file.path.slice(prefix.length)] = new Uint8Array(readFileSync(resolve(root, file.path)));
      }
    }
    const result = await loadRobotZipPackage(zipSync(files, { level: 6 }));
    const expected = new Map(manifest.files.filter(f => f.path.startsWith(prefix))
      .map(f => [f.path.slice(prefix.length), f.sha256]));
    expect(result.fileHashes).toEqual(expected);
    expect(result.errors).toEqual([]);
    expect(result.package?.profileId).toBe(profileId);
    expect(result.package?.visualBytes.length).toBe(files['我的战车 1/model/robot.glb'].length);
    result.package?.dispose();
  });

  it('counts transform links, rejects invalid child references and blocks external images', () => {
    const files = buildValidPackageFiles();
    const names = ['base_link', 'wheel_l_link', 'wheel_r_link', 'yaw_link', 'pitch_link'];
    const links = [...names, ...Array.from({ length: 23 }, (_, i) => 'link_' + i)].map(name => ({ name }));
    const validate = (overrides: object) => {
      files['model/robot.glb'] = buildMinimalValidGlb(names, ['base_link.cnc'], overrides);
      const result = loadRobotZipPackageSync(zipSync(files));
      result.package?.dispose();
      return result.valid;
    };
    const parent = { name: 'base_link', children: [28] };
    expect(validate({ nodes: [parent, ...links.slice(1), { mesh: 0 }] })).toBe(true);
    expect(validate({ nodes: [parent, ...links.slice(1), { name: 'extra', mesh: 0 }] })).toBe(false);
    expect(validate({ nodes: [...links, { mesh: 0 }] })).toBe(false);
    expect(validate({ nodes: [{ ...parent, children: [28, 28] }, ...links.slice(1), { mesh: 0 }] })).toBe(false);
    expect(validate({ nodes: [parent, ...links.slice(1)] })).toBe(false);
    expect(validate({ images: [{ uri: 'external.webp' }] })).toBe(false);
    expect(validate({ images: [{ uri: 'data:image/png;base64,AAAA' }] })).toBe(false);
    expect(validate({ images: [{ bufferView: 0, mimeType: 'image/webp' }], bufferViews: [{ buffer: 0 }] })).toBe(true);
  });

  it('accepts the Meshopt virtual fallback buffer only when backed by the embedded BIN', () => {
    const files = buildValidPackageFiles();
    const fallback = { byteLength: 64, extensions: { EXT_meshopt_compression: { fallback: true } } };
    const validate = (buffer: object, source: number, extraViews: object[] = []) => {
      files['model/robot.glb'] = buildMinimalValidGlb(
        ['base_link', 'wheel_l_link', 'wheel_r_link', 'yaw_link', 'pitch_link'], ['base_link.cnc'], {
          extensionsRequired: ['EXT_meshopt_compression'],
          buffers: [{ byteLength: 4 }, buffer],
          bufferViews: [{ buffer: 1, extensions: { EXT_meshopt_compression: { buffer: source } } }, ...extraViews],
        },
      );
      return loadRobotZipPackageSync(zipSync(files)).valid;
    };
    expect(validate(fallback, 0)).toBe(true);
    expect(validate({ byteLength: 64 }, 0)).toBe(false);
    expect(validate({ ...fallback, uri: 'other.bin' }, 0)).toBe(false);
    expect(validate(fallback, 1)).toBe(false);
    expect(validate(fallback, 0, [{ buffer: 2 }])).toBe(false);
    expect(validate(fallback, 0, [{}])).toBe(false);
    expect(validate({ ...fallback, byteLength: 1.5 }, 0)).toBe(false);
    expect(validate({ ...fallback, byteLength: 128 * 1024 * 1024 + 1 }, 0)).toBe(false);
  });

  it.each(['robot.xml', 'mujoco.xml', 'custom.xml'])('resolves the imported manifest and its declared files locally with %s', async name => {
    const files = buildValidPackageFiles();
    const manifest = JSON.parse(new TextDecoder().decode(files['robot.json']));
    const paths = {
      visualPath: 'visual/main.glb',
      materialsPath: 'visual/slots.json',
      physicsPath: 'physics/' + name,
    };
    for (const [key, path] of Object.entries(paths)) {
      const bytes = files[manifest[key]];
      delete files[manifest[key]];
      manifest[key] = path;
      files[path] = bytes;
    }
    files['robot.json'] = utf8(JSON.stringify(manifest));
    const { valid, package: pkg } = loadRobotZipPackageSync(zipSync(files));
    expect(valid).toBe(true);
    if (!pkg?.manifestBlobUrl) throw new Error('Missing imported robot.json URL');
    const packages = new Map([[pkg.profileId, pkg]]);
    const fetchImpl = vi.fn(async () => new Response('absent', { status: 404 }));
    const manager = new AssetManager({ fetchImpl, localBundledMode: true });
    const loader = new AssetModelLoader({
      assetUrlResolver: (path) => resolveAssetObjectUrl(path, packages, manager),
      assetArrayBufferResolver: (path) => resolveImportedModelBuffer(path, packages),
      corruptAssetRecovery: manager,
    });
    const root = 'robots/' + pkg.profileId + '/';
    try {
      const resolved = await loader.loadJson<typeof paths>(root + 'robot.json');
      expect(resolved).toMatchObject(paths);
      expect(await loader.loadText(root + resolved.physicsPath)).toBe(pkg.robotXml);
      expect(await loader.loadJson(root + resolved.materialsPath)).toEqual(pkg.materialsJson);
      expect(new Uint8Array(await loader.loadArrayBuffer(root + resolved.visualPath))).toEqual(pkg.visualBytes);
      expect(await loader.resolveUrl(root + resolved.visualPath)).toBe(pkg.visualBlobUrl);
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      loader.dispose();
      manager.dispose();
      pkg.dispose();
    }
    await expect(fetch(pkg.manifestBlobUrl)).rejects.toThrow();
  });

  it('validates and unpacks a compliant robot .zip (both flat and folder-wrapped) and creates blob URLs', () => {
    const flatZip = zipSync(buildValidPackageFiles(''));
    const flatRes = loadRobotZipPackageSync(flatZip);
    expect(flatRes.valid).toBe(true);
    expect(flatRes.errors).toHaveLength(0);
    expect(flatRes.package?.profileId).toBe('custom_omni');
    expect(flatRes.package?.collisionMeshes).toHaveLength(1);
    expect(flatRes.package?.visualBlobUrl).toBeTruthy();
    expect(flatRes.package?.ecuJson).toBeDefined();
    flatRes.package?.dispose();

    const wrappedZip = zipSync(buildValidPackageFiles('custom_omni/'));
    const wrappedRes = loadRobotZipPackageSync(wrappedZip);
    expect(wrappedRes.valid).toBe(true);
    expect(wrappedRes.warnings).toHaveLength(0);
    expect(wrappedRes.package?.profileId).toBe('custom_omni');
    wrappedRes.package?.dispose();
  });

  it('reloads a same-ID mesh or manifest change while retaining the live seat and referee', async () => {
    const files = buildValidPackageFiles();
    const read = () => loadRobotZipPackageSync(zipSync(files)).package!;
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    const register = () => session.registerCustomRobotPackage(read());
    register();
    await session.startArena('lab_flat', 'none', 'custom_omni', 3);
    const physics = session.getPhysicsBridge();
    const reload = vi.spyOn(physics, 'loadArena');
    const sameSeat = () => session.setLocalPlayerSeat(3, 'custom_omni');
    const referee = session.getRefereeEngine();
    const snapshot = session.getLatestMatchSnapshot();
    const pose = session.resolveLivePose(3)!;
    register();
    await sameSeat();
    expect(reload).not.toHaveBeenCalled();
    files['physics/collision/base.stl'][0]++;
    register();
    await sameSeat();
    expect(reload).toHaveBeenCalledOnce();
    const manifest = JSON.parse(new TextDecoder().decode(files['robot.json']));
    manifest.kinematics.canStrafe = !manifest.kinematics.canStrafe;
    files['robot.json'] = utf8(JSON.stringify(manifest));
    register();
    await sameSeat();
    expect(reload).toHaveBeenCalledTimes(2);
    expect(session.resolveLivePose(3)).toEqual(pose);
    expect(session.getRefereeEngine()).toBe(referee);
    expect(session.getLatestMatchSnapshot().resetSequence).toBe(snapshot.resetSequence);
    session.dispose();
  });

  it('uses the imported mount and official area for both damage and 0x0206 without armor geometry in the ZIP', async () => {
    const files = buildValidPackageFiles();
    const manifest = JSON.parse(new TextDecoder().decode(files['robot.json']));
    manifest.mounts.armor = [{
      id: 0, parentLink: 'base_link', localPosMj: [0.35, -0.04, 0.01], outwardNormalMj: [2, 0, 0],
      widthM: 0.20, heightM: 0.20, // Imported metadata must not enlarge the official detection area.
    }];
    files['robot.json'] = utf8(JSON.stringify(manifest));
    const pkg = loadRobotZipPackageSync(zipSync(files)).package!;
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    try {
      session.registerCustomRobotPackage(pkg);
      await session.startArena('lab_flat', 'none', pkg.profileId, 3);
      const hp = () => session.getRefereeEngine().getRobotSnapshot(3)!.hp;
      const initial = hp();
      const report = vi.fn();
      session.onArmorHit = report;
      const fire = (offsetY: number, offsetZ: number) => {
        const robot = session.getPhysicsBridge().getRobotState(3)!;
        const local = vec3(0.395, -0.04 + offsetY, 0.01 + offsetZ);
        const start = addVec3(robot.position, rotateVec3ByQuat(local, robot.orientation));
        const forward = rotateVec3ByQuat(vec3(-1, 0, 0), robot.orientation);
        const shot = session.getBallisticsEngine().spawnProjectile(103, start, forward, 24);
        session.stepFrame(0.005);
        expect(shot.hasHitTarget).toBe(true);
        expect(shot.bounceCount).toBe(1);
      };
      fire(0.054, 0.047);
      fire(0.062, 0);
      expect(report).not.toHaveBeenCalled();
      expect(hp()).toBe(initial);
      fire(0.0525, 0.042);
      expect(report).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        targetId: 3, armorId: 0, hitPosXMm: 108, hitPosYMm: 90,
      }));
      expect(hp()).toBeLessThan(initial);
    } finally {
      session.dispose();
    }
  });

  it('registers a dropped custom robot .zip into WebLocalSession for immediate preview and driving', async () => {
    const zipBytes = zipSync(buildValidPackageFiles(''));
    const res = loadRobotZipPackageSync(zipBytes);
    expect(res.valid).toBe(true);
    expect(res.package).toBeDefined();

    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    session.registerCustomRobotPackage(res.package!);
    await session.startArena('lab_flat', 'default_studio', 'custom_omni', 3);

    const beforeX = session.getLatestRenderFrame().robots.find((r) => r.robotId === 3)!.position.x;
    for (let i = 0; i < 20; i++) {
      session.pushInput({
        moveForward: 1,
        moveRight: 0,
        gimbalYawDeltaRad: 0,
        gimbalPitchDeltaRad: 0,
        firePrimary: false,
        fireSecondary: false,
        spinTop: false,
        jump: false,
        crouchOrFold: false,
        boostCap: false,
        cameraMode: 1,
        freeFlyUp: 0,
        freeFlyFast: false,
      });
      session.stepFrame(0.02);
    }

    const frame = session.getLatestRenderFrame();
    const localRobot = frame.robots.find((r) => r.robotId === 3)!;
    expect(localRobot.profileId).toBe('custom_omni');
    expect(Math.abs(localRobot.position.x - beforeX)).toBeGreaterThan(0.5);
    expect(frame.industrialCamera).toBeDefined();
    session.applyRefereeCommand('force_login_robot', 7);
    await session.setLocalPlayerSeat(7, 'custom_omni');
    expect(session.getLocalProfileId()).toBe('tunnel_sentry');
    await session.setLocalPlayerSeat(7, 'wheel_leg');
    await session.setLocalPlayerSeat(107, 'wheel_leg');
    expect(session.getLocalProfileId()).toBe('tunnel_sentry');
    await session.setLocalPlayerSeat(0);
    await session.setLocalPlayerSeat(7);
    expect(session.getLocalProfileId()).toBe('wheel_leg');
    await session.setLocalPlayerSeat(3);
    expect(session.getLocalProfileId()).toBe('custom_omni');
    expect(session.getSeatVehicles()).toEqual({ 3: 'custom_omni', 7: 'wheel_leg' });
    session.dispose();
  });

  it('rejects path-traversal zip-slip archives and corrupt zip payloads', () => {
    const corrupt = loadRobotZipPackageSync(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
    expect(corrupt.valid).toBe(false);
    expect(corrupt.errors[0].stage).toBe('archive');

    const files = buildValidPackageFiles('');
    files['../evil.txt'] = utf8('pwned');
    const slipZip = zipSync(files);
    const slipRes = loadRobotZipPackageSync(slipZip);
    expect(slipRes.valid).toBe(false);
    expect(slipRes.errors.some((e) => e.message.includes('Unsafe file path'))).toBe(true);
  });

  it('rejects packages with missing collision meshes, invalid GLB, <include> MJCF, or schema errors', () => {
    // Missing STL collision mesh referenced in robot.xml
    const noStl = buildValidPackageFiles('');
    delete noStl['physics/collision/base.stl'];
    const noStlRes = loadRobotZipPackageSync(zipSync(noStl));
    expect(noStlRes.valid).toBe(false);
    expect(noStlRes.errors.some((e) => e.message.includes('collision mesh'))).toBe(true);

    // Corrupt GLB header
    const badGlb = buildValidPackageFiles('');
    badGlb['model/robot.glb'] = new Uint8Array(64);
    const badGlbRes = loadRobotZipPackageSync(zipSync(badGlb));
    expect(badGlbRes.valid).toBe(false);
    expect(badGlbRes.errors.some((e) => e.stage === 'model/robot.glb')).toBe(true);

    // MJCF <include> forbidden
    const incXml = buildValidPackageFiles('');
    incXml['physics/robot.xml'] = utf8(
      new TextDecoder().decode(incXml['physics/robot.xml']).replace('<asset>', '<include file="other.xml"/><asset>'),
    );
    const incRes = loadRobotZipPackageSync(zipSync(incXml));
    expect(incRes.valid).toBe(false);
    expect(incRes.errors.some((e) => e.message.includes('<include>'))).toBe(true);

    // Wrong schemaVersion
    const badSchema = buildValidPackageFiles('');
    const parsed = JSON.parse(new TextDecoder().decode(badSchema['robot.json']));
    parsed.schemaVersion = 3;
    badSchema['robot.json'] = utf8(JSON.stringify(parsed));
    const schemaRes = loadRobotZipPackageSync(zipSync(badSchema));
    expect(schemaRes.valid).toBe(false);
    expect(schemaRes.errors.some((e) => e.message.includes('schemaVersion 4'))).toBe(true);
  });

  it('aborts ZIP bombs (excess file count, declared >128 MiB, and forged-header streaming >128 MiB) safely before OOM', () => {
    // 1. Exceeding MAX_ARCHIVE_FILES (256) fails immediately during pre-flight
    const tooManyFiles: Record<string, Uint8Array> = {};
    const tiny = new Uint8Array([1]);
    for (let i = 0; i < 257; i++) {
      tooManyFiles[`f${i}.bin`] = tiny;
    }
    const tooManyRes = loadRobotZipPackageSync(zipSync(tooManyFiles));
    expect(tooManyRes.valid).toBe(false);
    expect(tooManyRes.errors.some((e) => e.stage === 'archive' && e.message.includes('256'))).toBe(true);

    // 2. Declared uncompressed size > 128 MiB (140 x 1 MiB zero buffers -> ~200 KiB zip) rejects in pre-flight
    const oneMiB = new Uint8Array(1024 * 1024);
    const bigDeclared: Record<string, Uint8Array> = {};
    for (let i = 0; i < 140; i++) {
      bigDeclared[`chunk_${i}.bin`] = oneMiB;
    }
    const bigDeclaredZip = zipSync(bigDeclared, { level: 1 });
    expect(bigDeclaredZip.byteLength).toBeLessThan(1024 * 1024);
    const bigDeclaredRes = loadRobotZipPackageSync(bigDeclaredZip);
    expect(bigDeclaredRes.valid).toBe(false);
    expect(bigDeclaredRes.errors.some((e) => e.stage === 'archive' && e.message.includes('128 MiB'))).toBe(true);

    // 3. Forged-header ZIP bomb: build a single 132 MiB zero DEFLATE entry via streaming ZipDeflate
    //    (< 1 MiB compressed) and spoof its Central Directory uncompressedSize down to 1024 bytes!
    //    Pass 1 pre-flight sees 1024 bytes, so Pass 2 streaming Unzip MUST catch & abort mid-inflation!
    const zipChunks: Uint8Array[] = [];
    const zipper = new Zip((err, data) => {
      if (err) throw err;
      if (data.byteLength > 0) zipChunks.push(data.slice());
    });
    const bombEntry = new ZipDeflate('bomb.bin', { level: 1 });
    zipper.add(bombEntry);
    for (let i = 0; i < 132; i++) {
      bombEntry.push(oneMiB, i === 131);
    }
    zipper.end();
    const totalZipLen = zipChunks.reduce((acc, c) => acc + c.byteLength, 0);
    const forgedBomb = new Uint8Array(totalZipLen);
    let writeOff = 0;
    for (const c of zipChunks) {
      forgedBomb.set(c, writeOff);
      writeOff += c.byteLength;
    }
    expect(forgedBomb.byteLength).toBeLessThan(1024 * 1024);

    // Locate Central Directory header signature (0x02014b50) and spoof uncompressedSize (+24) to 1024
    const view = new DataView(forgedBomb.buffer, forgedBomb.byteOffset, forgedBomb.byteLength);
    let patchedCd = false;
    for (let off = forgedBomb.byteLength - 22; off >= 0; off--) {
      if (view.getUint32(off, true) === 0x02014b50) {
        view.setUint32(off + 24, 1024, true);
        patchedCd = true;
        break;
      }
    }
    expect(patchedCd).toBe(true);

    const forgedRes = loadRobotZipPackageSync(forgedBomb);
    expect(forgedRes.valid).toBe(false);
    expect(forgedRes.errors.some((e) => e.stage === 'archive' && e.message.includes('128 MiB'))).toBe(true);
  }, 15_000);
});
