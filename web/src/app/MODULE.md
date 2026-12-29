# web/src/app

前端应用运行时编排层与会话持久化恢复模块，负责启动引导、资产阶段加载、渲染/物理/联机/本地引擎联动及刷新状态恢复。

## 关键入口文件
- `SimMasterRuntime.ts`：顶层运行时单例 `simMasterRuntime`，协调 `AssetManager`、`WebLocalSession`、`UnifiedMultiplayerManager`、`LocalEngineClient`、`audioManager`、`offlineLogger` 与 Zustand `useAppStore`；承载 4 阶段加载与 3D 视口就绪握手、拖拽 `.zip` 战车包注册及本地引擎探测。
- `ArenaViewportController.ts`：无 React 依赖的 3D 视口控制器，承载 60–120 FPS 仿真与渲染帧循环、`IRenderBackend` 生命周期与切换回退、工业相机推流及 MID-360 点云采样。
- `runtime/LocalEngineBridge.ts`：`LocalEngineClient` 事件桥接、Electron SHM/GPU 偏好、MCU HIL / VT13、桌面端自动更新状态同步与引擎合并日志导出。
- `runtime/EngineAssetBinding.ts` 仅由控制端同步场景、入座车型及导入 ZIP。菜单连接不预取车辆，原生背景只同步场景，同图入场也须先补战车。连续切换取消过期请求，MCU 与光追启动等待当前视图提交，接管时核对本地覆盖。同名 ZIP 比较包内各文件摘要，仅活跃本车内容变化时暂停 MCU，提交或恢复旧包后按原位姿重启。直控驾驶中拒绝变更本车。
- `runtime/RuntimeCommandRegistrar.ts`：按域向 Zustand Store 注册会话、联机、本地引擎与资产管理命令。
- `runtime/RoomRestore.ts` 以观众身份探测保存的房间。先核对成员和实例，原房主可在无人应答时复用原房间，确认后再恢复席位和视角。
- `runtime/bundleCatalogResolver.ts` & `runtime/RuntimeDiagnostics.ts`：赛场/场馆/战车资源分包解析与 `window.__SIMMASTER_DIAG__` 诊断钩子。
- `desktopHandoff.ts`：`simmaster://launch` 桌面端唤醒、语义版本比对与网页端暂停/回退状态机。
- `UserPreferencesStore.ts`：`simmaster.prefs.v1` 本地用户偏好持久化（画质、键鼠、战车参数、选手 UI 与示波器配置）。
- `PlatformShellAdapter.ts` 封装桌面桥、全屏、系统用户名和显卡电源偏好。
- `runtime/GpuSelection.ts` 分别跟踪桌面已保存与当前进程已生效的电源偏好。用户确认后才重启。原生渲染另存硬件 ID，切卡只重建视口。
- `WebGpuRecovery.ts` 读取桌面崩溃记录，恢复时先用 WebGL2，手动重试 WebGPU 需桌面确认。
- `runtime/NativeRenderClient.ts` 管理原生会话的 v2 启动票据、控制权与资产切换，视口负责呈现首帧。
- `SessionTab.ts`、`SessionPersistence.ts`：主标签页锁、Web 离房确认与仅刷新恢复的会话快照（`SIMMASTER_SESSION_V2`）、资产清单指纹 `computeManifestHash` 与启动决策 `evaluateBootRestore`（缓存一致时 `instant-restore` 跳过启动页，版本或资产变更时走完整更新流程）。

## 契约与不变量
- `ArenaViewportController` 同步发布 HUD、性能、渲染、单片机与小地图状态，独立保留控制、渲染、示波器各自的采样频率。
- `runtime/RefereeSnapshotForSync.ts` 按 Engine 裁判 DTO 投影数据。协议字段变更时须同步 `RefereeSnapshotForSync.test.ts` 对拍。
- `LocalEngineBridge` 按赛场、车型、席位和后端标识 HIL 会话。`runtime/ScopeSamples.ts` 将 100 Hz 原生采样按仿真时钟送给示波器，切换时清队列。采样按 WS 连接订阅，只读跟随不改后端偏好，接管沿用同席位会话。
- 冷启按下载、解码、预热和提交分配 0–70–82–96–100%。画布连续提交两帧后才报就绪，超时保留重试，遮罩自行淡出。
- `runtime/ViewportHandoff.ts` 让当前画布与候选画布消费同一帧。控制器只采样一次输入、步进一次仿真，候选确认首帧后换层。设备故障清空就绪状态，限次重建，必要时换新画布回退 WebGL2。
- `runtime/RenderQualityTransition.ts` 合并连续预设请求，预热期间沿用当前管线。切换场地时保留待处理的显卡重建请求。
- 主页手选背景独立切换。设置页只取小地图，进场统一准备场地、车型及战斗音效，复用同图在途请求。菜单只加载当前曲目，进场后空闲预取比赛曲目。
- `runtime/RoomEntry.ts` 跟踪创建和加入操作。房间更新不抢跑进场预览，取消或加载失败只退出本次未完成的房间。已在场内的换图、刷新恢复和换车保留各自的同步流程。
- 依赖 `SessionPersistence` 校验所需分包 SHA-256，防止刷新后读取陈旧前端或未缓存赛场。
- 单人模式、WebRTC 联机与本地引擎模式通过同一状态流切换，严禁绕过 `EngineCapabilities` 硬编码平台分支。

## 依赖边界与测试
- **上游依赖**：`@/contracts`、`@/assets`、`@/audio`、`@/identity`、`@/logging`、`@/net`、`@/render`、`@/sim`、`@/store`。
- **禁止依赖**：不直接依赖 `ui/` 组件或操作 DOM 细节。
- **测试**：`__tests__/`（`SimMasterRuntime.test.ts`、`SessionPersistence.test.ts`、`DesktopHandoff.test.ts`、`UserPreferencesStore.test.ts`、`FpsCapPacer.test.ts`、`VersionUpdateAndLoginSmoothness.test.tsx`）与 `runtime/__tests__/DesktopFirstBootRender.test.tsx`（`pnpm --filter @simmaster/web test`）。
