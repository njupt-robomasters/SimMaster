# web/src/app

运行时编排层，协调启动恢复、资产、渲染、物理、联机与本地引擎；细分子域见 [runtime/MODULE.md](runtime/MODULE.md)。

## 关键入口文件
- `SimMasterRuntime.ts`：创建并释放资产、仿真、联机和引擎桥，承接拖拽战车包与诊断入口。
- `ArenaViewportController.ts`：持有唯一输入采样与仿真帧循环，经 `runtime/viewport/` 同步场景、HUD、HIL、工业相机与反馈。
- `runtime/`：启动与清库（`startup/`）、分包切图（`loading/`）、无闪画布交接（`ViewportHandoff`）、命令注册（`commands/`）及本机引擎/HIL/光追桥接（`LocalEngineBridge`、`EngineAssetBinding`、`NativeRenderClient`）。
- `UserPreferencesStore.ts` & `UserPreferencesValidation.ts`：合并校验本地偏好，同版 F5 在 `t = 0 ms` 同步水合音量、画质、语言与键位。
- `SessionTab.ts`、`SessionPersistence.ts`、`SessionRestorePolicy.ts`：仅本页 `sessionStorage` 刷新恢复（含清单摘要核验），新开页必回首页。
- `PlatformShellAdapter.ts`、`desktopHandoff.ts`、`WebGpuRecovery.ts`、`PhoneViewport.ts`（配合 `../mobileArena.ts`）：封装桌面桥、协议唤醒、WebGPU 崩溃回退与手机视口。

## 契约与不变量
- **零向后兼容与更新清库**：跨版本更新静默清空除当前唯一 `simmaster-identity` 身份库外的一切本地数据（含偏好、会话、缓存与日志），直接返回主菜单，仅保护同版多标签 `onblocked`。
- 单人、WebRTC 联机与本地引擎走同一状态流，严禁绕过 `EngineCapabilities` 硬编码平台分支；原生渲染保存硬件 ID，切卡只重建视口。
- 冷启按下载/解码/预热/提交推进进度，切图先撤旧就绪标记并复用冻结图，候选画布连续确认当前场地与尺寸后揭幕。
- `UserPreferencesStore.roomName` 仅记用户主动指定名称；正赛操作资格由 `runtime/PlayerEligibility` 统一校验。

## 依赖边界与测试
- **上游依赖**：`@/contracts`、`@/assets`、`@/audio`、`@/identity`、`@/logging`、`@/net`、`@/render`、`@/sim`、`@/store`。禁止直接依赖 `ui/` 组件。
- **测试**：在 `web/` 运行 `pnpm exec vitest run src/app`（重点：`SimMasterRuntime`、`SessionPersistence`、`ViewportHandoff`、`DesktopFirstBootRender`、`RoomStoreSync`、`VersionUpdateAndLoginSmoothness`）。
