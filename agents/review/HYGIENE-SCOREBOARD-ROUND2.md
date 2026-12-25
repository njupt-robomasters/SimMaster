# SimMaster-Web Post-Refactor AI Maintainability & Bloat Scoreboard (Round 2)

> **Auditor**: `ADV-CODE-HYGIENE` (Round 2, strictly read-only on all source code)  
> **Scope**: All non-test source files in `web/src/`, `backend/SimMaster.*/` (excl. `SimRender/`), `desktop/src/`, and `scripts/` (excl. `node_modules/`, `bin/`, `obj/`, `.artifacts/`, `dist/`).  
> **Verdict**: **STOP MASS REFACTORING.** Execute one 15-minute surgical dead-code sweep (~700 lines of verified dead code + 1 trivial type-only cycle), then **stop here**. The codebase is already in strong AI-maintainable shape (`86.3%` of files `<= 500L`, `P90 = 568L`, `0` runtime import cycles, `24/24` compliant `MODULE.md` maps, and clean Gate 1–5 compliance).

---

## 1. Before vs After Monolith Scoreboard

### 1.1 Macro Size Distribution (Exact 4-Directory Non-Test Scope)

| Metric | Round 1 Audit (`AI-MAINTAINABILITY-AUDIT.md`) | Baseline Commit (`755a73f`) | Mid Refactor (`1c73053`) | **Round 2 (Current Tree)** | Net Delta (vs `755a73f` / R1) |
|---|---:|---:|---:|---:|---|
| Non-test source files | ~350+ | 282 | 325 | **365** | +83 modular files |
| Non-test total lines | ~114k (incl. tests/extras) | 104,095 | 104,541 | **109,684** | +5.4% (incl. new features) |
| Files `>= 1,000` lines | 23+ | 25 | 16 | **11** (only **9** in shipped code) | **-56.0%** |
| Files `>= 800` lines | — | 37 | 27 | **19** | **-48.6%** |
| Files `>= 600` lines | **56** | **57** | 43 | **35** | **-37.5% vs R1 (-38.6% vs `755a73f`)** |
| Files `>= 500` lines | **74** | 69 | 55 | **51** | **-31.1% vs R1 (-26.1% vs `755a73f`)** |
| Share of files `<= 500` lines | — | 75.5% | 83.1% | **86.3%** | **+10.8 pp** |
| Mean / Median lines | — | 369.1 / 208.5 | 321.7 / 215.0 | **300.5 / 240.0** | Mean **-18.6%** |
| P90 / P95 / Max lines | Max **3,226** | 957 / 1,231 / 2,339 | 722 / 999 / 2,084 | **568 / 831 / 2,009** | P90 **-40.6%**, Max **-37.7% vs R1** |

*Breakdown by area (Current Tree, non-test): `web/src` = 225 files / 76,046L (`27 >= 600`), `backend/SimMaster.*` = 125 files / 26,222L (`3 >= 600`), `desktop/src` = 5 files / 1,745L (`2 >= 600`), `scripts` = 10 files / 5,671L (`3 >= 600`). Tests add 52 files / 21,394L.*

### 1.2 Round 1 Top-23 Monoliths: 17 of 23 Already Decomposed

