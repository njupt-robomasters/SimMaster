# web/src/app/runtime

`SimMasterRuntime` 与 `ArenaViewportController` 的核心编排实现层，负责启动恢复、切图交接、领域命令注册、本机引擎资产/HIL/光追桥接与帧循环调度。

## 关键入口
- `startup/{RuntimeStartup,StartupSession}.ts`：冷启、同版刷新恢复、暖缓存重开与跨版本清库（仅保留当前 `simmaster-identity`）。
- `loading/{ArenaTransitions,LoadProgress,ViewportReadiness}.ts` 与 `bundleCatalogResolver.ts`：分包解析、预览/入场切图队列、非阻塞进度条与双帧就绪门禁。
- `ViewportHandoff.ts`、`prepareViewportBackend.ts`、`RenderQualityTransition.ts` 与 `viewport/{ViewportScene,ViewportFrames,ViewportHud,ViewportMcu,IndustrialCamera,GameplayFeedback}.ts`：单主循环、候选画布无闪交接、画质平滑过渡、HUD/HIL 投影与工业相机推流。
- `RuntimeCommandRegistrar.ts` 与 `commands/{Session,Robot,Player,Referee,Room}Commands.ts`、`RoomStoreSync.ts`、`RoomView.ts`、`RoomEntry.ts`、`RoomRestore.ts`：统一注册 Zustand 命令并同步房间视图与同页刷新重连。
- `LocalEngineBridge.ts`、`EngineConnection.ts`、`EngineBindings.ts`、`EngineContext.ts`、`StandaloneEngineDiscovery.ts`、`ShellBridge.ts`：本机独立/内置引擎发现、控制租约、桌面更新与合并日志导出。
- `EngineAssetBinding.ts`、`RobotLocalCatalog.ts`、`RobotModelTasks.ts`、`McuBoardClient.ts`、`McuHilClient.ts`、`NativeRenderClient.ts`、`SensorsClient.ts`：按 SHA-256 同步纯车体与本机 MCU 扩展、HIL 位姿/SHM、原生 `render` 票据及外设控制。
- `RuntimeAudio.ts`、`ScopeSamples.ts`、`ScopeReferee{Fields,Frames}.ts`、`DirectScopeEvents.ts`、`RefereeSnapshotForSync.ts`、`PlayerEligibility.ts`、`RuntimeDiagnostics.ts`、`DiagnosticSources.ts`。

## 契约与不变量
- 切图先撤销旧就绪标记并复用同一输入宿主与冻结图，候选画布确认当前场地、尺寸与首帧后才揭幕，拒绝旧代次回调。
- 仅本机驾驶且启用 MCU 的车型写入 `localRobotIds`（始终排除 `local/controller.js`）；只读跟随端不改写后端偏好。
- 渲染与引擎同步帧一律使用单调仿真时钟，绝不回退 `Date.now()`；所有平台能力分支必须经 `EngineCapabilities`。

## 依赖与测试
- **上游**：`@/contracts`、`@/assets`、`@/audio`、`@/identity`、`@/logging`、`@/net`、`@/render`、`@/sim`、`@/store`。禁止依赖 `ui/` 组件。
- **测试**：`__tests__/`（`DesktopFirstBootRender`、`EngineAssetBinding`、`RobotAssetLayers`、`RefereeSnapshotForSync`、`NativeViewportHandoff`、`RuntimeLoading`、`StandaloneEngineDiscovery` 等）。
