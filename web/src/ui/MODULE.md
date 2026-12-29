# web/src/ui

基于 React 19、Tailwind v4 与 Canvas2D 的全端界面视图层，负责 3D 画布挂载、2027 官方裁判 HUD、菜单与设置面板及移动端触控界面。

## 关键入口文件
- `ArenaViewport.tsx`：3D 视口宿主组件，绑定 `@/app/ArenaViewportController.ts`、`InputAdapter` 与 `simMasterRuntime`，桥接键鼠/触控输入、HUD 与场内浮层。
- `hud/`：`hud/ArenaHudRoot.tsx` 及 2027 官方 HUD 子件（`TopScoreboardBar.tsx`、`BottomLeftStatusPanel.tsx`、`ControlZoneStrip.tsx`、`HeatReticleCanvas.tsx`、`CustomUiCanvas.tsx`、`MinimapOverlay.tsx`、`OfficialHitFeedbackOverlay.tsx`、`PowerRuneAndSupplyOverlays.tsx`、`PenaltyScreen.tsx`、`MatchStartOverlay.tsx`、`SettlementOverlay.tsx`、`Robot3dMarkerOverlay.tsx`、`hud/hudUtils.ts` 及子目录 `hud/overlays/`、`hud/scoreboard/`、`hud/utils/`）。
- `arena/`：场内顶部栏与快捷浮层（`GlobalTopChromeView.tsx`、`QuickSimPopover.tsx`、`QuickGraphicsPopover.tsx`、`HudRoomPanel.tsx`、`HudConsole.tsx`、`PlayerSettingsPanelView.tsx`、`OfficialMouseInputStrip.tsx` 及 `arena/console/`、`arena/room/`）。
- `panels/`：独立界面与工具浮窗（`SplashView.tsx`、`MainMenuPanel.tsx`、`SoloSetupPanel.tsx`、`UnifiedMultiplayerLobby.tsx`、`IdentityModal.tsx`、`SettingsOverlay.tsx`、`Vt13Overlay.tsx`、`OscilloscopeOverlay.tsx`、`AssetCacheInspector.tsx` 及 `panels/lobby/`、`panels/oscilloscope/`）。
- `settings/`：系统偏好设置与共享预设（`SystemPreferencesPage.tsx`、`graphicsPresetUtils.ts`、`ArenaEscConfirmModal.tsx` 及各系统设置标签页）。
- `mobile/`：移动端双摇杆与按钮（`MobileTouchControls.tsx`）、可拖拽布局编辑器（`TouchLayoutEditor.tsx`）、布局预设（`TouchLayoutStore.ts`、`MobileTouchLayoutConfig.ts`）。
- `common/`：通用战术风格组件（`ChamferPanel.tsx`、`TacticalButton.tsx`、`SegmentedControl.tsx`、`ControlLeaseBanner.tsx`、`ToastStack.tsx`、`DesktopHandoffOverlay.tsx`、`DesktopUpdateBanner.tsx` 等）。

## 契约与不变量
- `common/RoomBlockingDialog.tsx` 处理确认断连、身份被接管、房主移除及桌面关窗。阻塞期间保留画质、静音、设置与日志导出，短暂波动仅在 `ToastStack` 展示。
- `arena/McuRuntimeBadge.tsx` 独立订阅倍率与负载。道具调试器仅在展开对应标签页时订阅动画，记分牌与地图按实际显示值更新。
- `arena/QuickSimPopover.tsx` 依据能力清单显示仿真后端、SWD 与外设项。`McuBoardCard` 仅触发命令，不访问本地进程。
- 视图层仅负责渲染展示与事件转发，严禁在组件内编写物理步进、裁判结算或网络协议状态机；功能门禁统一读取 `EngineCapabilities`。

## 依赖边界与测试
- **上游依赖**：`@/contracts`、`@/store`、`@/i18n`、`@/input`、`@/app`、`@/render`、`@/sim`、`@/audio`、`@/logging`。
- **测试**：`__tests__/`、`arena/__tests__/`、`hud/__tests__/`、`panels/__tests__/`、`settings/__tests__/`、`mobile/__tests__/`、`common/__tests__/`（`pnpm --filter @simmaster/web test`）。
