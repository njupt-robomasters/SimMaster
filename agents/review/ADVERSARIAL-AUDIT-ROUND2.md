# Adversarial Security, GPU/Memory Leak, Edge-Case & UX Copy Audit — Round 2

- **Target Repo**: `E:\rm\code\potential\SimMaster-Web`
- **Scope**: 29 audited files across Render/Viewport, Multiplayer/Auth/Backend Engine/Identity, and Newly Built UI/UX
- **Standard**: Only verified, concrete bugs, GPU/memory leaks, concurrency races, security bypasses, unwired controls, and UX/copy contradictions with exact `file:line` citations. Genuinely solid areas are marked `CLEAN`.

---

## Executive Verdict

**Verdict: FAIL (Fix Before Release)** — **4 P0** and **14 P1** verified, concrete defects remain across all three audit domains:
- **GPU/Memory**: 1 P0 async init/dispose leak (`WebGPURenderer`/`GPUDevice` + listeners), 4 P1 leaks (`UnrealBloomPass` + `OutputPass`, `Floor markings *` cloned geometries, robot sticker `atlasSlice` textures, procedural PMREM scene + `glbCache` teardown), plus 1 P1 backend-switch state drop (industrial camera stops streaming).
- **Protocol / Security / Concurrency**: 3 P0 auth/authority bypasses (unverified peer spoofing of `roomMeta`/`matchTick`/`propOverride`, cryptographic owner-return & acting-host takeover bypass via unauthenticated `host_heartbeat`/`host_claim`, and local-engine WS `ClientId` lease hijack), plus 4 P1 concurrency/DoS defects (malformed checkpoint `TypeError` crash, unguarded binary `SMIC`/`SMLD` & `net.relayFrame` injection, `McuSimulation` boot-cancel leak/UAF, unsynchronized `DisposeAsync` semaphore races).
- **UI Controls / Z-Index / ESC / Copy**: 2 completely unwired settings (`垂直同步`, `图传方向`), 1 broken Arena button (`完整设置` opens the exit-to-menu modal), 1 double `startSoloSession` race on robot login, portal z-index & ESC capture conflicts across `MeshTopologyWindow` / `HudRoomPanel` / `GlobalTopChromeView` / `PlayerSettingsPanelView` / `ArenaEscConfirmModal`, and minor `SimRender` toast jargon leaks.
- **CLEAN Areas**: 14 components/modules verified genuinely clean (listed in Section 4).

---

## 1. GPU / Memory / Listener Leaks

### [P0] GPU-1: `ThreeJsRenderBackend.init()` vs `dispose()` Race Permanently Leaks `WebGPURenderer`, `GPUDevice`, PMREM, Managers & Canvas Listeners
- **Files**:
  - `web/src/render/ThreeJsRenderBackend.ts:489-534, 1181-1226`
  - `web/src/app/ArenaViewportController.ts:210-220, 455-466`
- **Mechanism**: During rapid `WebGPU <-> WebGL2` switching or fast unmount, `ArenaViewportController.dispose()` calls `backend.dispose()` while `backend.init()` is still awaiting `tryInitWebGpu()` (`line 500`). `dispose()` sets `this.disposed = true` while `renderer`, `pmremGenerator`, `arenaManager`, and `robotManager` are still `null`. When `tryInitWebGpu()` subsequently resolves, `init()` has **no `if (this.disposed)` guard** — it assigns `this.renderer` (holding a live `GPUDevice`), attaches `webglcontextlost`/`webglcontextrestored` listeners (`lines 508-509`), allocates `ArenaSceneManager`, `RobotVisualRigManager`, `ProjectileTrailRenderer`, and PMREM targets (`lines 512-531`). When `bootBackend()` then executes `stale()` (`ArenaViewportController.ts:460`) and calls `backend.dispose()` a second time, `if (this.disposed) return;` (`line 1182`) immediately short-circuits, leaking the entire WebGPU stack and event listeners permanently.
- **Fix**: Check `if (this.disposed)` immediately after every `await` in `init()` (and inside `tryInitWebGpu()` before returning `true`), and explicitly tear down partially created resources when aborted.

