# web/src/ui

基于 React 19、Tailwind v4 与 Canvas2D 的全端界面视图层，负责 3D 画布挂载、2027 官方裁判 HUD、菜单与设置面板及移动端触控界面。

## 关键入口文件
- `ArenaViewport.tsx`：3D 视口宿主组件，绑定 `IRenderBackend`、`InputAdapter` 与 `simMasterRuntime` 帧循环，桥接键鼠/触控输入、工业相机推流与 HUD 覆盖层。
- `hud/`：`ArenaHudRoot.tsx` 及 2027 官方 HUD 子件（`TopScoreboardBar`、`BottomLeftStatusPanel`、`ControlZoneStrip`、`HeatReticleCanvas`、`CustomUiCanvas`、`OfficialMinimapCanvas`、`OfficialHitFeedbackOverlay`、`PowerRuneAndSupplyOverlays`、`PenaltyScreen`、`MatchStartOverlay`、`SettlementOverlay` 及纯工具 `hudUtils.ts`）。
- `arena/`：场内顶部栏与快捷浮层（`GlobalTopChromeView`、`QuickSimPopover`、`QuickGraphicsPopover`、`HudRoomPanel`、`HudConsole`、`PlayerSettingsPanelView`、`OfficialMouseInputStrip`）。
- `panels/`：独立界面与工具浮窗（`SplashView`、`MainMenuPanel`、`SoloSetupPanel`、`UnifiedMultiplayerLobby`、`IdentityModal`、`SettingsOverlay`、`Vt13Overlay`、`OscilloscopeOverlay`）。
- `mobile/`：移动端双摇杆与按钮（`MobileTouchControls`）、可拖拽布局编辑器（`TouchLayoutEditor`）、布局预设（`TouchLayoutStore`、`MobileTouchLayoutConfig`）。
- `common/`：通用战术风格组件（`ChamferPanel`、`TacticalButton`、`SegmentedControl`、`CapabilityGateBadge`、`ControlLeaseBanner`、`ToastStack` 等）。

## 契约与不变量
- 视图层仅负责渲染展示与事件转发，严禁在组件内编写物理步进、裁判结算或网络协议状态机；功能门禁统一读取 `EngineCapabilities`。

## 依赖边界与测试
- **上游依赖**：`@/contracts`、`@/store`、`@/i18n`、`@/input`、`@/app`、`@/render`、`@/sim`、`@/audio`、`@/logging`。
- **测试**：`arena/__tests__/`、`hud/__tests__/`（`pnpm --filter @simmaster/web test`）。
