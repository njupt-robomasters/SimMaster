# web/src/store

基于 Zustand 5 的全局状态单一真源，集中管理页面导航、浮层开关、战车与赛场目录、画质/音频/联机配置、运行时遥测与通知队列。

手机和平板按粗指针与视口短边区分。手机画质单独存储，新入座使用直控。转屏或调整窗口不能停止已运行的硬件会话。

## 关键入口文件
- `useAppStore.ts` 组合各组动作。状态与动作的完整类型见 `appState.ts`，冷启和重置共用 `initialState.ts`。
- `navigationActions.ts` 管页面、浮层和待执行的身份操作。大厅入口无需身份，建房或加入时再请求。
- `selectionActions.ts` 一次提交席位、车型和控制源。引擎能力变化通过 `engineActions.ts` 复用该规则。
- `renderActions.ts` 区分持久画质和相机实时值。`telemetryActions.ts` 接收 MCU、外设和示波器采样。
- `roomActions.ts` 维护名册和信令节点。`preferenceActions.ts` 管按键、音频与日志。`notificationActions.ts` 管通知和命令。
- `types.ts`：`AppScreen`、`OverlayId`、`SettingsTabId`、`ArenaCatalogEntry`、`RobotCatalogEntry`、`Vt13ControlState` 等状态类型定义。
- `catalog.ts` 汇总赛场与场馆目录，内置和导入战车共用车体清单派生车型与运动能力。
- `index.ts`：统一桶导出。

## 契约与不变量
- 联机目录按快照替换，房号与版本共同区分条目。房间权限使用当前 `hostUid`，`ownerUid` 用于原房主收回操作，退房时同时清空。网络设置仅保存 MQTT 地址与启用状态。
- `setControlSource` 校验可用后端与本机扩展。目录变更移除当前扩展时，直控、启动阶段、板卡、示波器和实时倍率同步重置。
- Store 仅保存可序列化 UI/会话状态与轻量动作，不持有 WebSocket、Three.js 实例或 `Worker` 等重型副作用对象。
- 保持后端不变时，恢复渲染会话或切换原生硬件 ID 会递增 `renderContextRevision`。仅持久化原生硬件 ID。
- 同名 ZIP 覆盖整车。目录的 `local` 仅含板卡数量、操作提示和电机映射，归档与固件字节由应用层保管。

## 依赖边界与测试
- **上游依赖**：`@/contracts`、`@/app/SessionPersistence`（类型）、`@/i18n`（类型）、`zustand`。
- **禁止依赖**：不直接依赖 `render/`、`net/` 实现或 React 视图组件。
- **测试**：`__tests__/AppStore.test.ts`。
- 房间快照保存房主确认的当前名称，重建、离房和换主均不得将其覆盖到用户指定的建房名。