| Round 1 Monolith | Before | After | Delta | Status |
|---|---:|---:|---:|---|
| `web/src/sim/referee/RefereeEngine2027.ts` | 3,226 | **441** | -86.3% | Split into 7 modules |
| `backend/SimMaster.Engine/Services/EngineSessionHost.cs` | 2,328 | **438** | -81.2% | Split into coordinators/router |
| `web/src/ui/hud/TopScoreboardBar.tsx` | 1,988 | **445** | -77.6% | Split into `scoreboard/` |
| `web/src/sim/physics/MujocoDirectCore.ts` | 1,775 | **455** | -74.4% | Split into 5 physics modules |
| `web/src/net/UnifiedMultiplayerManager.ts` | 1,773 | **479** | -73.0% | Split into `multiplayer/` |
| `web/src/net/HostMigrationController.ts` | 1,640 | **428** | -73.9% | Split into `migration/` |
| `web/src/app/SimMasterRuntime.ts` | 1,615 | **506** | -68.7% | Split into `app/runtime/` |
| `web/src/ui/panels/SettingsOverlay.tsx` | 1,579 | **100** | -93.7% | Split into `ui/settings/` |
| `web/src/ui/panels/UnifiedMultiplayerLobby.tsx` | 1,550 | **109** | -93.0% | Split into `panels/lobby/` |
| `web/src/input/InputAdapter.ts` | 1,481 | **560** | -62.2% | Split capture/gamepad/latch |
| `web/src/identity/IdentityService.ts` | 1,234 | **401** | -67.5% | Split crypto/migration/vault |
| `web/src/sim/combat/BallisticsEngine.ts` | 1,149 | **452** | -60.7% | Split kinematics/targets/autoaim |
| `web/src/ui/hud/PowerRuneAndSupplyOverlays.tsx` | 1,106 | **88** | -92.0% | Split into `hud/overlays/` |
| `web/src/ui/hud/hudUtils.ts` | 1,105 | **7** | -99.4% | Pure barrel over `hud/utils/` |
| `web/src/ui/arena/HudConsole.tsx` | 1,039 | **240** | -76.9% | Split into console sub-views |
| `web/src/net/RemoteRobotSyncAdapter.ts` | 1,030 | **466** | -54.8% | Split `remotePosePacking.ts` |
| `web/src/ui/ArenaViewport.tsx` | 1,009 | **641** | -36.5% | Extracted headless `ArenaViewportController` |

### 1.3 Remaining Top 15 Largest Non-Test Files (Honest `SPLIT` vs `KEEP AS-IS`)

| # | File | Lines | CC~ | Verdict | Honest Rationale |
|---:|---|---:|---:|---|---|
| 1 | `web/src/render/ArenaSceneManager.ts` | **2,009** | 277 | **SPLIT (Deferred / High ROI)** | Only remaining true god-class (grew +87L): mixes FloorPrint geometry/shader/stripping, procedural studio PMREM & lighting, detached prop mounting, stickers/projectiles, and scene loading. Split cleanly *when next editing render code*. |
| 2 | `scripts/visual-parity-audit.mjs` | **1,680** | 393 | **KEEP AS-IS** | Offline QA screenshot harness, never imported by Web/Desktop runtime. Splitting adds zero product maintainability value (optional future move to `tests/parity/`). |
| 3 | `scripts/package-desktop.mjs` | **1,539** | 267 | **KEEP AS-IS** | Linear release-packaging CLI script (atomic lock-safe sync, PE stamping, ZIP, SHA256). Self-contained operational script; low churn and low ROI to fragment. |
| 4 | `web/src/render/RobotVisualRig.ts` | **1,516** | 199 | **SPLIT (Deferred / Med-High ROI)** | Mixes procedural PBR finish textures & box-UV synthesis, overhead Canvas2D healthbars, placeholder/stickers/XML pivots, and multi-robot instance lifecycle. Natural 3–4 file seam when next tuning robot visuals. |
| 5 | `web/src/sim/WebLocalSession.ts` | **1,333** | 174 | **SPLIT (Deferred / Med-High ROI)** | Grew +243L with 64 methods; central sim orchestrator mixing session lifecycle, combat-target assembly, and `RenderFrameState`/LED assembly. Extracting frame/target assemblers trims it to ~600L. |
| 6 | `web/src/assets/AssetManager.ts` | **1,262** | 163 | **KEEP AS-IS** | Cohesive single state machine (manifest, 4-stage deps, concurrency queue, SHA-256, IndexedDB cache, progress throttling). Already split out `assetDb.ts` & `format.ts`; further splitting fragments tightly shared queue state. |
| 7 | `web/src/net/ProtoCodec.ts` | **1,231** | 85 | **KEEP AS-IS** | Ultra-low CC (85); ~600L are flat declarative Proto3 TS interfaces + 22B packed pose codec separated by 4 clear banners. Only split if switching to codegen from `proto/`. |
| 8 | `web/src/render/ThreeJsRenderBackend.ts` | **1,227** | 215 | **KEEP AS-IS** | Single cohesive `IRenderBackend` implementation owning WebGPU + WebGL2 lifecycle, post-processing swap, prewarm, and freeze-frame capture. Splitting renderer state across files risks subtle disposal/context-lost races. |
| 9 | `web/src/ui/mobile/MobileTouchControls.tsx` | **1,094** | 67 | **KEEP AS-IS** | Very low CC (67); mostly declarative touch-pad JSX/SVG templates isolated to mobile mode. Diminishing returns to chop up. |
| 10 | `backend/SimMaster.Physics/MujocoArenaPhysicsWorld.cs` | **1,019** | 121 | **KEEP AS-IS** | Single-lock native MuJoCo HIL kernel (`mjModel`/`mjData` invariant). Cohesive, low CC for its size, zero benefit from splitting across partial files. |
| 11 | `web/src/net/LocalEngineClient.ts` | **1,013** | 136 | **KEEP AS-IS** *(prune 4 alias cases)* | Cohesive WS client for the single local engine protocol. Only remove the 4 dead legacy `switch` aliases (see §2.2); no structural split needed. |
| 12 | `web/src/net/WebRtcRoomTransport.ts` | **973** | 181 | **KEEP AS-IS** | Cleanly sectioned into path diagnostics, 4-channel Trystero transport, and lobby discovery. Stable and well-tested; splitting now is pure churn. |
| 13 | `backend/SimMaster.Engine/Services/LanDiscoveryService.cs` | **970** | 178 | **KEEP AS-IS** | Contains two crisp classes (`MdnsCodec` 492L + `LanDiscoveryService` 425L) in one stable file. Trivial optional split only if modified later. |
| 14 | `web/src/ui/hud/SettlementOverlay.tsx` | **961** | 50 | **KEEP AS-IS** | Leaf visual component with CC=50 (celebration Canvas2D + match-end table). Self-contained and easy to skim. |
| 15 | `web/src/store/useAppStore.ts` | **918** | 34 | **KEEP AS-IS** | Ultra-low CC (34): flat Zustand state + one-line setters. Keeping the unified store schema in one file is *more* AI-friendly than scattering 8 slice files. |

