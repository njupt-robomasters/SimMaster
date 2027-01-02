# web/src/ui/panels

赛场外导航页面（启动页、主菜单、开始比赛、联机大厅、设置与身份）与独立可拖动工具浮窗（实时示波器、3D 位置指示、VT13 遥控器、资源缓存）。

## 关键入口
- `SplashView.tsx`：冷启/更新进度页，预载默认 7V7 赛场后由用户点击或按 `R` 进入；`MainMenuPanel.tsx` 与 `mainMenu/`：主菜单导航、版本日期页脚、在线人数与清空缓存（豁免 `simmaster-identity`）；`menuSubpagePreload.ts` 空闲/悬停预热子页 chunk。
- `SoloSetupPanel.tsx`：「开始比赛」单机/建房配置页（4 图平面小地图预览、联机开关与唯一「辅助信息增强」开关）。
- `UnifiedMultiplayerLobby.tsx` 与 `lobby/`：公开大厅同版房间列表、底部折叠「其他版本房间（N）」、输码直连与建房弹窗。
- `IdentityModal.tsx`：无账号 Ed25519 身份建档、PKCS#8 PEM 备份导入导出与 `#7CE6FC` 12 位 UID 展示；`SettingsOverlay.tsx` 承载系统设置入口。
- `OscilloscopeOverlay.tsx` 与 `oscilloscope/`：默认 `0/0` 空态三列实时示波器（裁判/电机/电池母线/超电四类、电机 `rad/s`、裁判报文按真实周期零阶保持与二进制类型量化）。
- `PositionIndicatorsOverlay.tsx` 与 `oscilloscope/{manifestMarkers,markerPose,markerSelectionStore}.ts`：独立「3D 位置指示」窗口（3D 视口仅标名，六自由度位姿列于面板）。
- `Vt13Overlay.tsx` 与 `vt13/`：仅真单片机仿真模式可见的虚拟 VT13 遥控器，按 `local/ecu.json` `firmwareControls` 标注用途。
- `AssetCacheInspector.tsx` 与 `assetsCache/`：树状资源缓存明细、单入口二次确认清空与大小/速率格式化。

## 契约与不变量
- 所有子页与弹窗均须提供鼠标可点的 `← 返回` 或 `× 关闭` 入口；主菜单不重复塞语言切换、ZIP 导入或多处版本号。
- 示波器与 3D 位置指示保持两个独立浮窗，关闭 3D 位置指示时投影开销清零并记忆勾选；VT13 在直控/观战模式彻底隐藏。
- 全端中英文统一走 `zh-CN`/`en-US` 词典，严禁暴露 `simmaster://`、`IndexedDB`、`SHM`、`RTF` 等内部词。

## 依赖与测试
- **上游**：`@/contracts`、`@/store`、`@/i18n`、`@/assets`、`@/identity`、`@/ui/common`。
- **测试**：`__tests__/`、`lobby/__tests__/`、`oscilloscope/__tests__/`、`vt13/__tests__/`、`assetsCache/__tests__/`。
