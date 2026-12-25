# web/src/net

全端统一联机与本地引擎通信层，涵盖 Proto3 编解码、WebRTC 4 通道 P2P 传输、信令池、双模式 TURN、全网格房主迁移、局域网 WS 与本地引擎客户端。

## 关键入口文件
- `UnifiedMultiplayerManager.ts`：联机总编排器，整合 WebRTC 房间、公共大厅目录、离线 mDNS / LAN WS 房间去重、`SMROOM-` 分享码解析、Ch3 `SMA1` 身份握手与直控规则门禁。
- `WebRtcRoomTransport.ts` & `WebRtcPathDiagnosis.ts`：基于 Trystero 的 4 条 DataChannel（`ch0-pose`..`ch3-control`）封装与 `RTCPeerConnection.getStats()` 路径诊断（`lan-direct`/`ipv6-direct`/`ipv4-stun`/`turn-relay`）。
- `HostMigrationController.ts`：全网格可达性探测（`SMM1`）、房主心跳/检查点同步、断线代理房主确定性选举及原房主加密验签回归。
- `ProtoCodec.ts`：基于 `proto-descriptor.json` 的 Proto3 `0.13.0` 编解码与通道路由。
- `RelayPool.ts` / `TurnCredentialResolver.ts`：MQTT/Nostr WSS 信令池测速，以及 `cf-functions` 与 `host-local-secret` 双模式 TURN 凭证解析。
- `LocalEngineClient.ts` / `LanWsClient.ts` / `RemoteRobotSyncAdapter.ts`：本机 `SimMaster.Engine` WS（`18740..18744`、操作权租约、`SMIC` 工业相机帧）、局域网 WS 与远端车平滑插值同步。

## 契约与不变量
- 握手强校验 `app_version == "0.13.0"`；所有通道索引严格遵循 `proto/README.md`。
- WebRTC 仅传输纯 Proto3 / 控制帧，严禁阻塞房主实时时钟。

## 依赖边界与测试
- **上游依赖**：`@/contracts`、`@/identity`、`protobufjs`、`trystero`。
- **禁止依赖**：不依赖 `render/`、`ui/` 或 `store/`。
- **测试**：`__tests__/{ProtoCodec,WebRtcPathDiagnosis,TurnCredentialResolver,HostMigrationController,RemoteRobotSyncAdapter,LocalEngineAndLanWs,UnifiedMultiplayerManager}.test.ts`。
