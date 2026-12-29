import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LOBBY_RULES,
  DEFAULT_WEB_CAPABILITIES,
  LOCAL_ENGINE_PROTOCOL_VERSION,
  type EngineWelcomePayload,
  type HostMigrationEvent,
  type RoomDirectoryEntry,
  type RoomMemberView,
} from '@/contracts';
import { IdentityService, type StorageLike } from '@/identity/IdentityService';
import {
  base64UrlToBytes,
  bytesToBase64Url,
  bytesToHex,
  toArrayBuffer,
  utf8ToBytes,
} from '@/identity/cryptoPrimitives';
import {
  derivePublicPlayerIdSync,
  verifyIdentityChallengeDetailed,
} from '@/identity/identityCrypto';
import {
  ed25519GetPublicKey,
  ed25519Sign,
  ed25519Verify,
  sha512Sync,
  unwrapEd25519PublicKeyFromSpkiDer,
  unwrapEd25519SeedFromPkcs8Der,
} from '@/identity/ed25519Pure';
import {
  type BroadcastChannelConstructorLike,
  type BroadcastChannelLike,
} from '../BroadcastChannelRoomTransport';
import { WebRtcLobbyDirectory, WebRtcRoomTransport } from '../WebRtcRoomTransport';
import { LocalEngineClient, type EngineWebSocketLike } from '../LocalEngineClient';
import {
  APP_VERSION,
  AmmoType,
  HelloRejectCode,
  HitTargetType,
  encodeEnvelope,
  validateHelloReq,
  validateHelloResp,
} from '../ProtoCodec';
import { RelayPool } from '../RelayPool';
import { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { MultiplayerSessionBridge } from '../MultiplayerSessionBridge';
import { verifyClaimOwnerProof } from '../migration/ownerReturnVerifier';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { useAppStore } from '@/store';
import {
  bindMultiplayerStoreSync,
  formatHostMigrationToastZh,
  formatMultiplayerErrorToast,
  registerRuntimeCommands,
} from '@/app/runtime/RuntimeCommandRegistrar';
import { buildRoomTopologyModel } from '@/ui/arena/room/meshTopologyAdapter';
import type { RoomMetaMsg } from '../ProtoCodec';

class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();
  getItem(k: string): string | null {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v);
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
}

/** Deterministic in-memory BroadcastChannel hub simulating multiple same-origin browser tabs. */
function createMockBroadcastChannelHub(): BroadcastChannelConstructorLike {
  const channelsByName = new Map<string, Set<MockBc>>();

  class MockBc implements BroadcastChannelLike {
    readonly name: string;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    private closed = false;

    constructor(name: string) {
      this.name = name;
      let set = channelsByName.get(name);
      if (!set) {
        set = new Set();
        channelsByName.set(name, set);
      }
      set.add(this);
    }

    postMessage(message: unknown): void {
      if (this.closed) return;
      const peers = Array.from(channelsByName.get(this.name) ?? []);
      queueMicrotask(() => {
        for (const peer of peers) {
          if (peer === this || peer.closed) continue;
          peer.onmessage?.({ data: message });
        }
      });
    }

    close(): void {
      this.closed = true;
      channelsByName.get(this.name)?.delete(this);
    }
  }

  return MockBc;
}

const blockedWebRtcLoader = async () => null;

// ============================================================================
// [P0-1] Local Same-Origin BroadcastChannel Transport & LAN WS Host/Join Path
// ============================================================================

describe('P0-1: BroadcastChannel Same-Origin Transport & LAN WS Host/Join', () => {
  it('discovers, joins, authenticates, and exchanges all 4 channels between two tabs over BroadcastChannel even with WebRTC/WAN completely blocked', async () => {
    const MockBc = createMockBroadcastChannelHub();

    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const hostId = await hostIdSvc.createIdentity('Tab1Host');
    const guestIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const guestId = await guestIdSvc.createIdentity('Tab2Guest');

    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-bc-p01',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });
    const guestMgr = new UnifiedMultiplayerManager({
      identityService: guestIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-bc-p01',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });

    // Tab 2 starts lobby discovery first; Tab 1 hosts a room -> Tab 2 discovers it over BroadcastChannel!
    await guestMgr.startLobbyDiscovery();
    await hostMgr.hostRoom({
      roomName: 'Local Same-Origin 7V7',
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
      format: '7V7',
      roomCode: '424242',
      broadcastInLobby: true,
    });
    await new Promise((r) => setTimeout(r, 40));

    const discovered = guestMgr.getSnapshot().directory;
    expect(discovered.some((r) => r.roomCode === '424242' && r.roomName === 'Local Same-Origin 7V7')).toBe(true);

    // Tab 2 joins Tab 1 by room code -> completes Ch3 Hello + Ed25519 auth + receives RoomMeta!
    await guestMgr.joinRoomByCode('424242');
    await new Promise((r) => setTimeout(r, 80));

    const hostSnap = hostMgr.getSnapshot();
    const guestSnap = guestMgr.getSnapshot();
    expect(hostSnap.members.some((m) => m.publicPlayerId === guestId.publicPlayerId && m.isVerifiedIdentity)).toBe(true);
    expect(guestSnap.roomName).toBe('Local Same-Origin 7V7');
    expect(guestSnap.arenaId).toBe('rmuc2027_7v7');
    expect(guestSnap.format).toBe('7V7');
    expect(guestSnap.members.some((m) => m.publicPlayerId === hostId.publicPlayerId)).toBe(true);

    // Verify all 4 channels deliver over BroadcastChannel: Ch0 pose, Ch1 MatchTick, Ch2 FireShot, Ch3 RoomCommand
    const receivedKinds: string[] = [];
    guestMgr.onEnvelope((_p, _ch, env) => {
      if (env.payload) receivedKinds.push(env.payload);
    });

    hostMgr.sendLocalRobotPose({
      robotId: 3,
      clientTick: 1,
      profileId: 'wheel_leg',
      position: { x: 2.5, y: -1.0, z: 0.25 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
    });
    hostMgr.publishAuthoritativeMatchTick({ stage: 4, sequence: 10, redScore: 3, blueScore: 1 });
    hostMgr.sendEnvelope({
      fireShot: {
        shotId: 77,
        shooterId: 3,
        muzzlePos: { x: 1, y: 2, z: 0.5 },
        muzzleVel: { x: 20, y: 0, z: 0 },
        ammoType: AmmoType.AMMO_17MM,
      },
    });
    guestMgr.setReady(true);
    await new Promise((r) => setTimeout(r, 50));

    expect(receivedKinds).toContain('worldFrame');
    expect(receivedKinds).toContain('matchTick');
    expect(receivedKinds).toContain('fireShot');
    expect(hostMgr.getSnapshot().members.find((m) => m.publicPlayerId === guestId.publicPlayerId)?.isReady).toBe(true);

    await guestMgr.dispose();
    await hostMgr.dispose();
  });

  it('never sends removed lan.hostRoom or lan.stopHost RPCs to LocalEngineClient on hostRoom() / leaveRoom()', async () => {
    const engineRequests: Array<{ type: string; payload: Record<string, unknown> }> = [];

    class FakeEngineWs implements EngineWebSocketLike {
      readyState = 0;
      binaryType = 'arraybuffer';
      onopen: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;
      constructor() {
        queueMicrotask(() => {
          this.readyState = 1;
          this.onopen?.({});
        });
      }
      send(data: string | Uint8Array | ArrayBuffer): void {
        if (typeof data !== 'string') return;
        const msg = JSON.parse(data) as { id?: string; type: string; payload: Record<string, unknown> };
        engineRequests.push({ type: msg.type, payload: msg.payload });
        if (msg.type === 'engine.hello') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                id: msg.id,
                type: 'engine.welcome',
                payload: {
                  protocolVersion: LOCAL_ENGINE_PROTOCOL_VERSION,
                  engineApiVersion: 2,
                  hostMode: 'standalone' as const,
                  engineVersion: APP_VERSION,
                  enginePid: 4242,
                  osPlatform: 'windows',
                  capabilities: { ...DEFAULT_WEB_CAPABILITIES, localEngineConnected: true },
                  lease: {
                    activeControllerClientId: 'host-cli',
                    activeControllerKind: 'browser',
                    activeControllerLabel: 'Host',
                    isSelfActiveController: true,
                    connectedClientsCount: 1,
                    leaseEpoch: 1,
                  },
                  gpus: [],
                  render: { available: false, running: false, width: 0, height: 0 },
                  sensors: {
                    enabled: false, usbipPort: 3240, usbipListening: false, cameraMode: 'uvc-mjpeg',
                    cameraWidth: 1280, cameraHeight: 720, cameraFps: 60,
                    cameraBandwidthMbps: 0, cdcSerialAttached: false, mid360UdpEnabled: false,
                    mid360TargetHost: '127.0.0.1', mid360TargetPort: 56301, mid360PointsPerSec: 0,
                    selectedWslDistro: '', availableWslDistros: [], lastError: null,
                  },
                  mcuBoards: [],
                } satisfies EngineWelcomePayload,
              }),
            });
          });
        }
      }
      close(): void {
        this.readyState = 3;
      }
    }

    const engine = new LocalEngineClient({ clientId: 'host-cli', WebSocketImpl: FakeEngineWs });
    await engine.connectToPort(18740);

    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await hostIdSvc.createIdentity('HostPilot');

    const MockBc = createMockBroadcastChannelHub();
    const mgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      localEngineClient: engine,
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-no-lan-host',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });

    await mgr.hostRoom({
      roomName: 'Desktop WebRTC 3V3',
      arenaId: 'rmul2027_3v3',
      venueId: 'default_studio',
      roomCode: '333444',
      password: 'secret',
      broadcastInLobby: false,
    });
    expect(engineRequests.some((r) => r.type === 'lan.hostRoom')).toBe(false);

    await mgr.leaveRoom();
    expect(engineRequests.some((r) => r.type === 'lan.stopHost')).toBe(false);

    await mgr.dispose();
    engine.disconnect();
  });
});

