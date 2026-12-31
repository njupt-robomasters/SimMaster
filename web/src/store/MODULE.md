# web/src/store

基于 Zustand 5 的全局状态单一真源，集中管理页面导航、浮层开关、战车与赛场目录、画质/音频/联机配置、运行时遥测与通知队列。

## 关键入口文件
- `useAppStore.ts`：核心 Zustand store（`useAppStore`），承载屏幕切换（`menu` / `solo-setup` / `lobby` / `room` / `arena`）、叠加浮层（设置、选手设置、示波器、VT13、触控编辑器、身份弹窗、操作权接管）、画质/控制/语言配置更新、本地引擎遥测与房间权限状态。
- `types.ts`：`AppScreen`、`OverlayId`、`SettingsTabId`、`ArenaCatalogEntry`、`RobotCatalogEntry`、`Vt13ControlState` 等状态类型定义。
- `catalog.ts`：赛场（`lab_flat`、`rmul2027_1v1`、`rmul2027_3v3`、`rmuc2027_7v7`）、场馆与内置战车目录元数据。
- `index.ts`：统一桶导出。

## 契约与不变量
- 联机目录按快照替换，房号与版本共同区分条目。房间权限使用当前 `hostUid`，`ownerUid` 用于原房主收回操作，退房时同时清空。网络设置仅保存 MQTT 地址与启用状态。
- `setMcuBackend` 校验主控租约与可用后端。所选后端、启动阶段、示波器历史和实时倍率在同一状态变更中同步。
- Store 仅保存可序列化 UI/会话状态与轻量动作，不持有 WebSocket、Three.js 实例或 `Worker` 等重型副作用对象。
- 保持后端不变时，浏览器主动重建上下文或原生硬件 ID 变更递增 `renderContextRevision`。电源偏好与硬件 ID 独立持久化。
- 战车目录支持运行时动态追加 `.zip` 拖拽导入的自定义战车条目，驱动 UI 与输入能力表。

## 依赖边界与测试
- **上游依赖**：`@/contracts`、`@/app/SessionPersistence`（类型）、`@/i18n`（类型）、`zustand`。
- **禁止依赖**：不直接依赖 `render/`、`net/` 实现或 React 视图组件。
- **测试**：`__tests__/AppStore.test.ts`。