### [P1] GPU-2: WebGL2 `UnrealBloomPass` (11 RenderTargets) & `OutputPass` Are Never Disposed
- **Files**: `web/src/render/ThreeJsRenderBackend.ts:668-715, 1192-1204`
- **Mechanism**: Verified against `web/node_modules/three/examples/jsm/postprocessing/EffectComposer.js:350-357`: `EffectComposer.dispose()` ONLY disposes `renderTarget1`, `renderTarget2`, and `copyPass` — it does **not** dispose added passes. Neither `initWebGl2Bloom()` (called on every MSAA toggle) nor `ThreeJsRenderBackend.dispose()` calls `dispose()` on `webglBloomPass` (`UnrealBloomPass` owns 5 horizontal + 5 vertical + 1 bright HalfFloat `WebGLRenderTarget`s, 4 `ShaderMaterial`s, and `fsQuad`) or on `outputPass` (`RawShaderMaterial` + `fsQuad`, not even stored on an instance field). Every WebGL2 MSAA toggle leaks 11 GPU render targets into the live WebGL2 context.
- **Fix**: Store `webglOutputPass`, and dispose `prevBloomPass?.dispose()` and `prevOutputPass?.dispose()` in both `initWebGl2Bloom()` and `dispose()`.

### [P1] GPU-3: Cloned `Floor markings *` `BufferGeometry` Leaks on Every Arena Switch (`7V7 <-> 3V3 <-> 1V1 <-> lab_flat`)
- **Files**: `web/src/render/ArenaSceneManager.ts:766-768, 1966-1992`
- **Mechanism**: `suppressLegacyFloorMarkingsForPatches()` replaces trimmed `Floor markings *` meshes with `const clonedGeo = geo.clone(); clonedGeo.setIndex(kept); obj.geometry = clonedGeo;`, but never pushes `clonedGeo` into `this.disposableArenaResources`. On every arena switch while the renderer stays alive, `clearArenaAndProps()` removes `fieldClone` from `arenaGroup` without disposing those cloned geometries, leaking GPU vertex/index buffers on every switch.
- **Fix**: Return or accept a sink array in `suppressLegacyFloorMarkingsForPatches()` and push every `clonedGeo` into `this.disposableArenaResources`.

### [P1] GPU-4: Cloned Sticker Atlas `Texture` (`atlasSlice`) Leaks on Robot Spawn / Sticker Swap
- **Files**: `web/src/render/RobotVisualRig.ts:1264, 1273-1285, 1480-1495`
- **Mechanism**: When a robot spawns before its dedicated sticker PNG finishes loading, `applyStickerNumber()` runs `const atlasSlice = mat.map.clone()` and assigns `mat.map = atlasSlice`. A few frames later, once `dedicatedTex` resolves, line `1264` overwrites `mat.map = dedicatedTex` without calling `prevMap.dispose()`. Even if `dedicatedTex` never loads, `disposeInstance()` only calls `mat.dispose()` (which does not dispose textures in Three.js), permanently leaking every cloned `atlasSlice` GPU texture.
- **Fix**: Track cloned `atlasSlice` textures on `RobotInstance` and dispose them whenever replaced by `dedicatedTex`, re-sliced, or in `disposeInstance()` / `rebuildInstanceVisual()`.

### [P1] GPU-5: Backend Switch Resource & Context Leaks (`envSceneProcedural`, `AssetModelLoader.glbCache`, WebGL Contexts)
- **Files**:
  - `web/src/render/ArenaSceneManager.ts:368-420, 914-929, 1995-2008`
  - `web/src/render/AssetModelLoader.ts:505-507, 544-546, 555-567`
  - `web/src/render/ThreeJsRenderBackend.ts:1202-1204`
