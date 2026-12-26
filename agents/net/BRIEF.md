# Net & Identity Domain Brief
> **必读约定**：开工前先读 [用户约定与防再犯清单](notes/conventions.md)；历史归档见 [archive/](archive/2026-12-multiplayer-webrtc-and-identity.md)。
- 负责统一多人联机：自研直连 MQTT WebSocket Trickle-ICE 信令（`DirectMqttSignalingTransport`，W3C Perfect Negotiation）+ 国内 STUN 池 + 双模式 TURN + 4 通道 WebRTC DataChannel（Proto3 `0.13.0`）+ 覆盖网中继/链路拓扑诊断 + 复杂网络混沌测试（**无 mDNS、无内嵌局域网 Web 服**，同局域网经 WebRTC ICE `host` 候选自然直连）。
- 负责单机零打扰、确认创建/加入时惰性创建的 Ed25519 PKCS#8 PEM 私钥身份与 12 位分组纯数字 UID（底层完整公钥验签防冒充）。
