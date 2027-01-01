# web/src/net

负责公开大厅、星型联机、比赛同步与本地引擎通信。实现按[硬契约第 2 节](../../../docs/specs/ARCHITECTURE-CONTRACT.md)和[联机约定](../../../docs/specs/conventions/net.md)验收。

## 连接与身份

- [UnifiedMultiplayerManager](UnifiedMultiplayerManager.ts) 编排进退、换主与重连，隔离本机卡顿和进场加载，原房主同步进场后自动收回。上层只用 [ILobbyDirectory](ILobbyDirectory.ts) 和 [IRoomTransport](IRoomTransport.ts)，[NetworkProvider](NetworkProvider.ts) 组装具体实现。
- [DumbMqttBus](DumbMqttBus.ts) 并行收发，逐节点验 SUBACK、探活与退避重连。[RelayPool](RelayPool.ts) 仅存 MQTT 地址。[MqttLobbyDirectory](MqttLobbyDirectory.ts) 按版本和房号合并公开房间。
- [WebRtcMqttTransport](StarRtcTransport.ts) 处理五种明文信令，重发 SDP 时补齐已收集的 ICE。客机只连房主。路径和 RTT 取选中候选对。[TurnCredentialResolver](TurnCredentialResolver.ts) 与大厅共享预取，建连前缓存未命中最多等 2 秒，失败沿用 STUN。
- [SimpleRoomCore](SimpleRoomCore.ts) 决定接任、提示与在线状态。只有永久房主可移交所有权，代理只转交当前房主身份。换主至 WELCOME 期间保留最近的名册并暂停选举与写入。仅 [netConstants](netConstants.ts) 定义断流、信令离线和建连三个超时。
- [join](multiplayer/join.ts) 绑定房号与双方会话盐，房主从公钥派生 UID。仅通过 Ch3 验证的新会话可接管旧席位。刷新只在本页保存房号和密码摘要。

## 比赛与本机

- [RoomMembership](multiplayer/RoomMembership.ts) 维护名册与房间元数据。[RoomActions](multiplayer/RoomActions.ts) 在房主侧核权、改名、切图并提交席位和规则。大厅与房内共用[房名规则](../contracts/NetworkTypes.ts)。选车只传合规车型 ID，各端自行提供车体，ZIP 与 MCU 扩展不进房间协议。
- [MultiplayerStateSync](multiplayer/multiplayerStateSync.ts) 处理认证后的包。[ProtoCodec](ProtoCodec.ts) 依 [Proto3 单源](../../../proto/README.md) 编解码信封，[wire](wire/) 存放消息类型、默认值、22 字节位姿与协议版本校验 `0.13.0`。
- [MultiplayerSessionBridge](MultiplayerSessionBridge.ts) 绑定房间、驱动四通道与后台补帧。[RoomMatchSync](sync/RoomMatchSync.ts) 在换主、切图和重置时校验代次并恢复赛况。[RoomMatchPublisher](sync/RoomMatchPublisher.ts) 按 2/10 Hz 发布[裁判快照](sync/buildMatchTick.ts)，比赛钟和音乐以房主为准。
- [RoomRobotSync](sync/RoomRobotSync.ts) 按名册对齐远端车辆，发送 30 Hz 位姿与 10 Hz 关节。[RemoteRobotSyncAdapter](RemoteRobotSyncAdapter.ts) 对[校验后的帧](sync/poseFrameDecoder.ts)插值和短时外推。[位姿采样](remotePosePacking.ts) 对超过运动窗口的换位直接采用权威坐标，避免远车碰撞体横扫场地。
- [RoomGameActions](sync/RoomGameActions.ts) 校验裁判、玩家与道具指令。哨兵自主指令经 Ch3 按驾驶席、地图和比赛代次校验。[RoomCombatSync](sync/RoomCombatSync.ts) 以射手和弹号去重，5 Hz 落点由 [CombatRelay](multiplayer/CombatRelay.ts) 按完整包 1100 B 分批。
- [LocalEngineClient](LocalEngineClient.ts) 管理控制权租约与设备命令。[EngineConnection](engine/EngineConnection.ts) 负责探测、配对和握手，[EngineChannel](engine/EngineChannel.ts) 关联 WS 请求与响应并发送 [SMIC、SMLD](engine/sensorFrames.ts)。
- [EngineState](engine/EngineState.ts) 分发快照和 MCU 遥测。切后端丢弃旧会话位姿，渲染票据不进入快照。
- [EngineHttpClient](EngineHttpClient.ts) 上传资产时附 Bearer 与握手签发的 `X-SimMaster-Client`，禁重定向。撤权中止上传，`prepareAssets()` 与原生服务共享场景提交结果。
- 仅精确 `127.0.0.1:端口` 可通过 `POST /v1/session` 获取回环凭据，其他手动地址必须配对。只有独立引擎握手通过才发布 `protocolRegistered`。显式检测优先尝试上次成功的本机端口，然后检测默认范围并去重。

## 依赖与测试

- 不依赖渲染、UI 或应用状态仓库。协议变更同步生成描述符，并更新单测。
- [本地单测](__tests__/) 用虚拟时钟覆盖状态分支。[端到端验收](../../../docs/specs/E2E-VERIFICATION-MATRIX.md) 使用回环哑 MQTT 节点与无头 Chrome。
- [MqttProbe](MqttProbe.ts) 复用 [MqttPackets](MqttPackets.ts) 在独立连接上依次验证 CONNACK、SUBACK 和 PINGRESP。延迟只计一次心跳往返，取消即断开探测连接。
