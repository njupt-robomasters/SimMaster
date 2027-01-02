# web/src/store

基于 Zustand 5 的全局状态单一真源，集中管理页面导航、浮层开关、战车与赛场/场馆目录、画质/音频/联机配置、运行时遥测与通知队列。

手机和平板按粗指针与视口短边区分；手机画质单独存储，新入座默认直控；转屏或调窗不停止已运行的硬件会话。

## 关键入口文件
- `useAppStore.ts`：组合各域动作；完整状态与动作类型见 `appState.ts`，冷启和重置共用 `initialState.ts`。
- `navigationActions.ts`：管理页面、浮层与待执行身份操作（单机/大厅免建档，建房或加入时按需请求）。
- `selectionActions.ts`：一次提交席位、车型与控制源，供 HIL 同步订阅；`engineActions.ts` 在引擎能力变化时复用该规则。
- `renderActions.ts`：区分持久画质与相机实时值；`telemetryActions.ts` 接收 MCU、外设与示波器采样。
- `roomActions.ts`（名册、房规与信令节点）、`preferenceActions.ts`（键位、音频与日志）、`notificationActions.ts`（四色通知与命令）。
- `types.ts`（核心状态类型）、`catalog.ts`（赛场与春茧/`none` 场馆目录，内置与导入车共用车体清单派生能力）、`index.ts`（统一导出）。

## 契约与不变量
- 联机目录按快照替换，房号与版本共同区分条目；权限认当前 `hostUid`，`ownerUid` 仅用于原房主收回；显示公平性收敛为唯一布尔开关「辅助信息增强」。
- `setControlSource` 校验可用后端与本机扩展；移除当前扩展时同步复位直控、启动阶段、板卡、示波器与实时倍率。
- Store 仅存可序列化状态与轻量动作，不持有 WebSocket、Three.js 实例或 Worker；仅持久化原生硬件 ID，换卡递增 `renderContextRevision`。
- 房间快照保存房主确认的当前房名，重建、离房与换主均不得覆盖用户偏好中的自定义建房名。

## 依赖边界与测试
- **上游依赖**：`@/contracts`、`@/app/SessionPersistenceTypes`、`@/i18n`（类型）、`zustand`。禁止反向依赖 `render/`、`net/` 实现或 React 视图组件。
- **测试**：`__tests__/AppStore.test.ts`。