- **Mechanism**:
  1. `ArenaSceneManager.initEnvironment()` creates `envSceneProcedural` with 3 `PlaneGeometry`s and 5 `MeshBasicMaterial`s; `dispose()` only nulls the reference (`line 1999`) without disposing them.
  2. `AssetModelLoader.dispose()` only disposes `resolvedTextures` (`loadTexture`/`loadHdr`), never traversing `glbCache` entries to dispose GLTF `BufferGeometry`s, `Material`s, or embedded `Texture`s. Also, if an in-flight `loadTexture`/`loadHdr` resolves after `dispose()`, it skips `resolvedTextures` without calling `tex.dispose()`.
  3. On `WebGL2 -> WebGPU` switching (`<canvas key={activeRenderBackendId}>`), `ThreeJsRenderBackend.dispose()` calls `webglRenderer.dispose()` without `forceContextLoss()`, causing repeated switches to accumulate active WebGL2 contexts until browser context eviction (typically 8–16 contexts).
- **Fix**: Dispose `envSceneProcedural` meshes immediately after `pmremGenerator.fromScene()` (use a boolean `disposed` flag instead for the HDR callback guard); dispose cached GLTF trees & post-dispose textures in `AssetModelLoader.dispose()`; call `this.webglRenderer?.forceContextLoss()` during teardown.

### [P1] GPU-6: Switching `WebGPU <-> WebGL2` Silently Disables Active Industrial Camera Streaming
- **Files**:
  - `web/src/ui/ArenaViewport.tsx:410-427, 450-456`
  - `web/src/app/ArenaViewportController.ts:539-544`
- **Mechanism**: Changing `activeRenderBackendId` creates a new `ArenaViewportController` -> `ThreeJsRenderBackend` -> `IndustrialCameraStreamer` (initialized to `enabled: false`). `ArenaViewport.tsx`'s `configureIndustrialCamera` `useEffect` (`lines 450-456`) omits `activeRenderBackendId` from its dependency array, and `bootBackend()` only calls `camSrc.subscribe(...)` without re-applying sensor config. Industrial camera streaming silently halts after any render backend switch until a sensor parameter changes.
- **Fix**: Include `activeRenderBackendId` in the `configureIndustrialCamera` effect dependencies (or re-apply current `sensorsStatus` inside `bootBackend()` after `backend.init()`).

---

## 2. Protocol / Security / Concurrency Races

### [P0] SEC-1: Missing Sender-Authority Validation Allows Any Unverified/Non-Host Peer to Spoof Authoritative Room & Match State
- **Files**:
  - `web/src/net/multiplayer/peerAuthProtocol.ts:245, 269, 273-295, 310`
  - `web/src/net/UnifiedMultiplayerManager.ts:291-302, 442-458`
- **Mechanism**:
  1. `PeerAuthProtocol.dispatchInboundBytes()` processes `worldFrame`, `matchTick`, `propOverride`, `roomMeta`, and `helloResp` with **zero sender verification** (`peerId === actingHostPeerId`, `isVerifiedIdentity`, or `!ctx.isHost`):
     - Any unverified WebRTC peer can send a forged `roomMeta` with higher `revision` to the **authoritative host**, overwriting `lobbyRules` and `robotParameters` (`lines 290-294`) and triggering `applyLobbyRules()` -> re-broadcasting the attacker's forged rules & checkpoint as authoritative (`UnifiedMultiplayerManager.ts:297-299`).
     - Any peer can send `matchTick` with `resetSequence: Number.MAX_SAFE_INTEGER`, permanently locking out all subsequent legitimate host ticks (`multiplayerStateSync.ts:291-305`), or inject arbitrary `propOverride` (`FieldOperation.RESET_ALL`) directly into host and client state.
     - Any peer can send `helloResp { accepted: false }` to kick non-host peers into `status: 'error'` (`line 287`).
  2. Line `245` relays raw inbound bytes to `localEngine` **before** checking `this.rejectedPeers.has(peerId)`.
  3. Line `269` allows `helloReq` from rejected peers, and `handleInboundHelloReq()` (`line 310`) immediately runs `this.rejectedPeers.delete(peerId)`, allowing a rejected peer to un-ban itself and inject packets before failing challenge verification again.
- **Fix**: Gate `worldFrame`, `matchTick`, `propOverride`, `roomMeta`, and `helloResp` strictly to `!ctx.isHost` AND `peerId === actingHostPeerId` (or `'lan-host'` on `lan-ws`); require verified identity before relaying to engine or accepting gameplay state; do not clear `rejectedPeers` until auth challenge succeeds.

