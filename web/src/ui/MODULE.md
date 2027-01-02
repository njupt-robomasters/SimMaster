# web/src/ui

React 19、Tailwind v4 与 Canvas2D 视图层，负责常驻 3D 画布、2027 裁判 HUD、菜单、设置与触控。

## 关键入口

- `ArenaViewport.tsx` 组合视口、HUD 与场内浮层。`viewport/useViewportRenderer.ts` 对接 `ArenaViewportController`，`arena/ViewportSurfaces.ts` 管理前台画布和上一帧。
- `viewport/useArenaInput.ts` 绑定 `InputAdapter`，`useArenaPanels.ts` 管理弹窗与快捷键，`useSpectatorCamera.ts` 维护观战目标。
- `useEscapeRouting.ts` 根据当前页面、浮层和指针锁定状态决定 Esc 的处理顺序。
- `viewport/playerView.ts` 从快照推导玩家视图，`arenaCommands.ts` 转发操作。`useArenaHud.ts`、`useBattleNotices.ts`、`usePlayerSettings.ts` 分管成员及地图、系统消息、玩家偏好。
- `hud/ArenaHudRoot.tsx` 组合记分牌、状态栏、热量准星、小地图、命中反馈、判罚与结算。记分牌和浮层分别在 `hud/scoreboard/`、`hud/overlays/`。
- `hud/reticle/` 管理准星几何与绘制，`hud/markers/` 投影机器人标记，`hud/settlement/` 处理结算统计展示与动画播放。
- `handheld/` 复用裁判资格与地图投影，手机顶栏、战况、补给、复活与驾驶分区。转屏、开抽屉、换座和权限变化会取消待确认操作。
- `common/HandheldFrame` 管理安全区、焦点与关闭。`arena/HandheldDrawers` 沿用房间权限、画质和直控设置，顶栏左返主菜单、右静音，直出 P/O/H/F 裁判键，`HandheldRobot` 收纳触控布局与一键扶正。`PlayerSettingsPanelView` 支持席位登录。
- `arena/GlobalTopChromeView.tsx` 连接画质、仿真与快捷浮层。`arena/room/` 支持房间面板，`arena/console/` 支持裁判与道具控制台。
- `arena/playerSettings/` 管理玩家席位与偏好，`arena/quickGraphics/` 负责画质读数、后端选择和相机成像。
- `arena/QuickSimPopover.tsx` 组合车型、控制模式和参数。`arena/quickSim/` 分管按键捕获、MCU 板卡、参数和外设命令。纯车体隐藏 MCU 入口，VT13 与底栏提示取当前车型本机扩展。
- `arena/AlgorithmPeripheralsSection.tsx` 持有外设编辑状态。`arena/peripherals/` 分离串口、相机、雷达卡片，共用开关、挂载进度、草稿与 USB 标识校验。
- `panels/` 包含启动页、主菜单、单机设置和独立浮窗。`lobby/`、`oscilloscope/` 与 `assetsCache/` 分管大厅、示波器和资产缓存。
- `panels/Vt13Overlay.tsx` 管理遥控器显隐与拖动。`panels/vt13/` 分离 SVG 外观、坐标换算和按键锁定与回弹。
- `settings/SystemPreferencesPage.tsx` 组合系统设置页，`graphicsPresetUtils.ts` 提供画质预设与桌面入口。
- `mobile/MobileTouchControls` 和 `HandheldLayoutEditor` 在手机共用 `handheldLayout` 安全区几何、动态 `action:*` 键与双指/三指预设，`HandheldGestures` 实现右手自瞄+左拉发射。平板沿用 `touchGeometry`、`touchPresets`。
- `panels/mainMenu/`、`panels/lobby/browser/` 组织菜单和房间列表，`common/IdentityBackupControls` 供身份弹窗和设置页共用。
- `hud/arena/` 组合玩家视图，`hud/status/` 绘制状态信息，`hud/scoreboard/bar/` 管理计分板交互，`arena/theme/` 提供面板控件。
- `common/` 提供通用面板、按钮、控制权提示、通知、桌面移交与更新提示。

## 契约与不变量

- 视图仅显示与转发输入。物理步进、裁判结算和网络状态机归各自核心。仿真后端、SWD 与外设入口由 `EngineCapabilities` 驱动，`McuBoardCard` 不访问本地进程。
- 首帧就绪前暂停输入，切图保留同一输入宿主，目标场地与场馆就绪后撤去上一帧。就绪通知不可再次触发切图。
- `common/RoomBlockingDialog.tsx` 处理确认断连、身份被接管、房主移除及桌面关窗。阻塞期间保留画质、静音、设置与日志导出，短暂波动仅在 `ToastStack` 展示。
- `arena/McuRuntimeBadge.tsx` 独立订阅倍率与负载。道具调试器仅在展开对应标签页时订阅动画，记分牌与地图按实际显示值更新。
- `common/DesktopHandoffOverlay.tsx` 按状态组合本机引擎唤起、重新检测、手动地址和主控操作。手动输入本机回环时隐藏配对口令。`settings/useRelayProbes.ts` 单独调度 MQTT 测试和取消，结果按节点展示。

## 依赖与测试

- 上游为 `@/contracts`、`@/store`、`@/i18n`、`@/input`、`@/app`、`@/render`、`@/sim`、`@/audio`、`@/logging`。
- 各目录的 `__tests__/` 由 `pnpm --filter @simmaster/web test` 运行。切图、快捷仿真、外设编辑和遥控器输入分别见 `ArenaViewportLifecycle`、`QuickSimSelection`、`SensorSettings`、`Vt13Axes`。
- `hud/scoreboard/` 的房间管理和精细裁判按权限显示在判罚层上方，`viewport/EjectedPlayerFrame` 冻结红牌画面。
- `hud/overlays/supplyModalState` 从裁判快照计算补给和复活资格，`supplyHotkeys` 解析玩家绑定。手动引擎地址与配对在引擎状态弹窗，网络页管理信令、STUN 节点与 NAT 检测。
