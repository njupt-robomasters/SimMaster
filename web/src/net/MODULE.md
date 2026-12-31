# web/src/net

负责公开大厅、星型联机、比赛同步与本地引擎通信。实现按[硬契约第 2 节](../../../docs/specs/ARCHITECTURE-CONTRACT.md)和[联机约定](../../../docs/specs/conventions/net.md)验收。

## 连接与身份

- [UnifiedMultiplayerManager](UnifiedMultiplayerManager.ts) 编排进退、换主与重连，隔离本机卡顿和进场加载，原房主同步进场后自动收回。上层只用 [ILobbyDirectory](ILobbyDirectory.ts) 和 [IRoomTransport](IRoomTransport.ts)，[NetworkProvider](NetworkProvider.ts) 组装具体实现。
- [DumbMqttBus](DumbMqttBus.ts) 并行收发，逐节点验 SUBACK、探活与退避重连。[RelayPool](RelayPool.ts) 仅存 MQTT 地址。[MqttLobbyDirectory](MqttLobbyDirectory.ts) 按版本和房号合并公开房间。
- [WebRtcMqttTransport](StarRtcTransport.ts) 处理五种明文信令，重发 SDP 时补齐已收集的 ICE。客机只连房主。路径和 RTT 取选中候选对。[TurnCredentialResolver](TurnCredentialResolver.ts) 与大厅共享预取，建连前缓存未命中最多等 2 秒，失败沿用 STUN。
- [SimpleRoomCore](SimpleRoomCore.ts) 纯函数决定接任、提示与在线状态。仅 [netConstants](netConstants.ts) 定义断流、信令离线和建连三个超时。
- [join](multiplayer/join.ts) 绑定房号与双方会话盐，房主从公钥派生 UID。仅通过 Ch3 验证的新会话可接管旧席位。刷新只在本页保存房号和密码摘要。

## 比赛与本机

- [RoomMembership](multiplayer/RoomMembership.ts) 维护名册与房间元数据。[RoomActions](multiplayer/RoomActions.ts) 在房主侧核权、切图并提交席位和规则。
- [MultiplayerStateSync](multiplayer/multiplayerStateSync.ts) 处理认证后的包。[ProtoCodec](ProtoCodec.ts) 依 [Proto3 单源](../../../proto/README.md) 编解码，协议版本强校验 `0.13.0`。
- [MultiplayerSessionBridge](MultiplayerSessionBridge.ts) 驱动 30 Hz 位姿、10 Hz 关节、2/10 Hz 裁判、5 Hz 落地弹丸、道具、开火与命中。比赛钟和音乐以房主为准。
- [RemoteRobotSyncAdapter](RemoteRobotSyncAdapter.ts) 平滑同步车辆。[CombatRelay](multiplayer/CombatRelay.ts) 以射手和弹号去重，落点按完整包 1100 B 分批。
- [LocalEngineClient](LocalEngineClient.ts) 连接本机引擎 WS，使用控制权租约、`SMIC` 和 `SMLD`。MCU 与引擎共享 DTO，切后端须丢弃旧会话位姿。
- [EngineHttpClient](EngineHttpClient.ts) 上传资产时附 Bearer 与握手签发的 `X-SimMaster-Client`，禁重定向。撤权中止上传，`prepareAssets()` 与原生服务共享场景提交结果。

## 依赖与测试

- 不依赖渲染、UI 或应用状态仓库。协议变更同步生成描述符，并更新单测。
- [本地单测](__tests__/) 用虚拟时钟覆盖状态分支。[端到端验收](../../../docs/specs/E2E-VERIFICATION-MATRIX.md) 使用回环哑 MQTT 节点与无头 Chrome。
