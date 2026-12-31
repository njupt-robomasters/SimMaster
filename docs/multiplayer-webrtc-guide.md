# WebRTC 多人联机部署指南

SimMaster 浏览器端与桌面端共用统一的无服务器 WebRTC 联机架构：通过直连 MQTT WSS / Nostr 信令交换建连信息，优先建立同局域网直连（LAN ICE）或公网直连（IPv6 / IPv4 STUN），默认仅使用 STUN。用户启用自建 TURN 后，可在受限网络下回退至中继。全端共享单一 Proto3 联机契约（[`proto/`](../proto/README.md)，握手强校验版本 `0.13.0`）。

## 联机协议与通道设计

### 4 条逻辑传输通道

每条对等连接复用 4 条专用 WebRTC DataChannel：

| 通道 | 标签 | 传输语义 | 用途 |
| --- | --- | --- | --- |
| `ch0` | `ch0-pose` | 不可靠、无序（`maxRetransmits: 0`） | 30 Hz 机器人高频位姿与 10 Hz 关节帧 |
| `ch1` | `ch1-state` | 不可靠、无序（`maxRetransmits: 0`） | 裁判 `MatchTick`、延迟探测 Ping 与落地弹丸状态 |
| `ch2` | `ch2-combat` | 可靠、无序 | `FireShot` 开火事件与 `HitReport` 命中上报 |
| `ch3` | `ch3-control` | 可靠、有序 | 握手校验、加密身份验签、房管指令、`RoomEvent`、`SightState` 与房主迁移控制帧 |

### 实时时钟与本机降速隔离

房主维护全局权威比赛时钟，各客户端独立步进本机机器人并上报位姿。当某台设备因算力或单片机负载出现掉速时，仅该设备本机机器人按实际步进比率放慢，不会阻塞或拉慢房主与同场其他战车。

## 无账号加密身份体系

- **按需生成**：单人模式不要求创建身份；首次进入联机大厅时输入昵称，在本地自动生成非对称密钥对（优先 `Ed25519`，不支持的环境自动采用 `ECDSA-P256`；非 HTTPS 局域网 IP 访问自动采用 `HMAC-SHA256-LAN`）。
- **确定性 12 位 UID**：对公钥完整 SHA-256 摘要取模生成全端唯一的 12 位分组数字 ID（如 `4829-1034-7261`）。
- **独立密钥保险库**：私钥保存在独立的 IndexedDB 数据库（`simmaster-identity-vault`），清理网页资产或日志缓存时不会丢失身份。
- **跨设备迁移**：支持导出/导入标准 RFC 7468 PKCS#8 PEM 私钥文本（`-----BEGIN PRIVATE KEY-----`），同时兼容 `SMID-1-` 身份码导入。
- **防冒充握手**：入房及原房主回归时在 `ch3-control` 执行随机 Challenge-Response 验签（`SMA1` 协议帧）。

## 建房、发现与加入方式

联机大厅通过以下方式发现并加入房间：

1. **WebRTC 公开大厅与 6 位房间号**：通过直连 MQTT WSS 大厅频道实时同步在线房间列表；创建房间自动生成 6 位数字房间号与 `SMROOM-...` 分享码（可内嵌自定义 MQTT/Nostr 信令地址），支持二维码扫码、分享链接与桌面端 `simmaster://join?code=XXXXXX` 协议直达。
2. **局域网直连传输**：同局域网设备在完成信令握手后，WebRTC ICE 自动优选局域网主机候选地址（`lan-direct`）直连通信，游戏数据直接在局域网内低延迟转发。
3. **同机多标签页协作**：同一浏览器的多个标签页支持通过本地 `BroadcastChannel` 快速发现与互通，便于本机双视角调试。

> **直控规则门禁**：当房间规则关闭「允许游戏直控（`allowDirectControl = false`）」时，只有连接本地引擎并具备单片机仿真能力的客户端可进入参赛席位；纯浏览器访客将自动进入观战席，并可随时通过桌面端接管。

## 信令中继池配置

WebRTC 建连阶段通过直连 MQTT WSS（以及可选 Nostr WSS 信令池）交换 SDP 与 ICE 候选（游戏业务数据均经 WebRTC DataChannel 传输，不经过信令服务器）：

- **默认 MQTT WSS 中继**：`wss://broker.emqx.io:8084/mqtt`、`wss://broker.hivemq.com:8884/mqtt`、`wss://test.mosquitto.org:8881/mqtt`
- **默认 Nostr WSS 中继**：`wss://relay.damus.io`、`wss://nos.lol`、`wss://yabu.me/v2`、`wss://relay.nostr.band`、`wss://relay.primal.net`

可在设置界面中实时测速、启停或添加战队自建的 `wss://` / `ws://` 信令地址；生成的 `SMROOM-...` 分享码会自动携带启用的自定义中继列表。

## STUN、路径诊断与双模式 TURN 部署

### 内置 STUN 与实时连接路径诊断

客户端默认配置国内外 STUN 节点（`stun.miwifi.com:3478`、`stun.qq.com:3478`、`stun.cloudflare.com:3478`、`stun.l.google.com:19302`），并通过 `RTCPeerConnection.getStats()` 实时诊断每条对等链路的实际路径与 RTT：

- `lan-direct`：同局域网 ICE 直连（RFC 1918 / Link-Local / 浏览器本地主机候选）
- `ipv6-direct`：公网 IPv6 端到端直连
- `ipv4-stun`：IPv4 NAT 穿透直连（`srflx` / `prflx`）
- `turn-relay`：对称型 NAT / 严格防火墙下的 TURN 中继转发