// ============================================================================
// [P0-2] Plain HTTP LAN (crypto.subtle === undefined) Pure-JS Ed25519 & Guard
// ============================================================================

describe('P0-2: Plain HTTP LAN Guard & Pure-JS RFC 8032 Ed25519 Interoperability', () => {
  it('matches NIST SHA-512 vectors and cross-verifies WebCrypto subtle <-> Pure-JS Ed25519 bit-for-bit', async () => {
    // NIST FIPS 180-4 SHA-512("abc")
    expect(bytesToHex(sha512Sync(utf8ToBytes('abc')))).toBe(
      'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a' +
        '2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f',
    );

    const subtleSvc = new IdentityService({ storage: new MemoryStorage() });
    const pureJsSvc = new IdentityService({ storage: new MemoryStorage(), subtle: null });

    // 1. Key created on localhost (crypto.subtle) -> signed by subtle -> verified by pure-JS (plain HTTP)
    const subtleIdentity = await subtleSvc.createIdentity('LocalhostPilot');
    const challenge1 = pureJsSvc.createChallenge('room_112233');
    const sigFromSubtle = await subtleSvc.signChallenge(subtleIdentity, challenge1);
    const verifyByPure = await pureJsSvc.verifyChallengeSignatureDetailed(sigFromSubtle, challenge1.nonce);
    expect(verifyByPure.valid).toBe(true);
    expect(verifyByPure.cryptoKind).toBe('Ed25519');

    // 2. Same key signed by pure-JS -> MUST be bit-for-bit identical to WebCrypto Ed25519 signature!
    const sigFromPure = await pureJsSvc.signChallenge(subtleIdentity, challenge1);
    expect(sigFromPure.signatureB64).toBe(sigFromSubtle.signatureB64);

    // 3. Key created on plain HTTP LAN (`subtle: null`) -> signed by pure-JS -> verified by WebCrypto `crypto.subtle`!
    const lanIdentity = await pureJsSvc.createIdentity('PlainHttpLanPilot');
    expect(lanIdentity.algorithm).toBe('Ed25519');
    expect(lanIdentity.cryptoKind).toBe('Ed25519');

    // PKCS#8 and SPKI DER bytes generated by pure-JS import natively into WebCrypto!
    const pkcs8Der = base64UrlToBytes(lanIdentity.privateKeyB64);
    const spkiDer = base64UrlToBytes(lanIdentity.publicKeyB64);
    expect(pkcs8Der.byteLength).toBe(48);
    expect(spkiDer.byteLength).toBe(44);
    const importedPub = await globalThis.crypto.subtle.importKey('spki', toArrayBuffer(spkiDer), { name: 'Ed25519' }, false, ['verify']);
    expect(importedPub.type).toBe('public');

    // Verify raw primitive round-trip matches DER unwrap
    const seed = unwrapEd25519SeedFromPkcs8Der(pkcs8Der);
    const pub = unwrapEd25519PublicKeyFromSpkiDer(spkiDer);
    expect(bytesToHex(ed25519GetPublicKey(seed))).toBe(bytesToHex(pub));
    const rawMsg = utf8ToBytes('rfc8032-interop-check');
    const rawSig = ed25519Sign(rawMsg, seed);
    expect(ed25519Verify(rawSig, rawMsg, pub)).toBe(true);
    expect(await globalThis.crypto.subtle.verify({ name: 'Ed25519' }, importedPub, toArrayBuffer(rawSig), toArrayBuffer(rawMsg))).toBe(true);

    const challenge2 = subtleSvc.createChallenge('room_445566');
    const signedOnLan = await pureJsSvc.signChallenge(lanIdentity, challenge2);
    const verifyBySubtle = await subtleSvc.verifyChallengeSignatureDetailed(signedOnLan, challenge2.nonce);
    expect(verifyBySubtle.valid).toBe(true);
    expect(verifyBySubtle.cryptoKind).toBe('Ed25519');
  });

  it('rejects malformed public keys in both identityCrypto and OwnerReturnVerifier', async () => {
    const forgedPubBytes = new Uint8Array(40).fill(0x42);
    const forgedPubB64 = bytesToBase64Url(forgedPubBytes);
    const forgedUid = derivePublicPlayerIdSync(forgedPubBytes);
    const nonce = `room_sec:owner-return:2:peer-evil:${Date.now()}:${'a'.repeat(64)}`;
    const forgedSigB64 = bytesToBase64Url(new Uint8Array(64));
    const forgedResp = {
      proof: {
        publicPlayerId: forgedUid,
        displayName: 'ForgedLanAttacker',
        algorithm: 'Ed25519' as const,
        publicKeyB64: forgedPubB64,
      },
      nonce,
      signatureB64: forgedSigB64,
    };

    const verifyRes = await verifyIdentityChallengeDetailed(forgedResp, nonce, null);
    expect(verifyRes.valid).toBe(false);
    expect(verifyRes.reason).toBe('VERIFICATION_ERROR');

    const svc = new IdentityService({ storage: new MemoryStorage(), subtle: null });
    const ownerReturnOk = await verifyClaimOwnerProof(svc, forgedUid, 'peer-evil', 3, forgedResp, {
      currentRoomId: 'room_sec',
    });
    expect(ownerReturnOk).toBe(false);
  });

  it('reports unavailable drivers independently of crypto.subtle and keeps the lobby usable', async () => {
    const origCrypto = globalThis.crypto;
    const loaderSpy = vi.fn(async () => null);

    Object.defineProperty(globalThis, 'crypto', {
      value: { getRandomValues: origCrypto.getRandomValues.bind(origCrypto), subtle: undefined },
      configurable: true,
    });
    try {
      const transport = new WebRtcRoomTransport({ roomCode: '123456', iceServers: [], strategyLoader: loaderSpy });
      await expect(transport.connect()).rejects.toThrow('No WebRTC signaling strategy');
      expect(transport.activeStrategies).toEqual([]);
      expect(loaderSpy.mock.calls).toEqual([['mqtt'], ['nostr']]);
      await transport.close();

      const lobby = new WebRtcLobbyDirectory({ mqttRelayUrls: [] });
      await expect(lobby.start()).resolves.toBeUndefined();
      expect(loaderSpy).toHaveBeenCalledTimes(2);
      await lobby.stop();
    } finally {
      Object.defineProperty(globalThis, 'crypto', { value: origCrypto, configurable: true });
    }
  });
});

// ============================================================================
// [P0-3] Live 4-Channel Gameplay Sync (MultiplayerSessionBridge)
// ============================================================================

