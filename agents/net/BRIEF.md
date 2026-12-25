# Net & Identity Domain Brief
> **必读约定**：开工前先读 [用户约定与防再犯清单](notes/conventions.md)。
- 负责统一多人联机（Trystero MQTT+Nostr 信令池 + 自定义中继探测 + 4 通道 WebRTC DataChannel + 连接路径与 RTT 诊断 + 双模式 TURN + 离线 mDNS 房间合并 + 局域网 WS 客户端）。
- 负责单机零打扰、联机惰性创建的 WebCrypto 私钥身份码（`SMID-1-...`）与不可伪造公开玩家 ID（`sm1_...`）派生及入房验签。