### [P0] SEC-2: Cryptographic Owner-Return & Host-Authority Takeover Bypass via Unauthenticated `host_heartbeat` / `host_claim` / `host_checkpoint`
- **Files**:
  - `web/src/net/migration/hostElection.ts:273-310`
  - `web/src/net/migration/ownerReturnVerifier.ts:49-120, 127-177`
  - `web/src/net/HostMigrationController.ts:363-376`
- **Mechanism**:
  1. **Bypassing `verifyClaimOwnerProof()`**: In `applyInboundHeartbeat()` (`hostElection.ts:278-303`), the guard against impersonating `originalHostPublicId` ONLY runs when `isLocalActing()` is `true`. On all non-acting peers, any attacker can send a single unauthenticated `host_heartbeat` with `authorityEpoch: current + 1` and `hostPublicId: originalHostPublicId`. Line `303` sets `state.originalHostPeerId = fromPeerId`. When the attacker immediately follows with a forged `host_claim`, `verifyInboundOwnerClaim()` (`ownerReturnVerifier.ts:92`) sees `fromPeerId === state.originalHostPeerId` and **skips cryptographic signature verification entirely**.
  2. **Unconditional Acting-Host Dethronement**: Against a healthy acting host, any peer can send `host_claim` or `host_heartbeat` with `authorityEpoch: current + 1` and a non-owner `claimedByPublicId` / `hostPublicId`. Both `applyInboundHostClaim()` (`line 145`) and `applyInboundHeartbeat()` (`line 285`) accept any strictly higher epoch without verifying that an election occurred or that the acting host is unreachable, immediately dethroning the host.
  3. **Unauthenticated Checkpoint Injection**: `handleHostCheckpoint()` (`HostMigrationController.ts:363-376`) accepts any peer's `host_checkpoint` whenever `cp.authorityEpoch > s.authorityEpoch` without verifying `fromPeerId === s.actingHostPeerId`.
- **Fix**: Never update `originalHostPeerId` from unverified `host_heartbeat`s; require cryptographic `ownerProof` whenever `claimedByPublicId === originalHostPublicId` from a peer not already cryptographically verified; reject `host_checkpoint` from non-acting peers; reject unverified higher-epoch takeovers while local host is healthy or require quorum/signature.

### [P0] SEC-3: Local Engine Control-Lease Hijack via `engine.hello` `ClientId` Collision
- **Files**:
  - `backend/SimMaster.Engine/Services/EngineEnvelopeRouter.cs:256-265`
  - `backend/SimMaster.Engine/Server/EngineServer.cs:213-221`
  - `backend/SimMaster.Engine/Services/ControlLeaseManager.cs:81-106`
- **Mechanism**: When any WebSocket client sends `engine.hello` (including remote LAN browsers whenever `lan.webServerToggle` is enabled via `EngineSessionHost.cs:145`), `EngineEnvelopeRouter.HandleHelloAsync()` trusts the attacker-supplied `hello.ClientId` verbatim. `RebindClientId()` (`EngineServer.cs:218-220`) unconditionally overwrites `_connections[resolvedId] = conn` (disconnecting replies to the legitimate active controller!), and `ControlLeaseManager.RegisterClient()` updates the existing client slot in-place with `leaseChanged = false` (zero takeover event or epoch bump). The attacker immediately passes `EnsureActiveControllerAsync()` for all privileged commands (`mcu.loadFirmware` filesystem probing/loading, `mcu.openOcdToggle` process launch, `sensors.configure`, `lan.webServerToggle`) — and disconnecting revokes the victim's lease.
- **Fix**: Reject `engine.hello` rebinding if `resolvedId` is already bound to a different active `WsClientConnection` (or generate/suffix connection-scoped IDs server-side and require explicit `control.takeover`).

### [P1] SEC-4: Missing Control-Lease Guard on Binary Sensor Frames (`SMIC`/`SMLD`) and `net.relayFrame`
- **Files**:
  - `backend/SimMaster.Engine/Services/EngineSessionHost.cs:214-215`
  - `backend/SimMaster.Engine/Services/SensorsBridgeCoordinator.cs:103-134`
  - `backend/SimMaster.Engine/Services/EngineEnvelopeRouter.cs:212-214`
