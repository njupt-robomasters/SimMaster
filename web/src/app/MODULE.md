# web/src/app

前端应用运行时编排层与会话持久化恢复模块，负责启动引导、资产阶段加载、渲染/物理/联机/本地引擎联动及刷新状态恢复。

## 关键入口文件
- `SimMasterRuntime.ts`：顶层运行时单例 `simMasterRuntime`，协调 `AssetManager`、`WebLocalSession`、`UnifiedMultiplayerManager`、`LocalEngineClient`、`audioManager`、`offlineLogger` 与 Zustand `useAppStore`；承载 4 阶段加载与 3D 视口就绪握手、拖拽 `.zip` 战车包注册、本地引擎探测与 `window.__SIMMASTER_DIAG__` 诊断钩子。
- `SessionPersistence.ts`：会话快照读写（`SIMMASTER_SESSION_V2`）、资产清单指纹 `computeManifestHash` 与启动决策 `evaluateBootRestore`（缓存一致时 `instant-restore` 跳过启动页，版本或资产变更时走完整更新流程）。

## 契约与不变量
- 依赖 `SessionPersistence` 校验所需分包 SHA-256，防止刷新后读取陈旧前端或未缓存赛场。
- 单人模式、WebRTC 联机与本地引擎模式通过同一状态流切换，严禁绕过 `EngineCapabilities` 硬编码平台分支。

## 依赖边界与测试
- **上游依赖**：`@/contracts`、`@/assets`、`@/audio`、`@/identity`、`@/logging`、`@/net`、`@/render`、`@/sim`、`@/store`。
- **禁止依赖**：不直接依赖 `ui/` 组件或操作 DOM 细节。
- **测试**：`__tests__/SimMasterRuntime.test.ts`、`__tests__/SessionPersistence.test.ts`（`pnpm --filter @simmaster/web test`）。