*Summary of Top 15*: **11 of 15 are `KEEP AS-IS`**; only **3** (`ArenaSceneManager.ts`, `RobotVisualRig.ts`, `WebLocalSession.ts`) warrant opportunistic splitting later.

---

## 2. Dead Code, Orphan Files & Unused Exports

### 2.1 High-Value Dead Code Found (Worth Immediate 15-Minute Cleanup)

| Finding | Exact Location | Exact Dead Size | Details & Recommended Action |
|---|---|---:|---|
| **Orphaned legacy minimap component (barrel-masked!)** | `web/src/ui/hud/OfficialMinimapCanvas.tsx:158-776` (+ `web/src/ui/hud/index.ts:18,22`) | **619L** *(up to **776L** whole file)* | `OfficialMinimapCanvas` has **0 consumers** in prod or tests after `MinimapOverlay.tsx` replaced it. The file only stayed "live" in the import graph because `MinimapOverlay.tsx:11` imports `OfficialMouseInputStrip` (L28–156), which itself duplicates `web/src/ui/arena/OfficialMouseInputStrip.tsx` (197L, used by `ArenaViewport.tsx:582`). Consolidate `OfficialMouseInputStrip` and **delete `OfficialMinimapCanvas.tsx`** (drops `>= 600` count from **35 → 34**). |
| **Dead custom-event listener** | `web/src/App.tsx:21,52-55` | ~8L | `OPEN_SETTINGS_EXPANDED_EVENT` (`'simmaster:open-settings-expanded'`) is listened to in `App.tsx`, but has **0 dispatchers** anywhere in the repo after the `SettingsOverlay` refactor. |
| **4 leftover settings exports** | `web/src/ui/settings/graphicsPresetUtils.ts:53,60,65,189` | ~25L | `PLATE_FINISH_OPTIONS`, `CNC_FINISH_OPTIONS`, `ISP_PROFILE_OPTIONS_FULL` (exact duplicate of `ISP_PROFILE_OPTIONS_COMPACT`), and `applyMainIsp` (replaced by `applyImagingPreset`) have **0 callers** after `SettingsGraphicsTab.tsx` was deleted. |
| **4 legacy TS WS switch aliases** | `web/src/net/LocalEngineClient.ts:819,824,837,843,875,886` | ~8L | C# (`EngineEnvelopeRouter.cs`) already deleted all 7 legacy aliases and emits only canonical names, but `LocalEngineClient.ts` still handles `'control.lease'`, `'engine.state'`, `'lan.discover'`, `'net.relay'` alongside `'control.leaseChanged'`, `'engine.statePush'`, `'lan.rooms'`, `'net.relayFrame'`. |
| **Unused React component in live helper file** | `web/src/ui/common/ScaledAnchorBox.tsx:94-159` | 66L | `useViewportHudScale` (L50–86) is used by `ControlHintStrip.tsx`, while `ScaledAnchorBox` itself has **0 callers**. |
| **Test-only barrel file** | `web/src/sim/referee/index.ts` | 3L | Unreachable from `web/src/main.tsx` (only imported by `RefereeAdversarial2027.test.ts`). Benign, low priority. |
| **Remaining unused i18n keys** | `web/src/i18n/fallbackDictionary.ts` | **9 / 97** keys (9.3%) | Down massively from Round 1's **223 / 316 (70.6%)**. Remaining 9 unused `web.*` keys: `web.controls.touchEditorBtn`, `web.identity.codeLabel`, `web.settings.previewAimbot`, `web.settings.renderBackend`, `web.solo.controlSource`, `web.solo.directControl`, `web.solo.mcuHint`, `web.solo.mcuSimulation`, `web.system.exportZip`. |