- **Mechanism**: Neither `HandleBinaryFrameAsync` (`SMIC` camera / `SMLD` MID-360 LiDAR injection) nor `net.relayFrame` calls `EnsureActiveControllerAsync` / `_lease.IsActiveController(clientId)`. Any read-only follower — or even a freshly opened WS socket that never sent `engine.hello` — can inject arbitrary camera/LiDAR frames into USB/IP & Livox UDP bridges and broadcast arbitrary `net.relayFrame` payloads (`peerId: "*"`).
- **Fix**: Enforce `_lease.IsActiveController(clientId)` on both `HandleBinaryFrameAsync` and `net.relayFrame`.

### [P1] SEC-5: Malformed Checkpoint Crashes State Sync with Uncaught `TypeError`
- **Files**:
  - `web/src/net/multiplayer/multiplayerStateSync.ts:392-418`
  - `web/src/net/migration/ownerReturnVerifier.ts:173-176`
  - `web/src/net/HostMigrationController.ts:363-376`
- **Mechanism**: `applyAuthoritativeCheckpoint()` calls `checkpoint.propState.map(...)`, `checkpoint.robotStates.length`, and `checkpoint.members.map(...)` without checking `Array.isArray(...)`. A malformed `host_checkpoint` or `host_claim` JSON payload omitting any of these arrays crashes the async inbound dispatch pipeline with `TypeError: Cannot read properties of undefined`.
- **Fix**: Validate array fields (`Array.isArray(...)`) and sanitize `lobbyRules`/`robotParameters` before applying any network-received checkpoint.

### [P1] SEC-6: `OwnerReturnVerifier.handleProofAndHandover()` Post-`await` State Race & Weak Proof Scope
- **Files**: `web/src/net/migration/ownerReturnVerifier.ts:49-75, 297-368`
- **Mechanism**:
  1. `handleProofAndHandover()` awaits `verifyChallengeSignatureDetailed()` (`line 300`) and `derivePublicPlayerId()` (`line 307`) without re-checking `state.active && state.actingHostPeerId === state.selfPeerId && state.authorityEpoch === msg.authorityEpoch` afterwards. If the room stops, migrates, or completes another handover during async WebCrypto verification, lines `320-367` corrupt state and transmit a stale `host_handover_snapshot`.
  2. `verifyClaimOwnerProof()` (`lines 49-75`) checks `nonceEpoch < claimEpoch` instead of `nonceEpoch === claimEpoch - 1`, never verifies `parts[0]` against the current `roomId`, and has no TTL/replay check, allowing an old owner-return proof to be replayed across epochs or rooms.
- **Fix**: Re-verify `state.active`, acting-host authority, and `state.authorityEpoch` after every `await`; bind `verifyClaimOwnerProof()` to `roomId`, exact `claimEpoch - 1`, and challenge freshness.

### [P1] CONC-1: `McuHilSessionCoordinator` Leaks Running Renode `McuSimulation` (Native MuJoCo UAF Risk) on Boot Cancellation & Unsynchronized `DisposeAsync`
- **Files**:
  - `backend/SimMaster.Engine/Services/McuHilSessionCoordinator.cs:309-333, 458-462`
  - `backend/SimMaster.Engine/Services/SensorsBridgeCoordinator.cs:404-418`
- **Mechanism**:
  1. In `BootSimulationUnlockedAsync()` (`lines 309-333`), if `ct` cancels during `await Task.Delay(25, ct)` after `new McuSimulation(...)` has started, `catch { world.Dispose(); throw; }` disposes the native `MujocoArenaPhysicsWorld` **without** calling `await sim.StopAsync()`, leaving Renode stepping against a disposed native physics world and leaking the Renode process.
  2. Both `McuHilSessionCoordinator.DisposeAsync()` (`lines 458-462`) and `SensorsBridgeCoordinator.DisposeAsync()` (`lines 404-418`) tear down live resources and dispose `_mcuGate` / `_sensorGate` **without** acquiring the semaphore or setting a `_disposed` guard. An in-flight `HandleStartHilAsync` / `HandleConfigureAsync` races with shutdown, throws `ObjectDisposedException` on `_gate.Release()`, and can leak newly spawned `McuSimulation`, OpenOCD, `UsbIpServer`, or `Mid360Bridge` instances after disposal completes.
