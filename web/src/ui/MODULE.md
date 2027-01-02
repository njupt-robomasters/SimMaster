# web/src/ui

React 19、Tailwind v4 与 Canvas2D 视图层，负责常驻 3D 画布、2027 裁判 HUD、菜单、设置与手机触控。

## 子域索引与关键入口
- **视口宿主 (`viewport/`)**：`ArenaViewport.tsx` 组合视口、HUD 与浮层；`useViewportRenderer` 对接 `ArenaViewportController`；`useArenaInput`、`useArenaPanels`、`useEscapeRouting`、`useSpectatorCamera`、`EjectedPlayerFrame` 分管输入、快捷键、观战目标与红牌静帧。
- **官方 2027 HUD ([hud/MODULE.md](hud/MODULE.md))**：顶部计分牌与花名册、左下血条/超电/模块灯条/双日志盒、1P 准星与自定义 UI、大小地图、`O/I/H/F` 面板、判罚遮挡、3D 标记与结算页。
- **赛场顶栏与操控面板 ([arena/MODULE.md](arena/MODULE.md))**：右上画质/光追/音频胶囊、左上房间面板、P 键官方面板、战车直控/MCU 板卡、算法外设与 7V7 道具控制台。
- **菜单、大厅与独立浮窗 ([panels/MODULE.md](panels/MODULE.md))**：启动页、主菜单、开始比赛、公开大厅、身份弹窗、实时示波器、3D 位置指示、VT13 遥控器与资源缓存页。
- **系统设置 (`settings/`)**：`SystemPreferencesPage.tsx`（常规/语言/身份/缓存/日志/网络，无重复画质/音频 Tab）与 `useRelayProbes.ts`。
- **手机横屏与触控 (`handheld/`、`mobile/`)**：直出 `P/O(I)/H/F`、左返主菜单/右静音、右手自瞄+左拉发射、动态 `action:*` 键与 `HandheldLayoutEditor`；平板沿用 `touchGeometry`、`touchPresets`。
- **通用组件 (`common/`)**：`RoomBlockingDialog`、`DesktopHandoffOverlay`、`DesktopUpdateBanner`、`IdentityBackupControls`、`HandheldFrame` 与通知栈。

## 契约与不变量
- 视图仅显示与转发输入，物理/裁判/联机核心无头可测；平台/硬件入口全由 `EngineCapabilities` 驱动，禁止直引 `ThreeJsRenderBackend` 或 `new WebSocket(`。
- 严格对齐 2026 官方端与唯一布尔房规「辅助信息增强」（观众常开，入座含房主严守）；桌面端、手机端与运行时全部走 `zh-CN`/`en-US` 单源词典。
- 首帧就绪前暂停输入，切图复用输入宿主并在新场地与场馆就绪后撤去冻结帧；阻塞弹窗期间保留画质、静音、设置与日志导出。

## 依赖与测试
- **上游**：`@/contracts`、`@/store`、`@/i18n`、`@/input`、`@/app`、`@/render`（仅类型/纯工具）、`@/sim`、`@/audio`、`@/logging`。
- **测试**：`pnpm --filter @simmaster/web test` 覆盖本目录及各子域 `__tests__/`。
