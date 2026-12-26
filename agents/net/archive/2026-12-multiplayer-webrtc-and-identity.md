# 联机与身份域历史归档 · 2026-12（直连 MQTT Trickle-ICE、去 mDNS 化与复杂网络混沌加固）

> 归档自 `agents/TODO.md` Wave 1–7D 及 2026-12-27 收口波次（已全部合入主线并实机验图）。当前有效联机约定见 [conventions.md](../notes/conventions.md)。

## 1. 统一多人联机、Proto3 4 通道与身份安全基线（Wave 1–7C）
- **Proto3 `0.13.0` 4 通道 WebRTC DataChannel**：完成 `ch0-pose` / `ch1-state` / `ch2-combat` / `ch3-control` 前后端同源生成与双向版本拦截（`VERSION_LOCAL_OUTDATED` vs `VERSION_REMOTE_OUTDATED`）。
- **Ed25519 PKCS#8 PEM 身份与惰性建档**：实装纯 JS RFC 8032 Ed25519 签名、标准 `.pem` 导入导出（导入必设昵称校验，WT-39）、12 位分组纯数字 UID（`#7CE6FC`）与仅在确认建房/加房时触发的惰性建档；一键清缓存硬豁免身份私钥。
- **客机全量交互与免刷新自动发现（Wave 7C）**：补齐客机买活（`F1`）、免费复活（`Y`）、`O`/`H` 补给兑换、`P` 性能、`F` 能量机关、单倍扣血与权威弹药/热量同步、切过洞车不陷地、重置同步与非比赛离线归「未参战」；加入比赛 1.4s 自动发现直入 3D 观战无中间页；交互式可缩放拓扑图去除顶部图例条并直标链路延迟。

## 2. 核心联机架构收口与复杂网络加固（WT-45, 46, 49, 55, 60, 61）
- **WT-45 & WT-46（公平性同步、代理房主去重与幽灵车清零）**：
  - 房间内切赛场/开关联机自动重置对应公平性默认矩阵并同步全员；
  - 原房主离线且本机即为下一顺位代理房主时直接提示本机接任，不重复弹「正在切换…」；
  - 以房间在线成员表为唯一权威周期收敛机器人在线态，彻底根治 2 人切席/断连遗留无主幽灵战车且重置消不掉的问题。
- **WT-49（`c59b42c` · 房主选举防脑裂）**：修复云端 CI 4 项单测并根治 `hostElection.ts` 未完成握手成员抢选房主的脑裂隐患。
- **WT-55（`7e8f214` · 自研直连 MQTT Trickle-ICE 信令与消除客机假冒房主 P0）**：
  - 根治 `HudRoomPanel` 在 `roomMembers=[]`（尚未连上房主）时伪造 `isOwner: true`、`joinRoomByCode` 未握手即标 `connected` 的 P0 缺陷；
  - 根治 `trystero` 硬编码 `4.8s prunePendingOffer < 5.0s iceTimeout` 叠加国外 STUN 超时导致的跨网 100% 握手自杀，自研 `DirectMqttSignalingTransport`（W3C Perfect Negotiation + 实时 Trickle ICE）并升级国内可达 STUN 池；禁用 `BroadcastChannel` 双独立 Chrome 走公网 `broker.emqx.io` 实测双向通联与验图通过。
- **WT-60（`b256e2b` · 移除 mDNS 与桌面内嵌局域网 Web 服）**：全端联机彻底收口为纯信令 + WebRTC（利用 ICE `host` 候选天然保留同局域网直连），使 `.NET 8` 引擎严格仅绑定 `127.0.0.1` 回环，彻底消除 `0.0.0.0:5353` / `0.0.0.0:18088` 监听与 Windows 防火墙弹窗。
- **WT-61（`9ce9f32` · 7 项复杂网络实战缺陷修复与混沌测试套件）**：加固复杂 NAT/ICE 重启、覆盖网多跳中继切换、局中状态检查点与离线恢复、单调纪元反熵收敛，并补齐自动化 NAT/丢包/中继/离线/房主迁移混沌测试套件。
- **独立预研原型保留**：多跳覆盖网二期原型（动态扩容、禁普通观众中继、外环只读观战分发树与三段式断链降级，15/15 单测绿）暂留隔离预研，详见 [agents/future/notes/overlay-mesh-routing-rfc.md](../../future/notes/overlay-mesh-routing-rfc.md)。