describe('P0-3: MultiplayerSessionBridge Live 4-Channel Gameplay Sync', () => {
  it('syncs WorldFrame, MatchTick, FireShot (echo-excluded), HitReport (idempotent dedup), and RestingShots, and cleanly unbinds on leave', async () => {
    const MockBc = createMockBroadcastChannelHub();
    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await hostIdSvc.createIdentity('HostSim');
    const clientIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await clientIdSvc.createIdentity('ClientSim');

    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-bridge-p03',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });
    const clientMgr = new UnifiedMultiplayerManager({
      identityService: clientIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-bridge-p03',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });

    const hostSession = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      reportPhysicsErrorsToStore: false,
      initialArenaId: 'rmul2027_3v3',
      initialRobotId: 3,
      initialCameraMode: 1,
    });
    const clientSession = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      reportPhysicsErrorsToStore: false,
      initialArenaId: 'rmul2027_3v3',
      initialRobotId: 103,
      initialCameraMode: 1,
    });

    await hostSession.startArena('rmul2027_3v3', 'default_studio', 'wheel_leg', 3, 1);
    await clientSession.startArena('rmul2027_3v3', 'default_studio', 'wheel_leg', 103, 1);

    const hostBridge = new MultiplayerSessionBridge(hostMgr, hostSession, {
      enableFallbackTimer: false,
    });
    const clientBridge = new MultiplayerSessionBridge(clientMgr, clientSession, {
      enableFallbackTimer: false,
    });
    hostBridge.start();
    clientBridge.start();

    await hostMgr.hostRoom({
      roomName: 'Live 4Ch Arena',
      arenaId: 'rmul2027_3v3',
      venueId: 'default_studio',
      roomCode: '747474',
      broadcastInLobby: false,
    });
    await clientMgr.joinRoomByCode('747474');
    await new Promise((r) => setTimeout(r, 80));
    expect(clientMgr.selectSeat(103, 0, 'wheel_leg').ok).toBe(true);
    await new Promise((r) => setTimeout(r, 40));

    expect(hostBridge.isBound()).toBe(true);
    expect(clientBridge.isBound()).toBe(true);

    // 1. Host drives robot #3 forward & updates referee gold -> broadcasts WorldFrame + MatchTick
    hostSession.pushInput({
      moveForward: 1,
      moveRight: 0,
      gimbalYawDeltaRad: 0.2,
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
    hostSession.stepFrame(0.05);
    hostSession.applyRefereeCommand('start-match');
    hostBridge.pumpNow(Date.now(), true);

    // Client also sends its own robot #103 pose & moves it locally
    const clientStartPos = { ...clientSession.getPhysicsBridge().getRobotState(103)!.position };
    clientSession.pushInput({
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
    clientSession.stepFrame(0.05);
    clientBridge.pumpNow(Date.now(), true);
    await new Promise((r) => setTimeout(r, 50));

    // Step client once more so remoteMotionProvider applies Host's robot #3 WITHOUT clobbering client's local #103
    clientSession.stepFrame(0.016);
    const clientRobot3 = clientSession.getPhysicsBridge().getRobotState(3);
    const clientRobot103 = clientSession.getPhysicsBridge().getRobotState(103);
    expect(clientRobot3).not.toBeNull();
    expect(clientSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)?.isOnline).toBe(true);
    expect(clientSession.getLatestMatchSnapshot().stage).toBe(hostSession.getLatestMatchSnapshot().stage);
    expect(clientRobot103).not.toBeNull();
    expect(
      Math.hypot(clientRobot103!.position.x - clientStartPos.x, clientRobot103!.position.y - clientStartPos.y),
    ).toBeGreaterThan(0.001);

    // 2. FireShot sync (echo-excluded): Client fires -> Host receives 1 projectile, Client keeps ONLY its 1 projectile
    clientSession.getBallisticsEngine().clear();
    hostSession.getBallisticsEngine().clear();
    clientSession.pushInput({
      moveForward: 0,
      moveRight: 0,
      gimbalYawDeltaRad: 0,
      gimbalPitchDeltaRad: 0,
      firePrimary: true,
      fireSecondary: false,
      spinTop: false,
      jump: false,
      crouchOrFold: false,
      boostCap: false,
      cameraMode: 1,
      freeFlyUp: 0,
      freeFlyFast: false,
    });
    clientSession.stepFrame(0.016);
    await new Promise((r) => setTimeout(r, 40));

    expect(clientSession.getBallisticsEngine().activeProjectiles).toHaveLength(1);
    expect(hostSession.getBallisticsEngine().activeProjectiles).toHaveLength(1);
    expect(hostSession.getBallisticsEngine().activeProjectiles[0].shooterId).toBe(103);

    // 3. HitReport idempotent deduplication by (attackerId, shotId)
    hostSession.setRemotePlayerOnline(103, true, 'wheel_leg');
    const hpBefore = hostSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!.hp;
    const hostPeerId = clientMgr.getHostMigrationSnapshot().actingHostPeerId!;
    // Register shot 9001 via legitimate FireShot (aimed upward so only HitReport applies damage)
    clientMgr.sendEnvelope(
      {
        fireShot: {
          shotId: 9001,
          shooterId: 103,
          muzzlePos: { x: 0, y: 0, z: 2.0 },
          muzzleVel: { x: 0, y: 0, z: 20 },
          ammoType: AmmoType.AMMO_17MM,
        },
      },
      hostPeerId,
    );
    await new Promise((r) => setTimeout(r, 30));
    const hitPayload = {
      hitReport: {
        shotId: 9001,
        attackerId: 103,
        targetType: HitTargetType.HIT_TARGET_ARMOR,
        victimId: 3,
        armorId: 0,
        impactSpeed: 22,
        hitPosXMm: 70,
        hitPosYMm: 60,
        ammoType: AmmoType.AMMO_17MM,
      },
    };
    clientMgr.sendEnvelope(hitPayload, hostPeerId);
    clientMgr.sendEnvelope(hitPayload, hostPeerId); // Duplicate replay with identical (attackerId, shotId)!
    await new Promise((r) => setTimeout(r, 50));

    const hpAfter = hostSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!.hp;
    expect(hpBefore - hpAfter).toBe(20); // 2027 17mm damage = 20 HP, applied ONCE, not twice!

    // 4. RestingShots deduplication
    hostSession.getBallisticsEngine().clear();
    const restingPayload = {
      restingShots: {
        contacts: [{
          shooterId: 103, shotId: 501, position: { x: 0.5, y: 0.5, z: 0.02125 },
          firedAtMs: Date.now(), ammoType: AmmoType.AMMO_42MM,
        }],
        mapId: 1,
      },
    };
    clientMgr.sendEnvelope(restingPayload);
    clientMgr.sendEnvelope(restingPayload); // Duplicate replay!
    await new Promise((r) => setTimeout(r, 40));
    const restingOnHost = hostSession.getBallisticsEngine().activeProjectiles.filter((p) => p.isResting);
    expect(restingOnHost).toHaveLength(1);
    expect(restingOnHost[0].ammoType).toBe('42mm');
    expect(hostSession.getBallisticsEngine().getRenderProjectiles()[0]).toMatchObject({
      caliberMm: 42, luminous: false, isResting: true,
    });

    // 5. Clean unbind on leaveRoom
    await clientMgr.leaveRoom();
    expect(clientBridge.isBound()).toBe(false);
    expect(clientSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)?.isOnline).toBe(false);

    hostBridge.stop();
    clientBridge.stop();
    hostSession.dispose();
    clientSession.dispose();
    await clientMgr.dispose();
    await hostMgr.dispose();
  });
});

// ============================================================================
// [P1-1] Ch1 vs Ch3 Join Race Fix
// ============================================================================

describe('P1-1: Ch1 vs Ch3 Join Race Resilience', () => {
  it('binds actingHostPeerId on Ch3 upon HelloResp BEFORE host_checkpoint/roomMeta even when Ch1 is completely dropped', async () => {
    type Receiver = (data: unknown, peerId: string) => void;
    const endpoints = new Map<string, { receivers: Map<string, Receiver>; joins: Array<(p: string) => void> }>();

    const makeDropCh1Loader = (selfId: string) => async (kind: 'mqtt' | 'nostr') => {
      if (kind !== 'mqtt') return null;
      return {
        kind,
        selfId,
        joinRoom: () => {
          const ep = { receivers: new Map<string, Receiver>(), joins: [] as Array<(p: string) => void> };
          endpoints.set(selfId, ep);
          return {
            makeAction: (ns: string) => {
              const send = async (data: unknown, target?: string | string[] | null) => {
                // Simulate 100% packet loss on unreliable Ch1!
                if (ns === 'ch1-state') return [];
                queueMicrotask(() => {
                  for (const [id, other] of endpoints.entries()) {
                    if (id === selfId) continue;
                    if (typeof target === 'string' && id !== target) continue;
                    other.receivers.get(ns)?.(data, selfId);
                  }
                });
                return [];
              };
              return [send, (cb: Receiver) => ep.receivers.set(ns, cb), () => {}];
            },
            onPeerJoin: (cb: (p: string) => void) => {
              ep.joins.push(cb);
              queueMicrotask(() => {
                for (const [id, other] of endpoints.entries()) {
                  if (id === selfId) continue;
                  cb(id);
                  for (const ocb of other.joins) ocb(selfId);
                }
              });
            },
            onPeerLeave: () => {},
            getPeers: () => ({}),
            leave: async () => {
              endpoints.delete(selfId);
            },
          } as unknown as import('trystero').Room;
        },
      };
    };

    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await hostIdSvc.createIdentity('Ch3Host');
    const guestIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await guestIdSvc.createIdentity('Ch3Guest');

    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: makeDropCh1Loader('peer-ch3-host'),
      hostMigrationConfig: { enableTimers: false },
    });
    const guestMgr = new UnifiedMultiplayerManager({
      identityService: guestIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: makeDropCh1Loader('peer-ch3-guest'),
      hostMigrationConfig: { enableTimers: false },
    });

    await hostMgr.hostRoom({
      roomName: 'Ch3 Ordered Room',
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
      format: '7V7',
      roomCode: '919191',
      password: 'pw',
      broadcastInLobby: false,
      rules: { followHostRobotParams: true },
      robotParameters: { directControlMoveSpeedMps: 4.7 },
    });
    await guestMgr.joinRoomByCode('919191', { password: 'pw' });
    await new Promise((r) => setTimeout(r, 80));

    const snap = guestMgr.getSnapshot();
    expect(snap.hostMigration.actingHostPeerId).toBe('peer-ch3-host');
    expect(snap.roomName).toBe('Ch3 Ordered Room');
    expect(snap.arenaId).toBe('rmuc2027_7v7');
    expect(snap.hasPassword).toBe(true);
    expect(snap.robotParameters?.directControlMoveSpeedMps).toBe(4.7);
    expect(guestMgr.getHostMigrationController().getLatestCheckpoint()).not.toBeNull();

    await guestMgr.dispose();
    await hostMgr.dispose();
  });
});