### 自建 `coturn` 服务器

当双方均处于校园网对称 NAT 或严格企业防火墙后无法直连时，建议部署一台 `coturn` 中继。仓库提供标准配置模板 [`functions/coturn.conf.example`](../functions/coturn.conf.example)：

```ini
listening-port=3478
tls-listening-port=5349
fingerprint
use-auth-secret
static-auth-secret=REPLACE_WITH_STRONG_RANDOM_SECRET
realm=turn.example.com
total-quota=100
stale-nonce=600
no-multicast-peers
no-loopback-peers
min-port=49152
max-port=65535
```

确保服务器防火墙放行 `3478/udp`、`3478/tcp`、`5349/tcp`（TLS）以及 `49152-65535/udp` 媒体中继端口。

### 模式 1：Cloudflare Pages Functions 临时凭证签发（`cf-functions`）

适合公网托管站点与桌面端统一使用，不在前端暴露任何长期密钥。仓库内置 [`functions/api/turn-credentials.ts`](../functions/api/turn-credentials.ts) 支持两种后端（均签发 3600 秒短效临时凭证，强制 `Cache-Control: no-store`）：

1. **Cloudflare Realtime TURN（推荐，免运维）**：
   - 在 Cloudflare Dashboard → **Realtime → TURN Server** 创建 TURN Key，记录 **Key ID** 与 **API Token**（仅显示一次）。
   - 在 Cloudflare Pages 项目的 **Settings → Environment variables**（**Production** 与 **Preview** 均需配置，Token 选 Encrypt）添加：
     - `CF_TURN_KEY_ID`：Realtime TURN Key ID
     - `CF_TURN_API_TOKEN`：Realtime TURN API Token
2. **自建 `coturn`（HMAC-SHA1，可单独使用或作为 CF Realtime 兜底）**：
   - 在同一环境变量页添加：
     - `TURN_SHARED_SECRET`：与 `coturn.conf` 一致的 `static-auth-secret`
     - `TURN_URLS`：逗号分隔的节点列表，如 `turn:turn.example.com:3478?transport=udp,turns:turn.example.com:5349?transport=tcp`
3. **可选防滥用**：`TURNSTILE_SECRET_KEY` 仅在前端已接入 Turnstile 令牌时配置；未接入前请留空，否则请求会被 `403 TURNSTILE_REQUIRED` 拦截。
4. **开启构建与部署开关**：将 GitHub Actions **仓库变量（Repository variables）** `VITE_ENABLE_CF_TURN` 设为 `true`（桌面端非 HTTP(S) 来源默认回退请求 `https://simmaster.pages.dev/api/turn-credentials`，自定义托管域名可通过 `VITE_CF_TURN_ORIGIN` 覆盖）。开启后下次 PR 预览或发布会同时部署 `functions/` 并默认启用 `cf-functions`（仍优先直连，穿透失败才走中继）；未开启时隐藏该入口，旧 `cf-functions` 配置自动回退为「仅 STUN」。

### 模式 2：房主本地密钥签发（`host-local-secret`）

适合战队内部自用，无需部署任何后端签发接口：

1. 在房主端网络设置选择 `host-local-secret`，填入自建 `coturn` 的 `turn:` / `turns:` 地址、`static-auth-secret` 与凭证有效期（秒）。
2. 房主浏览器直接通过 WebCrypto HMAC-SHA1 签发有时效的临时 ICE 凭证并下发给本场连接，无需在公网部署额外 API。

## 全网格房主迁移与原房主回归

WebRTC 房间采用全网格连接与确定性房主容错机制（`SMM1` 控制帧）：

1. **连通性探测与检查点**：成员每 `1.5 s` 交换全网格可达表与 RTT；房主每 `1 s` 发送心跳、每 `2 s` 同步完整房间权威检查点（比赛状态、控制度小数、规则、战车参数、道具与成员列表）。
2. **自动选举接管**：若房主心跳超时 `3.5 s`，在线成员基于可达人数最多、平均 RTT 最低等确定性规则选出代理房主，递增 `authorityEpoch` 并无缝续跑比赛；若存在部分节点不可达，界面展示局部网状降级提示。
3. **原房主安全回归**：原创建者（绑定原始 `publicPlayerId`）重连后发起回归请求，由当前代理房主下发加密挑战，验签通过后移交最新检查点与权威控制权。

## 局域网与内网部署建议

在赛场或实验室局域网环境中：

1. **同局域网低延迟直连**：同网段成员建房或入房后，WebRTC ICE 会自动协商 `lan-direct` 局域网直连通道，实际对局流量仅在局域网内传输。
2. **封闭内网自建信令与中继**：在无公网或受限校园网环境中，可在内网服务器部署轻量 MQTT WSS Broker（如 EMQX / Mosquitto）及 `coturn`，在网络设置中填写内网信令与 TURN 地址后，生成的 `SMROOM-...` 分享码会自动携带自定义配置。

## 常见网络问题排查

- **长期停留在 `connecting`**：优先检查所在校园网/路由器是否开启 AP 隔离；跨公网双方若均为对称 NAT，请配置 TURN（模式 1 或模式 2）。
- **非 HTTPS 局域网 IP 访问**：使用 `http://192.168.x.x:8080` 等局域网地址访问时，身份模块自动切换至 `HMAC-SHA256-LAN` 签名方案，不影响联机与缓存；若需浏览器 WebGPU 与完整 WebCrypto `Ed25519`，建议使用 `localhost` 或配置 HTTPS。
- **信令中继连接超时**：在联机设置中执行中继池一键测速，关闭不可达的公共中继，或填入内网/自建 MQTT WSS 地址。