### 2.2 Clean Verifications (Zero Orphans)
- **`web/src/ui/settings/`**: All 4 obsolete Round-1 tabs (`PauseMenuRail`, `SettingsAudioTab`, `SettingsGraphicsTab`, `SettingsSystemTab`) are already deleted; all 3 remaining files (`ArenaEscConfirmModal.tsx`, `SystemPreferencesPage.tsx`, `graphicsPresetUtils.ts`) are actively imported.
- **`backend/SimMaster.*/`**: **0 dead C# files.** Round 1's dead `ArenaTunnel.cs` and `TaskExtensions.cs` are deleted. (The 9 `.cs` files in `SimMaster.RenodePlugins/` with zero C# references are Renode runtime peripherals loaded dynamically via `.repl` scripts — NOT dead code.)
- **True zero-reference value exports across all 223 prod TS/TSX files**: **31** total (mostly tiny 1–14L utility/protocol constants plus the 5 items called out in §2.1). Very clean.

---

## 3. Import Cycles & Five-Gate Compliance

### 3.1 Full `web/src/` Import-Graph Cycle Audit (`268` TS/TSX files: `223` prod, `45` test)

| Graph Scope | SCC / Cycle Count | Details |
|---|---:|---|
| **Runtime (value-only) imports (`web/src/` prod)** | **`0`** | **PASS.** Round 1's `SessionPersistence.ts ↔ store/types.ts` cycle is completely gone. |
| **All imports including `import type` (`web/src/` prod & tests)** | **`1`** *(type-only)* | `web/src/ui/hud/scoreboard/ScoreboardPopovers.tsx` (value import) → `RobotPrecisionRefereeMenu.tsx` → `import type { RobotContextMenuState } from './ScoreboardPopovers'` (line 11). Moving `RobotContextMenuState` (4 lines) into `RobotPrecisionRefereeMenu.tsx` or `scoreboardHelpers.ts` achieves **`0 / 0`**. |

### 3.2 Maintenance Gates Verification

