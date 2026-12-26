# web/src/net

全端统一联机与本地引擎通信层，涵盖 Proto3 编解码、Direct-MQTT / WebRTC 4 通道 P2P 传输、信令池、双模式 TURN、全网格路由与房主迁移、同源 `BroadcastChannel` 与本地引擎客户端。

## 关键入口文件
- `UnifiedMultiplayerManager.ts`：联机总编排器，整合 WebRTC 房间、Direct-MQTT 公共大厅目录、`BroadcastChannel` 同机房间去重、`SMROOM-` 分享码解析、Ch3 `SMA1` 身份握手与直控规则门禁。
- `WebRtcRoomTransport.ts` & `transport/DirectMqttSignalingTransport.ts`：4 条 DataChannel（`ch0-pose`..`ch3-control`）与 Direct-MQTT / Nostr WSS 信令封装。
- `WebRtcPathDiagnosis.ts`：基于 `RTCPeerConnection.getStats()` 的路径诊断（`lan-direct`/`ipv6-direct`/`ipv4-stun`/`turn-relay`）。
- `HostMigrationController.ts` & `mesh/`：全网格可达性探测（`SMM1`）、心跳/检查点同步、代理房主确定性选举、原房主验签回归与覆盖网络路由/观战分发树。
- `ProtoCodec.ts`：基于 `proto-descriptor.json` 的 Proto3 `0.13.0` 编解码与通道路由。
- `RelayPool.ts` / `TurnCredentialResolver.ts`：MQTT/Nostr WSS 信令池测速，以及 `cf-functions` 与 `host-local-secret` 双模式 TURN 凭证解析。
- `LocalEngineClient.ts` / `BroadcastChannelRoomTransport.ts` / `RemoteRobotSyncAdapter.ts`：本机 `SimMaster.Engine` WS（`18740..18744`、操作权租约、`SMIC`/`SMLD` 二进制帧）、同机多标签页传输与远端车平滑插值同步。

## 契约与不变量
- 握手强校验 `app_version == "0.13.0"`；所有通道索引严格遵循 `proto/README.md`。
- WebRTC 仅传输纯 Proto3 / 控制帧，严禁阻塞房主实时时钟。

## 依赖边界与测试
- **上游依赖**：`@/contracts`、`@/identity`、`protobufjs`、`trystero`。
- **禁止依赖**：不依赖 `render/`、`ui/` 或 `store/`。
- **测试**：`__tests__/*.test.ts` 与 `mesh/__tests__/*.test.ts`。
