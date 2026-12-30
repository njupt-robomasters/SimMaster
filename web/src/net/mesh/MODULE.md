# web/src/net/mesh

去中心化覆盖网络原型（双层信任隔离 + 动态扩容内环 + 只读观战分发树 + 三段式降级诊断）。

## 关键文件
- `OverlayTopologyModel.ts`：节点角色信任模型（`host | admin | player | spectator`、`canRelayCoreTraffic`）、动态内环契约、`SMO1` 二进制 LSA 编解码（支持最多 255 邻接且角色位向后兼容）及链路标签格式化。
- `LinkStateRouter.ts` 和 `RouteSearch.ts`：无 16/32 硬上限的动态缓冲确定性 Bellman–Ford、内环严格禁止普通观众充当多跳中继、`TTL <= 4` 纯透传转发门禁及 `< 2s` 心跳超时快切。
- `OverlayRelayPlane.ts` 优先直连，按中继次数、RTT 档、丢包和稳定顺序选择路径，接收端核验反向路径、来源、TTL 和包号。
- `OverlayFrames.ts` 编解码 SMR1，`PassiveLinkQuality.ts` 从周期 LSA 的双向序号检测丢包与黑洞。
- `SpectatorTreeModel.ts` & `SpectatorDistributionTree.ts`：外环纯只读观战分发树（优先直挂房主/管理员，超扇出阈值自动级联高能力 PC 观众，中间观众离线 `< 500ms` 重挂且零影响内环，单点兜底 TURN，单向禁止观众回注内环）。
- `RelayResilienceAdvisor.ts`：三段式降级与诊断状态机（大厅静默 TURN 探测不阻断入房、最后中继离开 `< 2s` 抢救与 TURN 保活、全断精准自归因且区分房主单点掉线换房主）。
- `index.ts`：模块统一导出入口。

## 契约与不变量
- 零外部业务依赖，完全解耦 `UnifiedMultiplayerManager` / `WebRtcRoomTransport`，100% 兼容既有 `@/net/mesh` 消费者。
- `spectator` 严禁被 Bellman–Ford 或转发平面选为内环中继；外环观众不与普通选手建立全互联，严禁反向注入内环流量。
- 诊断快照零额外网络开销；TURN 不可用永不阻断入房，自身隔离绝不归咎健康房间。

## 测试
- `__tests__/LinkStateRouter.test.ts`：64 节点动态扩容与亚毫秒 Bellman–Ford、普通观众零中继隔离、对称 NAT 与 IPv6 桥接、防环 TTL 与快切。
- `__tests__/SpectatorDistributionTree.test.ts`：房主扇出溢出级联 PC 观众、断链 `< 500ms` 重挂、单点 TURN 兜底与单向防护。
- `__tests__/RelayResilienceAdvisor.test.ts`：三段式大厅预警、`< 2s` 最后中继抢救/TURN 保活、自身隔离精准归因与房主掉线迁移判定。
