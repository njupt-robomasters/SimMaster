# web/src/app

运行时编排启动、资产、渲染、物理、联机、本地引擎和刷新恢复。`PhoneViewport.ts` 提供无 React 的设备判定与订阅，`../mobileArena.ts` 管理手机赛场的横屏和全屏生命周期。

## 关键入口文件
- `SimMasterRuntime.ts` 创建并释放资产、仿真、联机和引擎桥，承接拖拽战车包与诊断入口。`runtime/RuntimeAudio.ts` 恢复音量，按本地裁判阶段或房间时钟同步音轨。
- `runtime/startup/StartupSession.ts` 校验构建、清单与会话快照，启动完成后写入版本戳。`RuntimeStartup.ts` 编排冷启、刷新恢复、暖缓存重开与升级重置。
- `runtime/loading/ArenaTransitions.ts` 负责预览、入场和取消。`LoadProgress.ts` 统一管理启动页与非阻塞进度条。`ViewportReadiness.ts` 分别等待资源、仿真会话和指定赛场与场馆的首帧。
- `ArenaViewportController.ts` 持有唯一输入采样和仿真帧循环。`runtime/viewport/ViewportScene.ts` 经 `IRenderBackend` 和 `ViewportHandoff` 提交场景，`ViewportFrames.ts` 负责限帧、菜单轨道和图传翻转。
- `runtime/viewport/` 下的 `ViewportHud`、`ViewportMcu`、`IndustrialCamera`、`GameplayFeedback` 分别负责 HUD、HIL 输入与姿态、工业相机推流、命中提示与音效。
- `runtime/LocalEngineBridge.ts`：`LocalEngineClient` 事件桥接、Electron SHM、MCU HIL / VT13、桌面端自动更新状态同步与引擎合并日志导出。
- `runtime/EngineAssetBinding.ts` 仅由控制端同步场景和入座车体，菜单不预取车辆。仅本车 MCU 驾驶席同步本机扩展，`RobotLocalCatalog.ts` 按清单加载其控制与电机映射。光追和 MCU 等待当前视图提交，连续切换取消过期请求。ZIP 仅车体变化时重装本车物理，直控驾驶中拒绝此操作。活跃 MCU 更新须先暂停，提交或回滚后按原位姿重启，移除扩展则回到直控。
- `runtime/RuntimeCommandRegistrar.ts` 将硬件、身份、系统与 `runtime/commands/` 下的会话、战车、玩家、裁判和房间命令注册到 Zustand。`RoomStoreSync.ts` 订阅房间变更，`RoomView.ts` 提供房间和成员投影。
- `runtime/RoomRestore.ts` 仅同页刷新时凭房号和口令摘要重发一次 JOIN，席位和权限取自房主确认的 WELCOME。
- `runtime/bundleCatalogResolver.ts` & `runtime/RuntimeDiagnostics.ts`：赛场/场馆/战车资源分包解析与 `window.__SIMMASTER_DIAG__` 诊断钩子。
- `desktopHandoff.ts`：`simmaster://launch` 桌面端唤醒、语义版本比对与网页端暂停/回退状态机。 `runtime/StandaloneEngineDiscovery.ts` 仅在用户请求本机连接时唤起独立引擎。确认注册后先探测再按需唤起，首次未知时保留手动启动。重试只检测，取消同时停止计时和探测。
- `UserPreferencesStore.ts` 合并并持久化本地偏好，`UserPreferencesValidation.ts` 在读取与写入时统一校验各项类型与范围。
- `PlatformShellAdapter.ts` 封装桌面桥、全屏、系统用户名和深链。
- 原生渲染保存硬件 ID，切卡只重建视口。
- `WebGpuRecovery.ts` 读取桌面崩溃记录，恢复时先用 WebGL2，手动重试 WebGPU 需桌面确认。
- `runtime/NativeRenderClient.ts` 管理原生会话的 v2 启动票据、控制权与资产切换，视口负责呈现首帧。
- `SessionTab.ts`、`SessionPersistence.ts`：本页导航识别、离房确认和关页断链与仅刷新恢复的会话快照（`SIMMASTER_SESSION_V2`）、`SessionRestorePolicy.ts` 提供资产清单指纹 `computeManifestHash` 与启动决策 `evaluateBootRestore`（缓存一致时 `instant-restore` 跳过启动页，版本或资产变更时走完整更新流程）。

## 契约与不变量
- `ArenaViewportController` 同步发布 HUD、性能、渲染、单片机与小地图状态，独立保留控制、渲染、示波器各自的采样频率。
- `runtime/RefereeSnapshotForSync.ts` 按 Engine 裁判 DTO 投影数据。协议字段变更时须同步 `RefereeSnapshotForSync.test.ts` 对拍。
- `LocalEngineBridge` 按赛场、车型、席位和后端标识 HIL 会话。`runtime/ScopeSamples.ts` 将 100 Hz 原生采样按仿真时钟送给示波器，切换时清队列。采样按 WS 连接订阅，只读跟随不改后端偏好，接管沿用同席位会话。
- 冷启按下载、解码、预热和提交分配 0–70–82–96–100%。切图先撤销旧就绪标记，当前场景连续提交两帧后再揭幕。连切期间 `ViewportSurfaces` 复用同一张冻结图，拒绝旧代次的失败回调与画布拷贝。
- `runtime/ViewportHandoff.ts` 让当前画布与候选画布消费同一帧。控制器只采样一次输入、步进一次仿真，候选确认首帧后换层。设备故障清空就绪状态，限次重建，必要时换新画布回退 WebGL2。
- `runtime/RenderQualityTransition.ts` 合并连续预设请求，预热期间沿用当前管线。切换场地时保留待处理的显卡重建请求。
- 主页手选背景独立切换。设置页只取小地图，进场统一准备场地、车型及战斗音效，复用同图在途请求。菜单只加载当前曲目，进场后空闲预取比赛曲目。
- `runtime/RoomEntry.ts` 跟踪创建和加入操作。房间更新不抢跑进场预览，取消或加载失败只退出本次未完成的房间。已在场内的换图、刷新恢复和换车保留各自的同步流程。
- 依赖 `SessionPersistence` 校验所需分包 SHA-256，防止刷新后读取陈旧前端或未缓存赛场。
- 单人模式、WebRTC 联机与本地引擎模式通过同一状态流切换，严禁绕过 `EngineCapabilities` 硬编码平台分支。

## 依赖边界与测试
- **上游依赖**：`@/contracts`、`@/assets`、`@/audio`、`@/identity`、`@/logging`、`@/net`、`@/render`、`@/sim`、`@/store`。
- **禁止依赖**：不直接依赖 `ui/` 组件或操作 DOM 细节。
- 在 `web/` 运行 `pnpm exec vitest run src/app`。重点用例包括 `RuntimeLoading`、`SimMasterRuntime`、`SessionPersistence`、`ViewportHandoff`、`DesktopFirstBootRender` 和 `RoomStoreSync`。
- `UserPreferencesStore.roomName` 只保存主动指定的名称，空值由当前昵称派生。本机独立引擎握手后只记端口与注册标志。正赛操作资格由 `runtime/PlayerEligibility` 统一检查。