| Gate | Status | Quantitative Evidence |
|---|---|---|
| **Gate 1 — Zero Vehicle / Platform Hardcoding** | **PASS (2 minor fallback nits)** | `'standard_infantry'` = **`0`**; `/fold\|tunnel/` = **`0`**; `WheelLeg*` on `AssetSlotLocator`/`EngineAssetLocator` = **`0`**; `DEFAULT_MOTOR_NODES` = **`0`**; `DEFAULT_ROBOT_JOINT_LAYOUTS` = **`0`**; `isWeb` = **`0`**. Platform checks are centralized in `PlatformShellAdapter.ts` (`1` minor direct `simmasterDesktop` probe remains in `LocalEngineClient.ts:245`). Only **2 non-UI fallback lines** still map sentry ID to `'tunnel_sentry'` (`web/src/sim/referee/refereeStateFactory.ts:37`, `web/src/sim/WebLocalSession.ts:596`); zero capability or UI branching by vehicle ID. |
| **Gate 2 — Strict `IRenderBackend` Abstraction** | **PASS (`0` runtime leaks)** | Outside `web/src/render/`: `import ... from 'three'` = **`0`**, `ThreeJsRenderBackend` = **`0`**, `instanceof ThreeJs*` = **`0`**. Only 1 minor type-location nit: `web/src/app/PlatformShellAdapter.ts:2` does `import type { SimMasterDesktopBridge } from '@/render/SimRenderShmBackend'` (pure type import; zero runtime coupling). |
| **Gate 3 — Headless UI / View-Logic Decoupling** | **PASS** | Across all `web/src/ui/**`: `new WebSocket` = **`0`**, `new AudioContext` = **`0`**, direct physics/referee stepping = **`0`**, direct `localEngine` calls = **`0`**. All 8 `requestAnimationFrame` hits in `ui/` are purely visual Canvas2D HUD loops (`HeatReticleCanvas`, `OfficialHitFeedbackOverlay`, `PowerRuneHudCluster`, `SettlementOverlay`). `ArenaViewport.tsx` shrank from `1,009L / 109 hooks` → `641L / 76 hooks` with all simulation/render rAF loops & pacing cleanly extracted into headless `ArenaViewportController.ts` (`606L`). |
| **Gate 4 — Single-Source Protocol & Build Hygiene** | **PASS** | `LOCAL_ENGINE_CLIENT_MESSAGE_TYPES` (**25**) matches `EngineEnvelopeRouter.cs` (**25**) with **0 missing / 0 extra** and all 7 C# legacy aliases purged; `dist-preview` = **`0`**; `E:\rm\` in code = **`0`** (only in `AGENTS.md` toolchain note); `floor-print.png` lossless bypass fixed; `functions/_headers` fixed (no more 1-year `immutable` on unhashed assets). |
| **Gate 5 — AI Hygiene & Anti-Defensive Bloat** | **PASS** | `MODULE.md` coverage jumped from **7 → 24** files (**100%** `<= 20L`, max 20L vs 40L cap; only optional `functions/` & `proto/` lack one). TS `as any` = **`4`** (all WebGPU TSL experimental typings in `WebGpuNodeMaterials.ts`), `@ts-ignore`/`@ts-expect-error` = **`0`**. Empty `catch {}` audit (`129` TS / `75` C#): honest inspection shows the vast majority (`~78%` in TS: 39 teardown/close, 20 browser storage/API capability guards, 12 subscriber-error isolators, 7 parse guards) are legitimate boundary guards rather than silent business-logic swallows. |

---

## 4. Final Verdict: Keep Refactoring vs Stop Here?

**Verdict: STOP REFACTORING after one tiny (~15 min) surgical cleanup pass.**

1. **Do now (zero-risk cleanup, ~700L dead code removed)**:
   - Delete orphaned `OfficialMinimapCanvas` (L158–776) and unify `OfficialMouseInputStrip` → removes `OfficialMinimapCanvas.tsx` (776L) and brings `>= 600L` files down to **34**.
   - Move `RobotContextMenuState` (4L) out of `ScoreboardPopovers.tsx` → achieves **`0` runtime AND `0` type-only import cycles**.
   - Prune `OPEN_SETTINGS_EXPANDED_EVENT` in `App.tsx`, 4 unused exports in `graphicsPresetUtils.ts`, 4 legacy TS WS switch cases in `LocalEngineClient.ts`, and the 9 unused `web.*` keys in `fallbackDictionary.ts`.
2. **Do NOT launch a Round 3 monolith-splitting wave**:
   - The repo already crossed the diminishing-returns knee (`86.3%` files `<= 500L`, `P90 = 568L`, `0` runtime cycles, 17/23 Round-1 monoliths already cleanly decomposed).
   - Leave the 11 cohesive `KEEP AS-IS` files alone; only split `ArenaSceneManager.ts`, `RobotVisualRig.ts`, or `WebLocalSession.ts` **opportunistically** the next time real feature/bug work touches them.
