# web/src/ui/hud

2027 官方选手端 HUD 视图层（1:1 对齐 2026 官方端 REA 与 `docs/conventions/hud.md`），仅做展示与意图派发。

## 关键入口
- `ArenaHudRoot.tsx` 与 `arena/`（`arenaHudState.ts`、`useHudLayout.ts`、`useHudSupply.ts`）组装整套赛场 HUD 与布局缩放。
- `TopScoreboardBar.tsx` 与 `scoreboard/`：基地/前哨血条（`plates/`）、6/3/1 席花名册（`roster/`）、战车悬停卡、房管裁判台及右键 5 项直输精调（`RobotPrecisionRefereeMenu.tsx`，含 `65535 W` 上限与 4 位逐字段覆写）。
- `BottomLeftStatusPanel.tsx` 与 `status/`：左下自车血条、缓冲与超电条（`ChassisEnergyBars.tsx`）、2 行模块灯条（`自定义客户端`）及「系统 / 机器人」双日志盒（`BattleLogBox.tsx`）。
- `HeatReticleCanvas.tsx` 与 `reticle/`：1P 热量/初速准星与拖动时临时 4:3 自瞄视场预览；`CustomUiCanvas.tsx` 渲染 `0x0301` 自绘图元（`width == 0` 跳过）。
- `MinimapOverlay.tsx`、`overlays/BigMapOverlay.tsx` 与 `utils/minimapMath.ts`：28:15 无框小地图与 `M` 大地图；`overlays/` 另含 `O/I/H` 补给兑换、`F` 能量机关（大符 `已激活(N)`）、复活卡、占领进度条、四色 Toast 与 `Tab`/`~`/`F12` 浮窗。
- `PenaltyScreen.tsx`（黄牌遮挡 / 红牌静帧）、`OfficialHitFeedbackOverlay.tsx`（受击闪/低血呼吸）、`MatchStartOverlay.tsx`（15s 自检 / 5s 倒计时）、`SettlementOverlay.tsx` + `settlement/`（结算含 `ESC` 与右上 `×`）。
- `Robot3dMarkerOverlay.tsx` 与 `markers/`：3D 仅标名投影与碰撞体透视框。

## 契约与不变量
- 严格遵循唯一布尔房规「辅助信息增强」（新房默认开；观众始终全开；入座选手含房主/管理员一律严守，无透视特权）。
- 准星与自定义 UI 仅在第一人称（`1`）显示；未登录席位严格显示「未参战」；已登录玩家隐藏顶栏观众选中框与 `Tab` 切车。
- 黄牌/红牌/阵亡遮挡按本人席位判定，全屏背景不拦截指针，裁判与设置管理层置于判罚层上方，黄牌按钮仅响应左键。
- 带内联 `style.transform` 的居中浮层严禁混写 Tailwind `-translate-x-1/2`；全端文案统一走 `zh-CN`/`en-US` 词典。

## 依赖与测试
- **上游**：`@/contracts`、`@/store`、`@/i18n`、`@/sim`（只读快照/规则常量）。不直接碰 Three.js、物理步进或原生传输。
- **测试**：`__tests__/`、`scoreboard/__tests__/`、`overlays/__tests__/`、`reticle/__tests__/`、`markers/__tests__/`、`settlement/__tests__/`、`utils/__tests__/`。