- **Fix**: Wrap `sim` in `try/catch` inside `BootSimulationUnlockedAsync` so `await sim.StopAsync()` always executes before `world.Dispose()`. In both `DisposeAsync()` methods, acquire the `SemaphoreSlim` (with a `_disposed` flag checked by all handlers) before tearing down resources and disposing the semaphore.

---

## 3. Newly Built UI Controls, Portal Z-Index, ESC Conflicts & Player-Facing Copy

### [P1] UI-1: Two Unwired / Fake Controls in `PlayerSettingsPanelView.tsx` (`垂直同步` and `图传方向`)
- **Files**:
  - `web/src/ui/arena/PlayerSettingsPanelView.tsx:16, 47-48, 134, 197, 220, 375, 411`
  - `web/src/ui/ArenaViewport.tsx:161-166`
- **Mechanism**:
  1. **`垂直同步`** (`line 375`): Only updates local `vsync` state and module-level `lastAppliedPrefs.vsync`. It is never passed to `patchRenderQuality`, `onApply`, `ThreeJsRenderBackend`, or `SimMasterRuntime` — toggling it has zero effect.
  2. **`图传方向`** (`videoOrientation`, `line 411`): Updates `hudUiPrefs.videoOrientation` in `ArenaViewport.tsx:166`, which is never read anywhere in rendering, CSS transforms, or camera control — selecting `反向` has zero effect.
- **Fix**: Either remove/disable browser-unsupported `垂直同步` (or bind it cleanly to frame pacing / desktop renderer capability) and wire `videoOrientation === 'reversed'` to actually rotate/invert the FPV camera view (or remove the stub control).

### [P1] UI-2: Clicking `完整设置` in `QuickSimPopover` Inside Arena Opens the "Return to Main Menu" Exit Modal
- **Files**:
  - `web/src/ui/arena/QuickSimPopover.tsx:433-444`
  - `web/src/App.tsx:49-53`
  - `web/src/ui/panels/SettingsOverlay.tsx:78-97`
- **Mechanism**: Inside the Arena (`screen === 'arena'`), clicking `完整设置` in `QuickSimPopover` dispatches `simmaster:open-settings-expanded`, which calls `openOverlay('settings')`. However, `SettingsOverlay.tsx:78` unconditionally renders `<ArenaEscConfirmModal />` ("返回主菜单 · 确认离开当前赛场并返回主菜单？") whenever `screen === 'arena'`, making `完整设置` show an exit confirmation dialog instead of `SystemPreferencesPage`.
- **Fix**: Track an explicit overlay mode (e.g., `'esc-confirm'` vs `'system-preferences'`) or allow `SettingsOverlay` to render `SystemPreferencesPage` when opened via `完整设置`, while keeping ESC mapped to `ArenaEscConfirmModal`.

### [P1] UI-3: Duplicate Concurrent `startSoloSession()` Race When Applying Settings / Logging into a Robot Seat
- **Files**:
  - `web/src/ui/arena/PlayerSettingsPanelView.tsx:225-232`
  - `web/src/app/runtime/RuntimeCommandRegistrar.ts:177-212`
  - `web/src/app/ArenaViewportController.ts:316-328`
- **Mechanism**: `commitLogin()` calls **both** `void commands.selectSeat?.(effectiveId, ...)` (which fires an un-awaited `deps.startSoloSession(...)`) **and** `onApply?.(...)` -> `ArenaViewportController.applyPlayerVehicleConfig()` -> `await commands.switchPlayerRobot?.(...)` (which calls `deps.startSoloSession(...)` a **second time concurrently**). The two overlapping `startArena()` calls race, and the un-awaited `selectSeat` completion can reset `setPerformance(chassisPriority, weaponPriority)` applied at `ArenaViewportController.ts:325`.
- **Fix**: Remove the redundant `commands.selectSeat` call when `onApply` is provided (or unify `selectSeat` and `switchPlayerRobot` into a single serialized seat-switch command).

