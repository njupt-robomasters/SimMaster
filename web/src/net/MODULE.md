# web/src/net

全端统一联机与本地引擎通信层，涵盖 Proto3 编解码、MQTT / Nostr 加密信令、WebRTC 4 通道 P2P 传输、信令池、双模式 TURN、全网格路由与房主迁移、同源 `BroadcastChannel` 与本地引擎客户端。

## 关键入口文件
- `UnifiedMultiplayerManager.ts`：联机总编排器，整合 WebRTC 房间、Direct-MQTT 公共大厅目录、`BroadcastChannel` 同机房间去重、`SMROOM-` 分享码解析、Ch3 `SMA1` 身份握手与直控规则门禁。
- `MultiplayerSessionBridge.ts`：桥接 `UnifiedMultiplayerManager` 与 `WebLocalSession` / `RefereeEngine2027`，驱动 30 Hz 位姿、10 Hz 权威 `MatchTick`、5 Hz 静置弹丸、开火/命中、道具与玩家动作同步。
- `WebRtcLobbyDirectory.ts` 与 `transport/DirectMqttLobbyClient.ts` 处理大厅预连、真实订阅确认、首轮查询和重连。房间目录独立于 TURN 和 WebRTC。
- `WebRtcRoomTransport.ts` 与 `transport/DirectMqttSignalingTransport.ts` 承载房间信令和 4 条 DataChannel（`ch0-pose`..`ch3-control`）。
- `transport/RoomSignaling.ts` 通过 `SignalingEnvelope.ts` 统一认证与去重，由 `MqttSignalingAdapter` 和 `NostrSignalingAdapter` 收发逻辑话题。
- 房主通过可靠 Ch3 向已验成员定向轮换信令凭据。保持各条 DataChannel 与房规，公开房间目录只更新锁标。
- `WebRtcPathDiagnosis.ts`：基于 `RTCPeerConnection.getStats()` 的路径诊断（`lan-direct`/`ipv6-direct`/`ipv4-stun`/`turn-relay`）。
- `HostMigrationController.ts` 与 `migration/` 负责 Ch3 检查点、严格多数签票租约（`AuthorityLease`）、失联冻结与信令冲突证据（`RoomConnection`）、签名离房及回执（`RoomDeparture`）、原房主验签回归。
- `multiplayer/`（`roomShareAndDirectory.ts`、`peerAuthProtocol.ts`、`multiplayerStateSync.ts`）& `sync/`（`ArenaMapCodec.ts`、`AuthoritativeRoomStore.ts`）：分享码与大厅融合、Ch3 身份鉴权、权威房间状态与赛场/席位线格式映射。
- [`mesh/`](mesh/MODULE.md)：双层信任覆盖网络路由、只读观战分发树与三段式降级诊断。
- `ProtoCodec.ts`：基于 `../contracts/proto-descriptor.json` 的 Proto3 `0.13.0` 编解码与通道路由。
- `RelayPool.ts` / `relayProbe.ts` / `TurnCredentialResolver.ts`：MQTT/Nostr WSS 信令池测速，以及 `cf-functions` 与 `host-local-secret` 双模式 TURN 凭证解析。
- `LocalEngineClient.ts` / `BroadcastChannelRoomTransport.ts` / `RemoteRobotSyncAdapter.ts`：本机 `SimMaster.Engine` WS（`18740..18744`、操作权租约、`SMIC`/`SMLD` 二进制帧）、同机多标签页传输与远端车平滑插值同步（`remotePosePacking.ts`）。

## 契约与不变量
- 资产请求由 `EngineHttpClient` 附带 Bearer 与握手签发的 `X-SimMaster-Client`，不允许重定向。控制权撤销中止传输，`LocalEngineClient.prepareAssets()` 与原生服务共享当前场景的提交结果。
- `multiplayer/CombatRelay.ts` 按发射者与线上弹号匹配。射击、命中逐包记账，常规发布合至下一帧。Ch1 落点按完整包 1,100 B 分批，同一 Ch1/Ch2 转发包复用编码。
- `LocalEngineClient` 与引擎协议共用 MCU DTO。切换后端时丢弃旧会话的迟到位姿，防止错用旧板卡与采样。
- 握手强校验 `app_version == "0.13.0"`；所有通道索引严格遵循 `proto/README.md`。
- WebRTC 仅传输纯 Proto3 / 控制帧，严禁阻塞房主实时时钟。

## 依赖边界与测试
- **上游依赖**：`@/contracts`、`@/identity`、`protobufjs`、`@noble/ciphers`、`@noble/secp256k1`（`trystero` 仅开发期类型）。
- **禁止依赖**：不依赖 `render/`、`ui/` 或 `store/`。
- **测试**：`__tests__/*.test.ts` 与 `mesh/__tests__/*.test.ts`。
