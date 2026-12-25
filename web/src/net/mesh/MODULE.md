# web/src/net/mesh

去中心化多跳覆盖网络链路状态路由原型（≤ 16 节点），验证类 EasyTier OSPF 路由收敛、移动设备避让与 `< 2s` 故障快切。

## 关键文件
- `OverlayTopologyModel.ts`：节点/链路/LSA/路由表/转发头与拓扑快照类型、16-bit 短标识、`SMO1` 紧凑二进制 LSA 编解码（`12 + 4N` B）及链路标签格式化。
- `LinkStateRouter.ts`：单节点 LSDB 序列号去重与老化、预分配 `16×16` 确定性 Dijkstra（含跳数/TURN/设备/负载惩罚）、`TTL <= 4` 纯透传转发门禁及心跳超时快切。
- `index.ts`：模块统一导出入口。

## 契约与不变量
- 零外部业务依赖，不触碰 `UnifiedMultiplayerManager` 或 `WebRtcRoomTransport`。
- 双向链路确认后入图；`Ch0` 转发严格纯透传、零二次重传，强制 `TTL <= 4` + Split-Horizon + 包去重防环。
- 诊断快照零额外网络开销，直接产出每节点路径标签与全向边图。

## 测试
- `__tests__/LinkStateRouter.test.ts`：NAT4+IPv6 双栈零 TURN 桥接、弱手机中继避让、瞬态环路 TTL 拦截、中继掉线 `< 2s` 快切、16 节点 Dijkstra 性能与二进制 LSA 往返测试。