### [P1] UI-4: Portal Z-Index Inversion & Capture-Phase ESC Conflicts Between Floating Windows, Popovers & Modals
- **Files**:
  - `web/src/App.tsx:22-23, 63-96, 168-174`
  - `web/src/ui/arena/HudRoomPanel.tsx:154-158, 360`
  - `web/src/ui/arena/room/MeshTopologyWindow.tsx:68-75, 107`
  - `web/src/ui/arena/GlobalTopChromeView.tsx:93-102, 132`
  - `web/src/ui/arena/QuickSimPopover.tsx:99-112`
  - `web/src/ui/arena/PlayerSettingsPanelView.tsx:170, 246`
  - `web/src/ui/settings/ArenaEscConfirmModal.tsx:23`
- **Mechanism**:
  1. **Z-Index Inversion**: `HudRoomPanel` popover (`z-[70]`) and `MeshTopologyWindow` (`z-[85]`) portal to `document.body` **above** blocking modal dialogs `PlayerSettingsPanelView` (`z-50`), `ArenaEscConfirmModal` (`z-50`), and `IdentityModal` (`z-[60]`). Opening `P` or ESC while the room popover or topology window is open leaves those non-modal panels painted on top of the modal.
  2. **ESC Closes Underneath Modal Instead of Top-Most Window**: `App.tsx`'s capture-phase `onEscapeCapture` is registered first on `window`, and `TOP_POPOVER_SELECTOR` (`line 22`) omits `[data-mesh-topology-window]` and `[data-room-popover]`. Pressing ESC while `MeshTopologyWindow` (`z-[85]`) or `HudRoomPanel` (`z-[70]`) is open alongside `PlayerSettingsPanelView` / `ArenaEscConfirmModal` / `OscilloscopeOverlay` intercepts ESC in `App.tsx` and closes the **underneath** modal instead of the top-most window.
  3. **Hidden Popover Steals ESC from `PlayerSettingsPanelView`**: If a `GlobalTopChromeView` popover (`zIndex: 48`) is open when the user presses `P`, `PlayerSettingsPanelView` (`z-50`) opens on top of it while the popover stays mounted. Pressing ESC hits `App.tsx:63` -> yields to `TOP_POPOVER_SELECTOR` -> `GlobalTopChromeView` swallows ESC to close the hidden popover behind the modal, forcing a second ESC press to close `PlayerSettingsPanelView`.
  4. **ESC Cancelling Keybind Capture Closes Entire `QuickSimPopover`**: `GlobalTopChromeView.tsx:93` registers its capture-phase ESC listener **before** `QuickSimPopover.tsx:99` enters `capturingKey` mode. Pressing ESC to abort key rebinding triggers `GlobalTopChromeView`'s `stopImmediatePropagation()` first and closes the entire popover instead of cancelling capture.
- **Fix**: Align z-index layering (non-modal HUD popovers/windows below blocking modals `z-50`/`z-60`, or auto-dismiss popovers when opening a modal); include `[data-mesh-topology-window]` and `[data-room-popover]` in the ESC priority chain; let `QuickSimPopover`'s `capturingKey` state suppress `GlobalTopChromeView`'s ESC dismissal (e.g., via a `data-keybind-capturing` attribute check or shared ESC stack).

### [P1] COPY-1: Remaining Internal Jargon / Label Mismatches in Runtime Toasts
- **Files**:
  - `web/src/app/runtime/LocalEngineBridge.ts:172, 223, 241`
  - `web/src/app/runtime/RuntimeCommandRegistrar.ts:245, 249`
- **Mechanism**:
  1. `LocalEngineBridge.ts:223, 241` still surfaces the internal `SimRender` codename in player-facing toasts (`'SimRender 本地热切需要本地桌面客户端并连接本地引擎'` and `` `SimRender 启动失败: ...` ``), contradicting `本地渲染器` used consistently in `GlobalTopChromeView.tsx:32` and `graphicsPresetUtils.ts:216` (and line `172` exposes `SimMaster.Engine`).
  2. `RuntimeCommandRegistrar.ts:245, 249` emits `已创建房间` / `创建房间失败` toasts, mildly diverging from the unified `开始比赛` / `开房并进入` terminology in `MainMenuPanel.tsx` / `SoloSetupPanel.tsx`.