// ============================================================================
// [P1-2 & P1-3] Room Management Actions, Seat Gate, RelayPool, Store Sync & Version Errors
// ============================================================================

describe('P1-2 & P1-3: Room Commands, Admin/TransferHost, RelayPool, Store Sync & Bidirectional Version Codes', () => {
  it('announces permanent transfer once per role and prevents a refreshed former owner reclaiming it', async () => {
    const hub = createMockBroadcastChannelHub();
    const clients: UnifiedMultiplayerManager[] = [];
    async function client(name: string, identityService = new IdentityService({ storage: new MemoryStorage() })) {
      if (!identityService.getIdentity()) await identityService.createIdentity(name);
      const manager = new UnifiedMultiplayerManager({
        identityService, localEngineClient: new LocalEngineClient(), webrtcStrategyLoader: blockedWebRtcLoader,
        enableBroadcastChannel: true, BroadcastChannelImpl: hub, hostMigrationConfig: { enableTimers: false },
      });
      clients.push(manager);
      const messages: string[] = [];
      manager.onHostMigrationEvent((event) => {
        const toast = formatHostMigrationToastZh(event, manager.getSnapshot().members, { selfPeerId: manager.getSelfPeerId() });
        if (toast) messages.push(toast.message);
      });
      return { manager, identityService, messages };
    }
    const roomCode = '567812';
    try {
      const first = await client('First');
      const second = await client('Second');
      const third = await client('Third');
      await first.manager.hostRoom({ roomName: 'Host', roomCode, arenaId: 'rmuc2027_7v7', venueId: 'default_studio', broadcastInLobby: false });
      await second.manager.joinRoomByCode(roomCode);
      await third.manager.joinRoomByCode(roomCode);
      await vi.waitFor(() => expect(first.manager.getSnapshot().members.filter((m) => m.isVerifiedIdentity)).toHaveLength(3));
      const target = second.manager.getSelfPeerId();
      const ownerId = second.identityService.getIdentity()!.publicPlayerId;
      expect(first.manager.setMemberAdmin(target, true)).toBe(true);
      expect(second.manager.transferHost(third.manager.getSelfPeerId())).toBe(false);
      expect(first.manager.transferHost(first.manager.getSelfPeerId())).toBe(false);
      expect(first.manager.transferHost(target)).toBe(true);
      await vi.waitFor(() => {
        for (const manager of clients) {
          expect(manager.getHostMigrationSnapshot()).toMatchObject({
            originalHostPublicId: ownerId, originalHostPeerId: target, actingHostPeerId: target,
            authorityEpoch: 2, status: 'normal',
          });
          expect(manager.getSnapshot().members.filter((m) => m.isOriginalOwner).map((m) => m.peerId)).toEqual([target]);
          expect(manager.getSnapshot().members.find((m) => m.peerId === first.manager.getSelfPeerId()))
            .toMatchObject({ isOwner: false, isAdmin: true, isOriginalOwner: false });
        }
      });
      expect(first.messages).toEqual(['已将房主权限移交至 Second']);
      expect(second.messages).toEqual(['你已接任房主']);
      expect(third.messages).toEqual(['Second 已接任房主']);
      await first.manager.leaveRoom();
      const rejoined = await client('First', first.identityService);
      await rejoined.manager.joinRoomByCode(roomCode);
      await vi.waitFor(() => expect(rejoined.manager.getHostMigrationSnapshot().originalHostPublicId).toBe(ownerId));
      expect(rejoined.manager.getHostMigrationController().isLocalOriginalOwner()).toBe(false);
      expect(rejoined.manager.getSnapshot().isHost).toBe(false);
      expect(second.manager.getSnapshot().isHost).toBe(true);
      expect(rejoined.messages).toEqual([]);
    } finally {
      for (const manager of clients.reverse()) await manager.dispose();
    }
  });

  it('supports setReady, seatEligibility gate, setMemberAdmin, admin kickMember, and transferHost end-to-end', async () => {
    const MockBc = createMockBroadcastChannelHub();
    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const hostId = await hostIdSvc.createIdentity('RoomOwner');
    const adminIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const adminId = await adminIdSvc.createIdentity('RoomAdmin');
    const memberIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const memberId = await memberIdSvc.createIdentity('RoomGuest');

    const makeMgr = (idSvc: IdentityService) =>
      new UnifiedMultiplayerManager({
        identityService: idSvc,
        localEngineClient: new LocalEngineClient(),
        webrtcStrategyLoader: blockedWebRtcLoader,
        enableBroadcastChannel: true,
        broadcastChannelName: 'simmaster-test-room-cmds',
        BroadcastChannelImpl: MockBc,
        hostMigrationConfig: { enableTimers: false },
      });

    const hostMgr = makeMgr(hostIdSvc);
    const adminMgr = makeMgr(adminIdSvc);
    const memberMgr = makeMgr(memberIdSvc);

    await hostMgr.hostRoom({
      roomName: 'Cmd Test Room',
      arenaId: 'rmul2027_3v3',
      venueId: 'default_studio',
      roomCode: '606060',
      broadcastInLobby: false,
      rules: { allowDirectControl: false },
    });
    await adminMgr.joinRoomByCode('606060');
    await memberMgr.joinRoomByCode('606060');
    await new Promise((r) => setTimeout(r, 90));

    // Seat eligibility gate rejects web-only combat seat when allowDirectControl === false
    const blockedSeat = memberMgr.selectSeat(103, 0);
    expect(blockedSeat.ok).toBe(false);
    expect(blockedSeat.reason).toBeTruthy();

    // Host re-enables direct control -> member can take seat #103 and toggle ready
    hostMgr.applyLobbyRules({ allowDirectControl: true });
    await new Promise((r) => setTimeout(r, 40));
    expect(memberMgr.selectSeat(103, 0).ok).toBe(true);
    expect(memberMgr.setReady(true)).toBe(true);
    await new Promise((r) => setTimeout(r, 50));

    const memberOnHost = hostMgr.getSnapshot().members.find((m) => m.publicPlayerId === memberId.publicPlayerId);
    expect(memberOnHost?.robotId).toBe(103);
    expect(memberOnHost?.isReady).toBe(true);

    // Host grants admin to adminMgr -> adminMgr kicks memberMgr via Ch3 RoomCommand.KICK_MEMBER!
    const adminPeerId = hostMgr.getSnapshot().members.find((m) => m.publicPlayerId === adminId.publicPlayerId)!.peerId;
    bindMultiplayerStoreSync(adminMgr);
    const selfNotice = () => useAppStore.getState().toastNotifications
      .filter((toast) => toast.dedupeKey === 'room:self-admin').map((toast) => toast.message);
    expect(selfNotice()).toEqual([]);
    expect(hostMgr.setMemberAdmin(memberOnHost!.peerId, true)).toBe(true);
    await vi.waitFor(() => expect(adminMgr.getSnapshot().members.find((m) => m.peerId === memberOnHost!.peerId)?.isAdmin).toBe(true));
    expect(selfNotice()).toEqual([]);
    expect(hostMgr.setMemberAdmin(adminPeerId, true)).toBe(true);
    await vi.waitFor(() => expect(selfNotice()).toEqual(['房主已将你设为管理员']));
    expect(hostMgr.revokeAllAdmins()).toBe(true);
    await vi.waitFor(() => expect(selfNotice()).toEqual(['你的管理员权限已被撤销']));
    expect(hostMgr.setMemberAdmin(adminPeerId, true)).toBe(true);
    await vi.waitFor(() => expect(selfNotice()).toEqual(['房主已将你设为管理员']));
    expect(hostMgr.setMemberAdmin(adminPeerId, false)).toBe(true);
    await vi.waitFor(() => expect(selfNotice()).toEqual(['你的管理员权限已被撤销']));
    expect(hostMgr.setMemberAdmin(adminPeerId, true)).toBe(true);
    await new Promise((r) => setTimeout(r, 50));

    expect(adminMgr.getSnapshot().members.find((m) => m.publicPlayerId === adminId.publicPlayerId)?.isAdmin).toBe(true);

    // Admin kicks regular member (allowed)
    const memberPeerId = memberOnHost!.peerId;
    expect(adminMgr.kickMember(memberPeerId)).toBe(true);
    await new Promise((r) => setTimeout(r, 60));

    expect(memberMgr.getSnapshot().status).toBe('idle');
    expect(memberMgr.getSnapshot().lastError).toBe('MEMBERSHIP_ENDED_KICKED');

    // Host transfers ownership to adminMgr -> adminMgr becomes new host at epoch 2!
    useAppStore.setState({ toastNotifications: [] });
    expect(hostMgr.transferHost(adminPeerId)).toBe(true);
    await new Promise((r) => setTimeout(r, 70));

    expect(adminMgr.getSnapshot().isHost).toBe(true);
    expect(selfNotice()).toEqual([]);
    expect(hostMgr.getSnapshot().isHost).toBe(false);
    expect(adminMgr.getHostMigrationSnapshot().authorityEpoch).toBe(2);
    expect(adminMgr.getSnapshot().members.find((m) => m.publicPlayerId === hostId.publicPlayerId)?.isOwner).toBe(false);

    await memberMgr.dispose();
    await adminMgr.dispose();
    await hostMgr.dispose();
  });

  it('replaces in-memory RelayPool entries, syncs join-by-code arenaId + hasPassword + lastError toasts, and distinguishes VERSION_LOCAL_OUTDATED vs VERSION_REMOTE_OUTDATED', async () => {
    // 1. RelayPool.replaceRelays updates in-memory list immediately
    const pool = new RelayPool([], false);
    pool.replaceRelays([
      { id: 'custom-1', kind: 'mqtt', url: 'wss://relay.custom.local:8084/mqtt', enabled: true, latencyMs: 12, status: 'online' },
      { id: 'custom-2', kind: 'nostr', url: 'wss://nostr.custom.local', enabled: true, latencyMs: 20, status: 'online' },
    ]);
    expect(pool.getEnabledUrls('mqtt')).toEqual(['wss://relay.custom.local:8084/mqtt']);
    expect(pool.getEnabledUrls('nostr')).toEqual(['wss://nostr.custom.local']);

    // 2. Bidirectional version mismatch classification
    const hostOutdatedReq = validateHelloReq({ appVersion: '0.14.0' });
    expect(hostOutdatedReq.ok).toBe(false);
    expect(hostOutdatedReq.rejectCode).toBe(HelloRejectCode.APP_VERSION_MISMATCH);
    expect(hostOutdatedReq.errorCode).toBe('VERSION_LOCAL_OUTDATED');

    const peerOutdatedReq = validateHelloReq({ appVersion: '0.12.0' });
    expect(peerOutdatedReq.ok).toBe(false);
    expect(peerOutdatedReq.errorCode).toBe('VERSION_REMOTE_OUTDATED');

    const localOutdatedResp = validateHelloResp({ accepted: false, serverAppVersion: '0.14.0', rejectCode: HelloRejectCode.APP_VERSION_MISMATCH });
    expect(localOutdatedResp.ok).toBe(false);
    expect(localOutdatedResp.errorCode).toBe('VERSION_LOCAL_OUTDATED');
    expect(formatMultiplayerErrorToast(localOutdatedResp.reason!).message).toContain('本地客户端版本过低');

    const remoteOutdatedResp = validateHelloResp({ accepted: false, serverAppVersion: '0.12.0', rejectCode: HelloRejectCode.APP_VERSION_MISMATCH });
    expect(remoteOutdatedResp.ok).toBe(false);
    expect(remoteOutdatedResp.errorCode).toBe('VERSION_REMOTE_OUTDATED');
    expect(formatMultiplayerErrorToast(remoteOutdatedResp.reason!).message).toContain('对方客户端版本过低');

    // 3. bindMultiplayerStoreSync updates store.arenaId, invokes switchArenaPreview, preserves hasPassword, and pushes error toast
    const MockBc = createMockBroadcastChannelHub();
    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await hostIdSvc.createIdentity('SyncHost');
    const guestIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await guestIdSvc.createIdentity('SyncGuest');

    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-store-sync',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });
    const guestMgr = new UnifiedMultiplayerManager({
      identityService: guestIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-store-sync',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });

    const previewCalls: string[] = [];
    useAppStore.getState().setArenaId('lab_flat');
    bindMultiplayerStoreSync(guestMgr, async (a, v) => {
      previewCalls.push(`${a}:${v}`);
    });

    await hostMgr.hostRoom({
      roomName: 'Password 7V7',
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
      format: '7V7',
      roomCode: '505050',
      password: 'topsecret',
      broadcastInLobby: false,
    });
    await guestMgr.joinRoomByCode('505050', { password: 'topsecret' });
    await new Promise((r) => setTimeout(r, 80));

    expect(useAppStore.getState().arenaId).toBe('rmuc2027_7v7');
    expect(useAppStore.getState().currentRoom?.hasPassword).toBe(true);
    expect(previewCalls.some((c) => c.startsWith('rmuc2027_7v7:'))).toBe(true);

    // Explicit membership loss must stay visible until acknowledged, without a duplicate toast.
    const toastsBefore = useAppStore.getState().toastNotifications.length;
    const guestPeerId = hostMgr.getSnapshot().members.find((m) => !m.isOwner)!.peerId;
    hostMgr.kickPeer(guestPeerId);
    await new Promise((r) => setTimeout(r, 60));

    expect(useAppStore.getState().roomConnectionNotice).toEqual({ blocking: true, reason: 'kicked' });
    expect(useAppStore.getState().toastNotifications.length).toBe(toastsBefore);

    await guestMgr.dispose();
    await hostMgr.dispose();
    void encodeEnvelope;
  });
});

// ============================================================================
// [Part A] Multiplayer Seat + Remote Profile Hot-Swap + Topology Sync + Zh Toasts
// ============================================================================

describe('Part A: Seat Sync, Remote Profile Hot-Swap, Topology & Non-Wiping Mid-Arena Switches', () => {
  it('hot-swaps Guest Red 3 from wheel_leg to tunnel_sentry in-place on Host (zero wheel_leg joint leak) and syncs slotVehicles in RoomMeta', async () => {
    const MockBc = createMockBroadcastChannelHub();
    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await hostIdSvc.createIdentity('HotSwapHost');
    const guestIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const guestId = await guestIdSvc.createIdentity('HotSwapGuest');

    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-hotswap-a',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });
    const guestMgr = new UnifiedMultiplayerManager({
      identityService: guestIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-hotswap-a',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });

    const receivedRoomMetasOnGuest: RoomMetaMsg[] = [];
    guestMgr.onEnvelope((_p, _ch, env) => {
      if (env.roomMeta) receivedRoomMetasOnGuest.push(env.roomMeta);
    });

    const hostSession = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      reportPhysicsErrorsToStore: false,
      initialArenaId: 'rmul2027_3v3',
      initialRobotId: 0,
      initialCameraMode: 3,
    });
    const guestSession = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      reportPhysicsErrorsToStore: false,
      initialArenaId: 'rmul2027_3v3',
      initialRobotId: 0,
      initialCameraMode: 3,
    });
    await hostSession.startArena('rmul2027_3v3', 'default_studio', 'wheel_leg', 0, 3);
    await guestSession.startArena('rmul2027_3v3', 'default_studio', 'wheel_leg', 0, 3);

    const hostBridge = new MultiplayerSessionBridge(hostMgr, hostSession, { enableFallbackTimer: false });
    const guestBridge = new MultiplayerSessionBridge(guestMgr, guestSession, { enableFallbackTimer: false });
    hostBridge.start();
    guestBridge.start();

    // Host opens room explicitly as Spectator (role: 1, robotId: 0) -> MUST NOT hardcode robotId: 3!
    await hostMgr.hostRoom({
      roomName: 'HotSwap Arena',
      arenaId: 'rmul2027_3v3',
      venueId: 'default_studio',
      roomCode: '818181',
      broadcastInLobby: false,
      role: 1,
      robotId: 0,
      profileId: 'wheel_leg',
    });
    expect(hostMgr.getSnapshot().members[0]?.role).toBe(1);
    expect(hostMgr.getSnapshot().members[0]?.robotId).toBe(0);

    await guestMgr.joinRoomByCode('818181');
    await new Promise((r) => setTimeout(r, 80));

    // 1. Guest logs into Red 3 as wheel_leg and moves slightly away from spawn
    expect(guestMgr.selectSeat(3, 0, 'wheel_leg').ok).toBe(true);
    await guestSession.setLocalPlayerSeat(3, 'wheel_leg', 1);
    guestSession.getPhysicsBridge().getFallbackWorld().setRobotPoseDirect(
      3,
      { x: 1.75, y: -0.95, z: 0.2 },
      { x: 0, y: 0, z: 0, w: 1 },
    );
    guestBridge.pumpNow(Date.now(), true);
    await new Promise((r) => setTimeout(r, 60));

    hostSession.stepFrame(0.016);
    const hostRed3Initial = hostSession.getLatestRenderFrame().robots.find((r) => r.robotId === 3);
    expect(hostRed3Initial).toBeDefined();
    expect(hostRed3Initial?.profileId).toBe('wheel_leg');
    expect(hostRed3Initial?.position.x).toBeCloseTo(1.75, 2);
    expect('left_hip_joint' in (hostRed3Initial?.joints ?? {})).toBe(true);
    expect(receivedRoomMetasOnGuest.some((m) => m.simConfig?.slotVehicles?.['3'] === 'wheel_leg')).toBe(true);

    // 2. Guest hot-swaps Red 3 from wheel_leg -> tunnel_sentry!
    receivedRoomMetasOnGuest.length = 0;
    expect(guestMgr.selectVehicle('tunnel_sentry', 3)).toBe(true);
    await guestSession.setLocalPlayerSeat(3, 'tunnel_sentry', 1);
    guestSession.stepFrame(0.016);
    guestBridge.pumpNow(Date.now() + 50, true);
    await new Promise((r) => setTimeout(r, 70));

    hostSession.stepFrame(0.016);
    const hostRed3Swapped = hostSession.getLatestRenderFrame().robots.find((r) => r.robotId === 3);
    expect(hostRed3Swapped).toBeDefined();
    expect(hostRed3Swapped?.profileId).toBe('tunnel_sentry');
    // Position preserved in-place (NOT teleported back to default Red 3 spawn x=4.35)
    expect(hostRed3Swapped!.position.x).toBeCloseTo(1.75, 1);
    // Clean tunnel_sentry joints & ZERO wheel_leg joint leak!
    expect(hostRed3Swapped!.joints).toHaveProperty('yaw1_joint');
    expect(hostRed3Swapped!.joints).toHaveProperty('pitch1_joint');
    expect(hostRed3Swapped!.joints).toHaveProperty('uwb_joint');
    expect(hostRed3Swapped!.joints).not.toHaveProperty('left_hip_joint');
    expect(hostRed3Swapped!.joints).not.toHaveProperty('left_knee_joint');
    expect(hostRed3Swapped!.joints).not.toHaveProperty('right_hip_joint');
    expect(hostRed3Swapped!.joints).not.toHaveProperty('gimbal_yaw_joint');
    expect(hostRed3Swapped!.joints).not.toHaveProperty('gimbal_pitch_joint');

    // Host broadcasts updated slotVehicles in RoomMeta & updates member profileId!
    const hostGuestMember = hostMgr.getSnapshot().members.find((m) => m.publicPlayerId === guestId.publicPlayerId);
    expect(hostGuestMember?.profileId).toBe('tunnel_sentry');
    expect(
      receivedRoomMetasOnGuest.some((m) => m.simConfig?.slotVehicles?.['3'] === 'tunnel_sentry'),
    ).toBe(true);
    expect(
      guestMgr.getSnapshot().members.find((m) => m.publicPlayerId === guestId.publicPlayerId)?.profileId,
    ).toBe('tunnel_sentry');

    // 3. Reverse direction: Host enters Blue 3 as wheel_leg, then hot-swaps to tunnel_sentry -> Guest hot-swaps too (even with MatchTick!)
    expect(hostMgr.selectSeat(103, 0, 'wheel_leg').ok).toBe(true);
    await hostSession.setLocalPlayerSeat(103, 'wheel_leg', 1);
    hostBridge.pumpNow(Date.now() + 100, true);
    await new Promise((r) => setTimeout(r, 60));
    guestSession.stepFrame(0.016);
    expect(guestSession.getLatestRenderFrame().robots.find((r) => r.robotId === 103)?.profileId).toBe('wheel_leg');

    expect(hostMgr.selectVehicle('tunnel_sentry', 103)).toBe(true);
    await hostSession.setLocalPlayerSeat(103, 'tunnel_sentry', 1);
    hostSession.stepFrame(0.016);
    hostBridge.pumpNow(Date.now() + 200, true);
    await new Promise((r) => setTimeout(r, 70));
    guestSession.stepFrame(0.016);

    const guestBlue3Swapped = guestSession.getLatestRenderFrame().robots.find((r) => r.robotId === 103);
    expect(guestBlue3Swapped?.profileId).toBe('tunnel_sentry');
    expect(guestBlue3Swapped?.joints).toHaveProperty('yaw1_joint');
    expect(guestBlue3Swapped?.joints).not.toHaveProperty('left_hip_joint');

    expect(guestMgr.selectSeat(0, 1).ok).toBe(true);
    await new Promise((r) => setTimeout(r, 70));
    expect(hostMgr.getSeatProfile(3)).toBe('tunnel_sentry');
    expect(guestMgr.selectVehicle('wheel_leg', 3)).toBe(false);
    expect(guestMgr.selectSeat(3, 0, 'wheel_leg').ok).toBe(true);
    await new Promise((r) => setTimeout(r, 70));
    for (const manager of [hostMgr, guestMgr]) {
      expect(manager.getSnapshot().members.find((m) => m.robotId === 3)?.profileId).toBe('tunnel_sentry');
    }

    hostBridge.stop();
    guestBridge.stop();
    hostSession.dispose();
    guestSession.dispose();
    await guestMgr.dispose();
    await hostMgr.dispose();
  });

  it('syncs Host & Guest seats immediately to meshTopologyAdapter (红3 instead of stuck 观战) and cleans up ghost remote robots on logout', async () => {
    const MockBc = createMockBroadcastChannelHub();
    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const hostId = await hostIdSvc.createIdentity('TopoHost');
    const guestIdSvc = new IdentityService({ storage: new MemoryStorage() });
    const guestId = await guestIdSvc.createIdentity('TopoGuest');

    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-topo-seat',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });
    const guestMgr = new UnifiedMultiplayerManager({
      identityService: guestIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-topo-seat',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });

    const hostSession = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      reportPhysicsErrorsToStore: false,
      initialArenaId: 'rmul2027_3v3',
      initialRobotId: 0,
      initialCameraMode: 3,
    });
    const guestSession = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      reportPhysicsErrorsToStore: false,
      initialArenaId: 'rmul2027_3v3',
      initialRobotId: 0,
      initialCameraMode: 3,
    });
    await hostSession.startArena('rmul2027_3v3', 'default_studio', 'wheel_leg', 0, 3);
    await guestSession.startArena('rmul2027_3v3', 'default_studio', 'wheel_leg', 0, 3);

    const hostBridge = new MultiplayerSessionBridge(hostMgr, hostSession, { enableFallbackTimer: false });
    const guestBridge = new MultiplayerSessionBridge(guestMgr, guestSession, { enableFallbackTimer: false });
    hostBridge.start();
    guestBridge.start();

    await hostMgr.hostRoom({
      roomName: 'Topology Sync Room',
      arenaId: 'rmul2027_3v3',
      venueId: 'default_studio',
      roomCode: '828282',
      broadcastInLobby: false,
      role: 1,
      robotId: 0,
    });
    await guestMgr.joinRoomByCode('828282');
    await new Promise((r) => setTimeout(r, 80));

    // Initially both are Spectator ('观战')
    const initialTopo = buildRoomTopologyModel({
      members: hostMgr.getSnapshot().members,
      selfPeerId: hostMgr.getSelfPeerId(),
    });
    expect(initialTopo.nodes.every((n) => n.seat.short === '观战')).toBe(true);

    // Guest logs into Red 3, Host logs into Blue 3 -> Topology immediately shows 红3 & 蓝3 on BOTH ends!
    expect(guestMgr.selectSeat(3, 0, 'wheel_leg').ok).toBe(true);
    await guestSession.setLocalPlayerSeat(3, 'wheel_leg', 1);
    expect(hostMgr.selectSeat(103, 0, 'tunnel_sentry').ok).toBe(true);
    await hostSession.setLocalPlayerSeat(103, 'tunnel_sentry', 1);

    guestBridge.pumpNow(Date.now(), true);
    hostBridge.pumpNow(Date.now(), true);
    await new Promise((r) => setTimeout(r, 80));

    const hostTopo = buildRoomTopologyModel({
      members: hostMgr.getSnapshot().members,
      selfPeerId: hostMgr.getSelfPeerId(),
    });
    const guestTopo = buildRoomTopologyModel({
      members: guestMgr.getSnapshot().members,
      selfPeerId: guestMgr.getSelfPeerId(),
    });
    expect(hostTopo.nodes.find((n) => n.displayName === guestId.displayName)?.seat.short).toBe('红3');
    expect(hostTopo.nodes.find((n) => n.displayName === hostId.displayName)?.seat.short).toBe('蓝3');
    expect(guestTopo.nodes.find((n) => n.displayName === guestId.displayName)?.seat.short).toBe('红3');
    expect(guestTopo.nodes.find((n) => n.displayName === hostId.displayName)?.seat.short).toBe('蓝3');

    hostSession.stepFrame(0.016);
    guestSession.stepFrame(0.016);
    expect(hostSession.getLatestRenderFrame().robots.some((r) => r.robotId === 3)).toBe(true);
    expect(guestSession.getLatestRenderFrame().robots.some((r) => r.robotId === 103)).toBe(true);

    // Guest logs out to Spectator -> Host immediately shows 观战 AND removes ghost remote robot #3!
    expect(guestMgr.selectSeat(0, 1).ok).toBe(true);
    await guestSession.setLocalPlayerSeat(0, 'wheel_leg', 3);
    await new Promise((r) => setTimeout(r, 80));

    const hostTopoAfterGuestLogout = buildRoomTopologyModel({
      members: hostMgr.getSnapshot().members,
      selfPeerId: hostMgr.getSelfPeerId(),
    });
    expect(hostTopoAfterGuestLogout.nodes.find((n) => n.displayName === guestId.displayName)?.seat.short).toBe('观战');
    expect(hostMgr.remoteSync.getLatestRobotPose(3)).toBeNull();
    expect(hostSession.getPhysicsBridge().getRobotState(3)).toBeNull();
    expect(hostSession.getLatestRenderFrame().robots.some((r) => r.robotId === 3)).toBe(false);

    // Host logs out to Spectator -> Guest immediately removes ghost remote robot #103!
    expect(hostMgr.selectSeat(0, 1).ok).toBe(true);
    await hostSession.setLocalPlayerSeat(0, 'tunnel_sentry', 3);
    await new Promise((r) => setTimeout(r, 80));

    expect(guestMgr.remoteSync.getLatestRobotPose(103)).toBeNull();
    expect(guestSession.getPhysicsBridge().getRobotState(103)).toBeNull();
    expect(guestSession.getLatestRenderFrame().robots.some((r) => r.robotId === 103)).toBe(false);

    hostBridge.stop();
    guestBridge.stop();
    hostSession.dispose();
    guestSession.dispose();
    await guestMgr.dispose();
    await hostMgr.dispose();
  });

  it('preserves remote robots in WebLocalSession when switching profile mid-arena and formats all HostMigration events into clean Chinese toasts', async () => {
    useAppStore.getState().resetStore();
    const MockBc = createMockBroadcastChannelHub();
    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await hostIdSvc.createIdentity('MidArenaHost');

    const mp = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-midarena-switch',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });

    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      reportPhysicsErrorsToStore: false,
      initialArenaId: 'rmul2027_3v3',
      initialRobotId: 3,
      initialCameraMode: 1,
    });
    await session.startArena('rmul2027_3v3', 'default_studio', 'wheel_leg', 3, 1);

    // Bring remote robot #103 online at a non-spawn position as tunnel_sentry
    session.setRemotePlayerOnline(103, true, 'tunnel_sentry');
    session.getPhysicsBridge().getFallbackWorld().setRobotPoseDirect(
      103,
      { x: -2.4, y: 1.6, z: 0.25 },
      { x: 0, y: 0, z: 0, w: 1 },
    );

    const startSoloSpy = vi.fn().mockResolvedValue(undefined);
    registerRuntimeCommands({
      session,
      assets: {} as never,
      multiplayer: mp,
      turnResolver: {} as never,
      engineBridge: {} as never,
      registerCustomPackage: () => {},
      switchArenaPreview: async () => {},
      startSoloSession: startSoloSpy,
      joinRoomByCode: async () => {},
    });

    // Host opens room from active arena with preserveArenaSession=true -> registers Red 3 (NOT Spectator!)
    const st = useAppStore.getState();
    st.setScreen('arena');
    st.setArenaId('rmul2027_3v3');
    st.setVenueId('default_studio');
    st.setSelectedTeam('red');
    st.setSelectedRobotId(3);
    st.setSelectedProfileId('wheel_leg');

    await useAppStore.getState().commands.createRoom?.({
      roomName: 'Mid-Arena Room',
      arenaId: 'rmul2027_3v3',
      venueId: 'default_studio',
      rules: { ...DEFAULT_LOBBY_RULES },
      preserveArenaSession: true,
    });
    expect(mp.getSnapshot().members[0]?.role).toBe(0);
    expect(mp.getSnapshot().members[0]?.robotId).toBe(3);
    expect(mp.getSnapshot().members[0]?.profileId).toBe('wheel_leg');

    // Switch local Red 3 profile to tunnel_sentry mid-arena via switchPlayerRobot
    await useAppStore.getState().commands.switchPlayerRobot?.({
      team: 'red',
      robotId: 3,
      profileId: 'tunnel_sentry',
      controlSource: 'direct',
    });

    // MUST NOT call startSoloSession (startArena) and MUST NOT wipe remote robot #103!
    expect(startSoloSpy).not.toHaveBeenCalled();
    expect(session.getLocalProfileId()).toBe('tunnel_sentry');
    expect(mp.getSnapshot().members[0]?.profileId).toBe('tunnel_sentry');
    const remote103 = session.getPhysicsBridge().getRobotState(103);
    expect(remote103).not.toBeNull();
    expect(remote103?.profileId).toBe('tunnel_sentry');
    expect(remote103?.position.x).toBeCloseTo(-2.4, 2);
    expect(remote103?.position.y).toBeCloseTo(1.6, 2);
    expect(session.getLatestRenderFrame().robots.some((r) => r.robotId === 103)).toBe(true);

    const commands = useAppStore.getState().commands;
    expect(mp.getSeatProfile(103)).toBe('tunnel_sentry');
    await commands.selectSeat?.(0, 1);
    await commands.selectSeat?.(7, 0);
    expect(useAppStore.getState().selectedProfileId).toBe('tunnel_sentry');
    await commands.switchPlayerRobot?.({ team: 'red', robotId: 7, profileId: 'wheel_leg', controlSource: 'direct' });
    await commands.selectSeat?.(3, 0);
    expect(session.getLocalProfileId()).toBe('tunnel_sentry');
    await commands.selectSeat?.(7, 0);
    expect(session.getPhysicsBridge().getRobotState(7)?.profileId).toBe('wheel_leg');
    expect(mp.getSeatProfile(3)).toBe('tunnel_sentry');

    // Verify formatHostMigrationToastZh formats ALL HostMigrationEvent kinds into crisp Chinese (ZERO raw English)
    const sampleMembers: RoomMemberView[] = [
      {
        peerId: 'peer-hex-abcdef1234',
        publicPlayerId: '1000-2000-3002',
        displayName: '云台手小明',
        role: 0,
        robotId: 103,
        profileId: 'wheel_leg',
        isReady: true,
        isOwner: false,
        isAdmin: true,
        isOnline: true,
        isVerifiedIdentity: true,
        connectionPath: 'lan-direct',
        rttMs: 5,
        hasLocalEngine: false,
      },
    ];
    const baseEvt: Omit<HostMigrationEvent, 'kind' | 'message'> = {
      authorityEpoch: 2,
      actingHostPeerId: 'peer-hex-abcdef1234',
      actingHostPublicId: '1000-2000-3002',
      originalHostPublicId: '1000-2000-3001',
      unreachablePeerIds: [],
      status: 'migrated',
      timestampMs: Date.now(),
    };

    const zhElection = formatHostMigrationToastZh(
      { ...baseEvt, kind: 'election-started', message: 'Host election started: original host lost' },
      sampleMembers,
    );
    expect(zhElection?.message).toBe('原房主离线，正在切换代理房主…');

    // Companion WT-45: when local peer IS already the top deterministic candidate (or sole remaining online member),
    // suppress the redundant intermediate `原房主离线，正在切换代理房主…` toast completely!
    const zhElectionSuppressedByNextCandidate = formatHostMigrationToastZh(
      { ...baseEvt, kind: 'election-started', actingHostPeerId: 'peer-old-host', actingHostPublicId: '1000-2000-3001', message: 'Host election started' },
      sampleMembers,
      { selfPeerId: 'peer-hex-abcdef1234', selfPublicId: '1000-2000-3002', nextCandidatePeerId: 'peer-hex-abcdef1234' },
    );
    expect(zhElectionSuppressedByNextCandidate).toBeNull();

    const zhElectionSuppressedSoleSurvivor = formatHostMigrationToastZh(
      { ...baseEvt, kind: 'election-started', actingHostPeerId: 'peer-old-host', actingHostPublicId: '1000-2000-3001', message: 'Host election started' },
      sampleMembers,
      { selfPeerId: 'peer-hex-abcdef1234', selfPublicId: '1000-2000-3002' },
    );
    expect(zhElectionSuppressedSoleSurvivor).toBeNull();

    // When a REMOTE peer is the top candidate, KEEP the intermediate `原房主离线，正在切换代理房主…` toast!
    const zhElectionRemoteCandidate = formatHostMigrationToastZh(
      { ...baseEvt, kind: 'election-started', actingHostPeerId: 'peer-old-host', actingHostPublicId: '1000-2000-3001', message: 'Host election started' },
      [
        ...sampleMembers,
        {
          peerId: 'peer-remote-other',
          publicPlayerId: '1000-2000-3003',
          displayName: '步兵小红',
          role: 0,
          robotId: 4,
          profileId: 'wheel_leg',
          isReady: true,
          isOwner: false,
          isAdmin: false,
          isOnline: true,
          isVerifiedIdentity: true,
          connectionPath: 'lan-direct',
          rttMs: 8,
          hasLocalEngine: false,
        },
      ],
      { selfPeerId: 'peer-hex-abcdef1234', selfPublicId: '1000-2000-3002', nextCandidatePeerId: 'peer-remote-other' },
    );
    expect(zhElectionRemoteCandidate?.message).toBe('原房主离线，正在切换代理房主…');

    // When local peer assumes acting host, show one clear self-takeover toast
    const zhMigratedSelf = formatHostMigrationToastZh(
      { ...baseEvt, kind: 'host-migrated', message: 'Full-mesh host migration: self assumed authority' },
      sampleMembers,
      { selfPeerId: 'peer-hex-abcdef1234', selfPublicId: '1000-2000-3002' },
    );
    expect(zhMigratedSelf?.message).toBe('原房主离线，你已接任代理房主');
    expect(formatHostMigrationToastZh(
      { ...baseEvt, kind: 'host-migrated', actingHostPublicId: baseEvt.originalHostPublicId, message: 'Owner reasserted' },
      sampleMembers,
      { selfPeerId: baseEvt.actingHostPeerId },
    )).toBeNull();

    const zhMigratedNamed = formatHostMigrationToastZh(
      { ...baseEvt, kind: 'host-migrated', message: 'Acting host switched to peer-hex-abcdef1234' },
      sampleMembers,
    );
    expect(zhMigratedNamed?.message).toBe('已由 云台手小明 接任代理房主');
    expect(zhMigratedNamed?.message).not.toContain('peer-hex-abcdef1234');

    const zhMigratedAnon = formatHostMigrationToastZh(
      { ...baseEvt, kind: 'host-migrated', actingHostPeerId: 'unknown-id', actingHostPublicId: null, message: 'Acting host switched' },
      sampleMembers,
    );
    expect(zhMigratedAnon?.message).toBe('代理房主已切换');

    const zhOwnerReturnOk = formatHostMigrationToastZh(
      { ...baseEvt, kind: 'owner-return-completed', message: 'Original host returned and reclaimed authority' },
      sampleMembers,
    );
    expect(zhOwnerReturnOk?.kind).toBe('success');
    expect(zhOwnerReturnOk?.message).toBe('原房主已重连并恢复房主权限');

    const proxyTransfer: HostMigrationEvent = {
      ...baseEvt, kind: 'host-transferred', previousHostPeerId: 'old', message: 'Transfer',
    };
    expect(formatHostMigrationToastZh(proxyTransfer, sampleMembers, { selfPeerId: 'old' })?.message)
      .toBe('已将代理房主权限移交至 ' + sampleMembers[0].displayName);
    expect(formatHostMigrationToastZh(proxyTransfer, sampleMembers, { selfPeerId: baseEvt.actingHostPeerId })?.message)
      .toBe('你已接任代理房主');
    expect(formatHostMigrationToastZh(proxyTransfer, sampleMembers, { selfPeerId: 'third' })?.message)
      .toBe(sampleMembers[0].displayName + ' 已接任代理房主');
    expect(formatHostMigrationToastZh({ ...baseEvt, kind: 'owner-return-started', message: 'Started' })).toBeNull();

    const zhOwnerReturnRej = formatHostMigrationToastZh(
      { ...baseEvt, kind: 'owner-return-rejected', message: 'Rejected owner return proof from peer-evil' },
      sampleMembers,
    );
    expect(zhOwnerReturnRej?.kind).toBe('warning');
    expect(zhOwnerReturnRej?.message).toBe('房主身份校验未通过，已保持当前房主');

    const zhDegraded = formatHostMigrationToastZh(
      { ...baseEvt, kind: 'degraded-partial-mesh', message: 'Degraded partial mesh detected' },
      sampleMembers,
    );
    expect(zhDegraded?.kind).toBe('warning');
    expect(zhDegraded?.message).toBe('部分成员连接不稳定，正在尝试重连');

    // Verify bindMultiplayerStoreSync pushes Chinese toast (NEVER raw English evt.message) on hostMigrationEvent
    let migrationListener: ((evt: HostMigrationEvent) => void) | null = null;
    const fakeMpForToast = {
      getSnapshot: () => ({ members: sampleMembers }),
      subscribe: () => () => {},
      onHostMigrationEvent: (cb: (evt: HostMigrationEvent) => void) => {
        migrationListener = cb;
        return () => {};
      },
    };
    bindMultiplayerStoreSync(fakeMpForToast as never);
    const toastCountBefore = useAppStore.getState().toastNotifications.length;
    migrationListener!({ ...baseEvt, kind: 'election-started', message: 'Election' });
    migrationListener!({ ...baseEvt, kind: 'host-migrated', message: 'Deputy elected' });
    expect(useAppStore.getState().toastNotifications.at(-1)?.message).toBe('已由 云台手小明 接任代理房主');
    const originalOwner = { ...baseEvt, authorityEpoch: 3, actingHostPeerId: 'owner', actingHostPublicId: baseEvt.originalHostPublicId };
    migrationListener!({
      ...originalOwner,
      kind: 'owner-return-completed',
      message: 'Original host returned and resumed authority at epoch 3',
    });
    migrationListener!({ ...originalOwner, kind: 'host-migrated', message: 'Owner reasserted' });
    const toastsAfter = useAppStore.getState().toastNotifications;
    expect(toastsAfter.length).toBe(toastCountBefore + 1);
    expect(toastsAfter[toastsAfter.length - 1].message).toBe('原房主已重连并恢复房主权限');
    expect(toastsAfter[toastsAfter.length - 1].message).not.toMatch(/[A-Za-z]{4,}/);

    // Live HostMigrationController verification:
    // 1) Sole remaining guest emits only a disconnect notice and never announces a promotion.
    const migIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await migIdSvc.createIdentity('云台手小明');
    const isolatedEvents: HostMigrationEvent[] = [];
    const { HostMigrationController } = await import('@/net/HostMigrationController');
    const soleCtrl = new HostMigrationController({
      identityService: migIdSvc,
      enableTimers: false,
      callbacks: {
        sendControlFrame: () => {},
        getLocalIdentity: () => migIdSvc.getIdentity(),
        getDirectReachablePeers: () => ({}),
        getLocalHasEngine: () => false,
        captureCheckpointState: () => ({
          matchTick: null,
          controlRemainder: { red: 0, blue: 0 },
          roomMeta: null,
          lobbyRules: {
            allowDirectControl: true, allowExtraCameras: false, allowManualSentryControl: false,
            allowRobotUpright: false, allowDebugMode: false, minimapVisibility: 1,
            allowOverheadHealthBars: false, showEnemyInfo: false, allowReturnToSpawn: false,
            followHostRobotParams: false,
          },
          robotParameters: null,
          propState: [],
          robotStates: [],
          members: sampleMembers,
        }),
        applyCheckpointState: () => {},
        onMigrationEvent: (ev) => isolatedEvents.push(ev),
      },
    });
    soleCtrl.startAsMember({
      roomId: 'room-sole',
      roomCode: '123456',
      selfPeerId: 'peer-hex-abcdef1234',
      selfPublicId: '1000-2000-3002',
      originalHostPublicId: '1000-2000-3001',
      actingHostPeerId: 'peer-old-host',
      actingHostPublicId: '1000-2000-3001',
      authorityEpoch: 1,
    });
    soleCtrl.handlePeerLeave('peer-old-host');
    expect(isolatedEvents.map((e) => e.kind)).toEqual(['degraded-partial-mesh']);
    expect(isolatedEvents[0].message).toBe('ROOM_QUORUM_LOST');
    expect(soleCtrl.isLocalActingHost()).toBe(false);
    expect(soleCtrl.isMutationFrozen()).toBe(true);
    soleCtrl.stop();

    // 2) Remote peer is higher-priority candidate (e.g. lex-smaller publicPlayerId with identical full-mesh RTT) -> emits `election-started`
    const remoteWinsEvents: HostMigrationEvent[] = [];
    const multiCtrl = new HostMigrationController({
      identityService: migIdSvc,
      enableTimers: false,
      callbacks: {
        sendControlFrame: () => {},
        getLocalIdentity: () => migIdSvc.getIdentity(),
        getDirectReachablePeers: () => ({ 'peer-better': 10 }),
        getLocalHasEngine: () => false,
        captureCheckpointState: () => ({
          matchTick: null,
          controlRemainder: { red: 0, blue: 0 },
          roomMeta: null,
          lobbyRules: {
            allowDirectControl: true, allowExtraCameras: false, allowManualSentryControl: false,
            allowRobotUpright: false, allowDebugMode: false, minimapVisibility: 1,
            allowOverheadHealthBars: false, showEnemyInfo: false, allowReturnToSpawn: false,
            followHostRobotParams: false,
          },
          robotParameters: null,
          propState: [],
          robotStates: [],
          members: [
            ...sampleMembers,
            {
              peerId: 'peer-better',
              publicPlayerId: '0000-0000-0001',
              displayName: 'Alpha',
              role: 0,
              robotId: 3,
              profileId: 'wheel_leg',
              isReady: true,
              isOwner: false,
              isAdmin: false,
              isOnline: true,
              isVerifiedIdentity: true,
              connectionPath: 'lan-direct',
              rttMs: 10,
              hasLocalEngine: true,
            },
          ],
        }),
        applyCheckpointState: () => {},
        onMigrationEvent: (ev) => remoteWinsEvents.push(ev),
      },
    });
    multiCtrl.startAsMember({
      roomId: 'room-multi',
      roomCode: '654321',
      selfPeerId: 'peer-hex-abcdef1234',
      selfPublicId: '1000-2000-3002',
      originalHostPublicId: '1000-2000-3001',
      actingHostPeerId: 'peer-old-host',
      actingHostPublicId: '1000-2000-3001',
      authorityEpoch: 1,
    });
    await multiCtrl.handleControlMessage('peer-better', {
      type: 'mesh_reachability',
      peerId: 'peer-better',
      publicPlayerId: '0000-0000-0001',
      hasLocalEngine: true,
      role: 0,
      reachablePeers: { 'peer-hex-abcdef1234': 10 },
      lastWorldSeq: 0,
      authorityEpoch: 1,
      sentAtMs: Date.now(),
    });
    multiCtrl.handlePeerLeave('peer-old-host');
    expect(remoteWinsEvents.map((e) => e.kind)).toEqual(['election-started']);
    multiCtrl.stop();

    session.dispose();
    await mp.dispose();
    useAppStore.getState().resetStore();
  });
});