- **Fix**: Replace `SimRender` with `本地渲染器` (and `SimMaster.Engine` with `本地引擎`) in `LocalEngineBridge.ts` toasts, and align room-host toasts with `开房` / `房间已开启`.

---

## 4. Verified `CLEAN` Areas (No Artificial Nitpicks)

The following components and subsystems were audited line-by-line and verified genuinely solid:

1. **`ProjectileTrailRenderer.ts`** — `CLEAN`: Zero-allocation pooled projectile tracking; all 4 `InstancedMesh` geometries/materials and `streakTex` properly disposed.
2. **`WebGpuNodeMaterials.ts`** — `CLEAN`: `disposeResources()` properly disposes `gradePassRaw` (`_renderTarget`, `_material`), `smaaNode`, `bloomNode`, `scenePass`, and `postProcessing`.
3. **`ArenaSceneManager.ts` (`venue <-> none` fast path & PMREM swaps)** — `CLEAN`: `default_studio <-> none` toggles visibility in 0 ms without re-cloning; `replaceEnvironmentTarget()` properly disposes previous PMREM targets.
4. **`ArenaViewportController.ts` & `ArenaViewport.tsx` (DOM Listeners & Observers)** — `CLEAN`: `ResizeObserver`, `requestAnimationFrame`, `window` `keydown`/`keyup`, and `InputAdapter` DOM listeners are cleanly torn down on unmount/switch.
5. **`identityVault.ts` & `webCacheCleaner.ts`** — `CLEAN`: Private keys (`simmaster-identity`, `simmaster-identity-vault`, `simmaster.identity`, `simmaster.identity.v1`) are hard-exempted with belt-and-suspenders snapshots/restoration; no accidental `localStorage.clear()` paths anywhere in `web/src/`.
6. **`EngineEnvelopeRouter.cs` (Malformed JSON Crash Resilience)** — `CLEAN`: All JSON deserialization and handler dispatch are caught cleanly and return structured `INVALID_JSON` / `HANDLER_ERROR` envelopes without crashing the host.
7. **Jargon Elimination (`simmaster://`, `IndexedDB`, `旧版`, fake `24.0 Mbps`)** — `CLEAN`: Zero occurrences of `simmaster://`, `IndexedDB`, `旧版`, or hardcoded `24.0 Mbps` in any player-facing UI text; camera bandwidth in `PlayerSettingsPanelView.tsx:433` and `QuickSimPopover.tsx:367` binds real `sensorsStatus.cameraBandwidthMbps`.
8. **`SoloSetupPanel.tsx`** — `CLEAN`: All 4 arenas, minimap preview, solo/multiplayer toggle, and fairness rules are wired cleanly with consistent `开始比赛` / `开始进入` / `开房并进入` copy.
9. **`MainMenuPanel.tsx`** — `CLEAN`: Borderless hero navigation, 2-step identity-safe `清空缓存`, local engine strip, and 4-arena switcher all wired cleanly.
10. **`BottomLeftStatusPanel.tsx`** & **`MinimapOverlay.tsx`** — `CLEAN`: Real telemetry wiring, proper resize/interval cleanup, zero fake metrics or jargon.
11. **`RoomFormationSection.tsx`** — `CLEAN`: Pure role/team permission resolver, conflict auto-swap, and reset cleanly wired.
12. **`QuickGraphicsPopover.tsx`** & **`QuickAudioPopover.tsx`** — `CLEAN`: All sliders, toggles, presets, and test audio buttons wired cleanly with `本地渲染器` copy.
13. **`SystemPreferencesPage.tsx`** & **`AssetCacheInspector.tsx`** — `CLEAN`: Clean recursive asset tree with async unmount guard (`alive`), language/identity/logs/cache actions wired cleanly, zero `IndexedDB` jargon.
14. **`ArenaEscConfirmModal.tsx`** & **`OscilloscopeOverlay.tsx`** — `CLEAN` internally: Clean host/member exit copy and real 2-tab referee oscilloscope + 3D marker wiring with proper listener/interval teardown (only impacted by the external ESC/z-index routing in `App.tsx` noted in UI-4).
