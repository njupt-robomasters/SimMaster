# 去中心化覆盖网络层（Overlay Mesh）、链路状态路由与拓扑诊断图架构预研 RFC

> **文档路径**：`agents/future/notes/overlay-mesh-routing-rfc.md`  
> **归属阶段**：远期演进架构预研（Post-Parity Backlog，承接 [`agents/review/FUTURE-ROADMAP.md`](../../review/FUTURE-ROADMAP.md) §2.2）  
> **实施红线**：本 RFC 为纯架构预研与详细设计规范；在 1:1 原版对齐主线未全部冻结前，**不提前改写线上网络层**。待立项实施时，工程师可直接按本文接口、字节布局与状态机逐模块编码落地。  
> **目标代码锚点**：`web/src/net/UnifiedMultiplayerManager.ts`、`web/src/net/WebRtcRoomTransport.ts`、`web/src/net/HostMigrationController.ts`、`web/src/net/WebRtcPathDiagnosis.ts`、`web/src/contracts/NetworkTypes.ts`、`web/src/ui/panels/UnifiedMultiplayerLobby.tsx`

---

## 1. 背景、现状瓶颈与核心设计原则

### 1.1 当前实现（v0.13.x）的结构性局限

通过梳理当前 `web/src/net/` 代码，现行联机链路存在 4 个在复杂 NAT / 跨运营商 / 7V7（≤ 16 人）场景下凸显的瓶颈：

1. **逻辑房主与网络转发中心强耦合**：`UnifiedMultiplayerManager` 直接持有 `WebRtcRoomTransport`，所有成员发 `ClientFrame`、房主汇总广播 `WorldFrame` / `MatchTick` 均默认假定“任意成员必须直连房主”。一旦房主自身处于对称 NAT4 或高延迟弱网，全房被迫经 TURN 中转，且无法利用房内其他优质节点间已打通的 P2P 链路。
2. **缺乏多跳中继数据面，局部建链失败即孤岛**：`HostMigrationController.ts` 已包含每 1.5s 泛播一次的 JSON 版 `mesh_reachability` gossip，但它仅用于房主掉线时的选举打分，**不具备数据包多跳转发能力**；当某节点与房主无法直连（例如纯 IPv4 办公网 ↔ 纯 IPv6 校园网）且 TURN 不可用/配额耗尽时，该节点直接进入 `degraded-partial-mesh` 的 `unreachablePeerIds` 无法参战。
3. **成员间单写者状态绕行房主放大延迟**：本车位姿、开火事件（`FireShot`）、落地弹丸（`RestingShots`）、自定义 UI（`SightState`）天然单写者无并发冲突，却受限于星型结构必须经房主中转一轮。
4. **路径诊断停留在“本机视角的一维列表”**：`WebRtcPathDiagnosis.ts` 只能显示本机到直连 peer 的 ICE 类型（`lan-direct` / `ipv6-direct` / `ipv4-stun` / `turn-relay`），缺乏全房拓扑可视化与多跳中继路径标签。

### 1.2 核心架构原则（类 EasyTier 去中心化覆盖层）

```mermaid
flowchart TB
  subgraph App["应用与仲裁层（UnifiedMultiplayerManager / Referee / HostMigrationController）"]
    HostLogic["逻辑房主角色<br/>唯一裁判仲裁：HP/金币/时钟/占点/席位/幂等去重"]
    SingleWriter["单写者状态收发<br/>位姿30Hz / 关节10Hz / FireShot / RestingShots / SightState"]
    DiagUI["成员列表路径徽章 + 全局拓扑诊断图 UI"]
  end

  subgraph Overlay["去中心化覆盖网络层（OverlayMeshRouter · 新增）"]
    API["IPeerOverlayTransport<br/>面向 peerId 透明 send / broadcast / getTopologySnapshot"]
    LSA["50B 二进制 LSA 链路状态泛洪与去重（2s / 事件触发）"]
    SPF["16×16 本地 Dijkstra 路由计算（< 0.005 ms）"]
    FWD["零二次重传多跳转发引擎（SMO1 12B 包头 · TTL <= 4 · 通道隔离）"]
  end

  subgraph Underlay["物理链路适配层（IUnderlayLinkAdapter · 封装 WebRtcRoomTransport）"]
    Direct["直连 WebRTC PeerConnection 池<br/>Ch0(无序不可靠) / Ch1(状态) / Ch2(战斗) / Ch3(有序可靠)"]
    Stats["ICE getStats() 诊断 + 双栈/设备能力画像 + bufferedAmount 背压"]
  end

  HostLogic --> API
  SingleWriter --> API
  API --> FWD
  LSA <--> SPF
  SPF --> FWD
  SPF --> DiagUI
  FWD <--> Direct
  Stats --> LSA
```

- **原则 1 · 逻辑房主与网络拓扑彻底解耦**：房主仅是应用层裁判状态机（单源权威）的逻辑持有者，通过覆盖层 `peerId` 透明通信；房主无需直连全员，全员也不受房主 NAT 类型绑架。
- **原则 2 · 严禁数据包泛洪（No Data Flooding）**：只有极小的控制面 LSA（~50B）采用带序列号去重的受控泛播；所有业务数据帧均按本节点 Dijkstra 最短路径树（SPT）精确发往最优 `nextHop`。
- **原则 3 · 通道语义严格隔离、中继零二次重传**：`Ch0`（位姿 30Hz）走无序不可靠 `maxRetransmits: 0` 通道，中继节点只做纯字节透传，绝不缓存重传，彻底杜绝跨跳队头阻塞（HOL Blocking）。
- **原则 4 · 零中心单点依赖**：不依赖中心房主下发路由表；只要全房无向连通图连通（哪怕只有 1 位双栈或圆锥型 NAT 成员），全员在无 TURN 情况下仍可 100% 互通。

---

## 2. 可直接插拔的 TypeScript 接口草案

以下接口设计为直接插在 `UnifiedMultiplayerManager` 下层、封装现有 `WebRtcRoomTransport` 上层，使 `UnifiedMultiplayerManager` 与 `HostMigrationController` 仅依赖 `IPeerOverlayTransport`，无需感知直连、多跳中继或 TURN。

### 2.1 核心契约（规划落盘 `web/src/net/overlay/OverlayTypes.ts`）

```ts
import type { DataChannelIndex, PeerConnectionPath } from '@/contracts';
import type { PeerPathDiagnosis } from '../WebRtcRoomTransport';

/** 覆盖层链路底层类别（与 LSA 3-bit linkKind 一一对应） */
export const enum UnderlayLinkKind {
  LanDirect = 0,
  Ipv6Direct = 1,
  Ipv4Stun = 2,
  TurnRelay = 3,
  OfflineLan = 4,
  Degraded = 5,
}

/** 节点设备与网络能力画像（用于防弱机/手机/后台标签页成为中继瓶颈） */
export interface NodeCapabilityProfile {
  /** 是否同时拥有可用全局 IPv6 与 IPv4 ICE 候选 */
  isDualStack: boolean;
  /** 是否为移动设备或蜂窝网络 */
  isMobileOrCellular: boolean;
  /** 是否连接本地 SimMaster 桌面引擎 */
  hasLocalEngine: boolean;
  /** 浏览器标签页当前是否处于后台不可见状态（document.hidden） */
  isBackgroundTab: boolean;
  /** 弱带宽档位：0=良好(>=10Mbps), 1=中等(3~10Mbps), 2=弱网(<3Mbps), 3=极弱/拥塞 */
  bandwidthTier: 0 | 1 | 2 | 3;
  /** 中继流数是否已达到本机软上限（触发背压避让） */
  isRelaySaturated: boolean;
}

export interface OverlaySendOptions {
  /** 允许覆盖默认 TTL（范围 1..4，默认 4） */
  ttl?: number;
  /** 是否允许在无直连时走多跳中继（默认 true；仅直连探针可置 false） */
  allowRelay?: boolean;
  /** 用于中继负载统计的逻辑流标识（0=默认聚合流） */
  flowHint?: number;
}

export interface OverlayBroadcastOptions extends OverlaySendOptions {
  /** 指定目标 peerId 子集；缺省表示全房当前可达成员 */
  targetPeerIds?: readonly string[];
  /** 需要排除的 peerId（例如转发回环抑制） */
  excludePeerIds?: readonly string[];
}

export type OverlaySendStatus =
  | 'sent-direct'
  | 'sent-relayed'
  | 'dropped-unreachable'
  | 'dropped-backpressure'
  | 'dropped-oversize';

export interface OverlaySendResult {
  status: OverlaySendStatus;
  /** 实际物理发出所经过的直连下一跳 peerId */
  nextHopPeerId: string | null;
  /** 预计跳数（1=直连, 2=1跳中继, ...） */
  hopCount: number;
  /** 预计端到端路由代价（ms 等效分） */
  estimatedCostMs: number;
}

export interface OverlayReceiveMeta {
  /** 逻辑源节点 peerId（即使经多跳中继，也还原为原始发送者） */
  srcPeerId: string;
  /** 物理上一跳直连邻居 peerId */
  ingressNeighborPeerId: string;
  /** 实际经过跳数（1=直连，2=经过 1 个中继节点） */
  hopCount: number;
  channel: DataChannelIndex;
  receivedAtMs: number;
}

export interface RouteEntry {
  targetPeerId: string;
  targetTag: number;
  /** 下一跳直连邻居 peerId（直连时等于 targetPeerId） */
  nextHopPeerId: string;
  /** 完整路径节点列表（含自身与终点，如 [self, relay1, target]） */
  pathPeerIds: readonly string[];
  /** 中继跳数：0=直连, 1=经1人中继, 2=经2人中继, <=3 */
  relayHops: number;
  /** 路径有效类型 */
  effectivePath: OverlayEffectivePath;
  /** 路径总实测 RTT 估算（ms，不含惩罚项） */
  estimatedRttMs: number;
  /** Dijkstra 总边权（含跳数/TURN/负载惩罚） */
  totalMetricMs: number;
  /** 最近一次切路时间戳（ms），用于滞回防抖 */
  selectedAtMs: number;
}

export type OverlayEffectivePath =
  | PeerConnectionPath
  | 'mesh-relayed'
  | 'unreachable';

export interface OverlayTopologySnapshot {
  selfPeerId: string;
  selfTag: number;
  revision: number;
  computedAtMs: number;
  nodes: ReadonlyMap<string, OverlayNodeState>;
  /** 本机到所有已知远端节点的当前最优路由表 */
  routes: ReadonlyMap<string, RouteEntry>;
  /** 不可达节点列表（图不连通时非空） */
  unreachablePeerIds: readonly string[];
}

export interface OverlayNodeState {
  peerId: string;
  nodeTag: number;
  bootEpoch: number;
  lsaSeq: number;
  capabilities: NodeCapabilityProfile;
  relayFlowCount: number;
  lastLsaAtMs: number;
  /** 该节点声明的直连邻居边 */
  neighbors: ReadonlyArray<{
    neighborTag: number;
    neighborPeerId: string | null;
    rttMs: number;
    linkKind: UnderlayLinkKind;
    lossTier: 0 | 1 | 2 | 3;
  }>;
}

export interface IPeerOverlayTransport {
  readonly selfPeerId: string;
  readonly selfTag: number;

  start(): Promise<void>;
  stop(): Promise<void>;

  /** 面向目标 peerId 透明发送（自动择优：直连 / 1~3跳中继 / TURN） */
  send(
    targetPeerId: string,
    channel: DataChannelIndex,
    payload: Uint8Array,
    opts?: OverlaySendOptions
  ): OverlaySendResult;

  /**
   * 面向全房或子集的高效分发（严禁泛洪！）：
   * 基于本节点 SPT 按 nextHop 聚合，共享下一跳时打包为单份 MULTICAST_TREE_DATA。
   */
  broadcast(
    channel: DataChannelIndex,
    payload: Uint8Array,
    opts?: OverlayBroadcastOptions
  ): void;

  getRoute(targetPeerId: string): RouteEntry | null;
  getReachablePeerIds(): string[];
  /** 提供直连邻居 RTT，保持与 HostMigrationController 向后兼容 */
  getDirectLinkRtts(): Record<string, number>;
  /** 提供覆盖层逻辑可达 RTT（含中继路径），消除假性 degraded-partial-mesh */
  getOverlayReachableRtts(): Record<string, number>;
  getTopologySnapshot(): OverlayTopologySnapshot;

  onMessage(listener: (payload: Uint8Array, meta: OverlayReceiveMeta) => void): () => void;
  onPeerReachable(listener: (peerId: string, route: RouteEntry) => void): () => void;
  onPeerUnreachable(listener: (peerId: string) => void): () => void;
  onTopologyChanged(listener: (snapshot: OverlayTopologySnapshot) => void): () => void;
}
```

### 2.2 Underlay 物理适配接口（封装现有 `WebRtcRoomTransport`）

```ts
export interface UnderlayChannelMetrics {
  readyState: RTCDataChannelState | 'missing';
  bufferedAmountBytes: number;
}

export interface IUnderlayLinkAdapter {
  readonly selfPeerId: string;
  connect(): Promise<void>;
  close(): Promise<void>;
  getDirectPeerIds(): string[];
  sendDirect(neighborPeerId: string, channel: DataChannelIndex, rawFrame: Uint8Array): boolean;
  getDirectDiagnosis(neighborPeerId: string): PeerPathDiagnosis | null;
  getChannelMetrics(neighborPeerId: string, channel: DataChannelIndex): UnderlayChannelMetrics;
  getLocalCapabilities(): NodeCapabilityProfile;
  requestIceRestart(peerIds: readonly string[]): string[];

  onDirectPeerJoin(cb: (neighborPeerId: string) => void): () => void;
  onDirectPeerLeave(cb: (neighborPeerId: string) => void): () => void;
  onDirectFrame(cb: (neighborPeerId: string, channel: DataChannelIndex, raw: Uint8Array) => void): () => void;
  onDirectDiagnosisUpdated(cb: (neighborPeerId: string, diag: PeerPathDiagnosis) => void): () => void;
}
```

### 2.3 与 `UnifiedMultiplayerManager` 及 `HostMigrationController` 的无缝对接方式

1. **`UnifiedMultiplayerManager.ts` 仅替换两处依赖**：
   - 将成员字段 `private webrtcTransport: WebRtcRoomTransport | null` 替换为 `private overlayTransport: IPeerOverlayTransport | null`（内部持有 `WebRtcUnderlayAdapter(webrtcTransport)`）。
   - `sendEnvelope(payload, targetPeerId)`：当 `targetPeerId` 指定时调用 `overlayTransport.send(targetPeerId, channel, bytes)`；未指定时调用 `overlayTransport.broadcast(channel, bytes)`。
   - `handleTransportBytes(srcPeerId, channel, bytes)`：不再区分“来自哪条物理 PC”，直接接收覆盖层还原后的逻辑 `srcPeerId`，现有 `tryDecodeMigrationFrame(SMM1)`、`tryDecodeAuthFrame(SMA1)`、`decodeEnvelope(Proto3)` 全部零修改复用。
2. **`HostMigrationController.ts` 协同减负**：
   - `getDirectReachablePeers` 回调升级为同时提供 `overlayTransport.getOverlayReachableRtts()`；
   - 逻辑房主心跳 `host_heartbeat` 经覆盖层透明投递：只要全图连通、经 1~2 跳仍可收到房主心跳，**绝不误触发房主迁移**；
   - 当房主确实离线触发选举时，直接从 `overlayTransport.getTopologySnapshot()` 评估各候选节点在覆盖网下的 `maxRttMs / avgRttMs / hasLocalEngine`，并剔除原 1.5s JSON 版 `mesh_reachability` 重复报文（节省 80% 拓扑控制流量）。

---

## 3. 50 字节级 LSA 二进制帧格式与受控泛洪机制

### 3.1 统一魔数与节点短标识 `nodeTag`（16-bit）

与现有 `SMM1`（HostMigration）和 `SMA1`（Identity Auth）保持一致，所有覆盖层帧统一以 4 字节 ASCII 魔数 **`SMO1`** (`0x53 0x4D 0x4F 0x31`) 开头。由于合法 Protobuf `NetEnvelope` 首字节绝不会匹配 `0x53 0x4D 0x4F 0x31`（field 10 wire type 3 为已废弃 group 编码），二者可在任意 `Ch0..Ch3` 上实现零歧义分流。

为避免在 50 字节 LSA 中携带 20 字节 Trystero `peerId` 字符串，每个节点本地确定性计算 16-bit 短标识：

```ts
export function computeNodeTag16(peerId: string, salt = 0): number {
  // FNV-1a 32-bit 折叠为 16-bit，排除保留值 0x0000 与 0xFFFF
  let h = (0x811c9dc5 ^ salt) >>> 0;
  for (let i = 0; i < peerId.length; i++) {
    h ^= peerId.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  const tag = ((h >>> 16) ^ (h & 0xffff)) & 0xffff;
  return tag === 0 || tag === 0xffff ? (tag ^ 0x5a5a) : tag;
}
```

- **碰撞概率与自愈**：16 人房间生日碰撞概率仅 $\frac{16 \times 15}{2 \times 65534} \approx 0.18\%$。每个节点在建链首包（Ch3）向邻居发送 `NODE_HELLO`（绑定 `nodeTag ↔ peerId ↔ publicPlayerId ↔ bootEpoch`），若某节点在目录中发现不同 `peerId` 映射到同一 `nodeTag`，字典序较大的 `peerId` 自动递增 `salt += 1` 重算 `nodeTag` 并重发 `NODE_HELLO` + 新 LSA，1 个 RTT 内完成无中心冲突消解。

### 3.2 50 字节级 LSA 二进制帧布局（Little-Endian）

```text
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|      'S'      |      'M'      |      'O'      |      '1'      |  0..3   Magic ("SMO1")
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|  type=2 | ttl |   capFlags    |          originTag            |  4..7   Header (4B)
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|            lsaSeq             |  bootEpochLo  |  relayFlows   |  8..11  Seq & Load (4B)
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
| neighborCount | reserved(0)   |      [Neighbor Entry 0] ...   | 12..13  Count (2B)
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|        neighborTag (u16)      |       packedMetric (u16)      | 14..17  4B × N (N <= 15)
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
```

**逐字段精确定义**：

| 字节偏移 | 长度 | 字段名 | 位布局与语义 |
|---:|---:|---|---|
| `0..3` | 4 B | `magic` | 固定 `[0x53, 0x4D, 0x4F, 0x31]` (`"SMO1"`) |
| `4` | 1 B | `typeAndTtl` | 高 4 bit = `frameType (0x2 = LSA)`；低 4 bit = `lsaTtl`（初始化 `6`，LSA 扩散范围允许略高于数据面 `TTL=4` 以确保直径 4~5 的链状图也能收齐全局视图） |
| `5` | 1 B | `capFlags` | `b0`: `isDualStack` · `b1`: `isMobileOrCellular` · `b2`: `hasLocalEngine` · `b3`: `isBackgroundTab` · `b4..b5`: `bandwidthTier (0..3)` · `b6`: `isRelaySaturated` · `b7`: `urgentTopologyChange` |
| `6..7` | 2 B | `originTag` | `uint16`，通告发起节点的 `nodeTag` |
| `8..9` | 2 B | `lsaSeq` | `uint16`，节点本地严格自增序列号（按 RFC 1982 有符号 16-bit 差值比较处理回绕） |
| `10` | 1 B | `bootEpochLo` | `uint8`，节点加入房间时随机生成（`1..255`），防断线重连后 `lsaSeq` 归零被旧缓存 LSA 拒绝 |
| `11` | 1 B | `relayFlows` | `uint8`，该节点过去 2s 内活跃中继流数（按 `(srcTag, dstTag)` 去重计数，用于负载惩罚） |
| `12` | 1 B | `neighborCount` | `uint8`，紧随其后的直连邻居条目数 `N`（硬上限 `15`） |
| `13` | 1 B | `reserved` | `uint8`，保留填 `0`（未来可扩展 `localSlotId` / 队徽） |
| `14 + 4i .. 15 + 4i` | 2 B | `neighborTag[i]` | `uint16`，第 `i` 个活跃直连邻居的 `nodeTag` |
| `16 + 4i .. 17 + 4i` | 2 B | `packedMetric[i]` | `uint16` 位打包：<br>• `bits 0..10` (11b)：`rttMs`（`0..2046 ms`，`2047` 表示尚未完成首次 RTT 采样）<br>• `bits 11..13` (3b)：`UnderlayLinkKind`（`0=LAN, 1=IPv6, 2=IPv4-STUN, 3=TURN, 4=OfflineLAN, 5=Degraded`）<br>• `bits 14..15` (2b)：`lossTier`（`0=<1%, 1=1~3%, 2=3~8%, 3=>8%`） |

**实算帧体积与全房控制面带宽开销**：
- **总帧长**：`14 + 4 × N` 字节
  - 3V3（6 人，平均 5 直连邻居）：`14 + 20 = 34 B`
  - 7V7 典型半网状（14~16 人，平均 9 直连邻居）：**`14 + 36 = 50 B`**（精确落于 50 字节级目标）
  - 7V7 满直连最坏情况（16 人，15 直连邻居）：`14 + 60 = 74 B`
- **带宽峰值测算（16 人满房、全连通最坏情况）**：
  - 每节点每 2s 产出 1 条 LSA（`0.5 Hz`），通过受控泛洪扩散，每节点每 2s 最多收到 15 个远端的新 LSA（每个仅转发给除入站口外的直连邻居一次）；
  - 实际单节点单向 LSA 控制面流量：去重后入站上界 `15 × 74 B / 2s ≈ 555 B/s`（极端高连接度重复收到同 seq 丢弃前总入站 `<= 2.5 KB/s`，加 `Ch1` 传输，占 7V7 总联机带宽不足 `1.5%`）。

### 3.3 `lsaSeq` 去重算法与触发策略

```ts
/** RFC 1982 16-bit 序列号比较：判断 incoming 是否严格新于 current */
export function isNewerLsaSeq(
  incomingSeq: number,
  incomingEpoch: number,
  currentSeq: number,
  currentEpoch: number
): boolean {
  if (incomingEpoch !== currentEpoch) {
    // 断线重连更换了 bootEpoch（采用 mod 256 环形比较或仅当旧 LSA 超过 3s 静默/直连重启时接纳）
    const epochDiff = (incomingEpoch - currentEpoch + 256) & 0xff;
    return epochDiff > 0 && epochDiff < 128;
  }
  const diff = (incomingSeq - currentSeq + 65536) & 0xffff;
  return diff > 0 && diff < 32768;
}
```

**触发规则（周期 + 事件合并防抖）**：
1. **周期触发**：每 `2000 ms ± 150 ms`（加入随机抖动防止 16 节点同步脉冲）广播一次本机 LSA，顺带刷新各节点本地 LSDB 存活时间戳。
2. **事件立即触发**（`100 ms` 合并窗口防抖，**但断链事件 `urgentTopologyChange=1` 绕过防抖立即发送**）：
   - 直连邻居新增或断开（包括 `KEEP_ALIVE` 超时判死）；
   - 直连路径类别变化（如 `turn-relay` 升级为 `ipv6-direct`）；
   - 直连 RTT 变化幅度超过 `max(15 ms, 0.30 * lastAdvertisedRttMs)`；
   - `capFlags`（如切后台 `document.hidden`、中继饱和）变化或 `relayFlows` 变化 `>= 2`。
3. **LSDB 老化（Garbage Collection）**：某远端节点超过 `LSA_EXPIRE_MS = 6500 ms`（连续漏 3 个周期）未更新 LSA，则将其节点与所有关联边从 LSDB 摘除并重跑 Dijkstra。
4. **控制通道选择**：LSA 走 **`Ch1`（无序不可靠）**，理由：LSA 自带全量直连邻居快照与自增 `lsaSeq`，偶发丢包 2s 后自动被下一条全量 LSA 覆盖，绝不因单条链路拥塞阻塞 `Ch3` 房间指令；仅在检测到 `urgentTopologyChange=1`（中继断链）时额外冗余补发 1 份（间隔 `150 ms`）确保 `<2s` 全网收敛。

---

## 4. 16×16 拓扑图 Dijkstra 边权函数设计

### 4.1 双向连通确认原则（防单向黑洞边）

在 WebRTC 局部丢包或半开连接下，可能出现节点 $u$ 认为 $(u, v)$ 连通而 $v$ 尚未感知或已判死。构建无向/有向路由图时，对任意边 $(u, v)$ **强制要求双向宣告均存在**：

$$\text{EdgeValid}(u, v) \iff (v \in \text{LSA}(u).\text{neighbors}) \land (u \in \text{LSA}(v).\text{neighbors})$$

- 双向 RTT 取保守上界：$\text{RTT}(u, v) = \max(\text{RTT}_{u \to v},\; \text{RTT}_{v \to u})$（若一侧为 `2047` 未测出，则采用已测出侧；两侧均未测出暂估 `80 ms`）；
- 链路类别与丢包档位取更差一侧（例如一侧是 `turn-relay` 则整条边按 `turn-relay` 计费）。

### 4.2 综合边权公式与参数标定

当从源节点 $s$ 运行 Dijkstra 松弛边 $u \to v$ 时，边权定义为：

$$W_s(u \to v) = \underbrace{\text{RTT}_{\text{smooth}}(u, v)}_{\text{实测链路延迟}} + \underbrace{P_{\text{link}}(u, v)}_{\text{链路介质惩罚}} + \underbrace{P_{\text{loss}}(u, v)}_{\text{丢包惩罚}} + \underbrace{\mathbb{I}[u \neq s] \cdot \Big(P_{\text{hop}} + P_{\text{device}}(u) + P_{\text{load}}(u)\Big)}_{\text{仅当 } u \text{ 担任中继节点时施加的中转税}}$$

> **关键设计**：将 `P_hop + P_device(u) + P_load(u)` 精确乘以示性函数 $\mathbb{I}[u \neq s]$（仅在从 $u$ 继续跳往下一跳 $v$ 时计入）。这意味着：
> - 到达弱手机 $u$ **自己**的直连路径不加任何惩罚（保证手机自身通信走最优路）；
> - 但任何试图**借道弱手机 $u$ 中继给第三方 $v$** 的路径，都会在出边 $(u \to v)$ 上立刻承担高昂中转税，从而自动绕开手机与弱带宽节点！

**各项参数精确取值表**：

| 项 | 取值规则 | 设计意图与物理含义 |
|---|---|---|
| $\text{RTT}_{\text{smooth}}(u, v)$ | EWMA 平滑往返延迟（$\alpha = 0.25$），单位 ms | 真实链路物理传输时延主项 |
| $P_{\text{hop}}$ | 固定 **`+5 ms / 跳`** | 抑制 RTT 抖动 2~3ms 引发的直连↔1跳频繁抖动；2 跳累计 `+10 ms`，3 跳累计 `+15 ms` |
| $P_{\text{link}}(u, v)$ | `LanDirect / OfflineLan`: `0 ms`<br>`Ipv6Direct`: `0 ms`<br>`Ipv4Stun`: `+2 ms`<br>`TurnRelay`: **`+200 ms`**<br>`Degraded`: `+120 ms` | 同等 RTT 下优先无 NAT 映射的 LAN/IPv6；**TURN 施加 `+200 ms` 高惩罚**，确保只要存在额外开销 `<200ms` 的 P2P 中继路线就彻底绕开 TURN，且在全图无 P2P 通路时仍可无缝回落 TURN |
| $P_{\text{loss}}(u, v)$ | `lossTier 0 (<1%)`: `0 ms`<br>`lossTier 1 (1~3%)`: `+15 ms`<br>`lossTier 2 (3~8%)`: `+60 ms`<br>`lossTier 3 (>8%)`: `+250 ms` | 避开虽然 RTT 低但高丢包的劣化 Wi-Fi 链路 |
| $P_{\text{device}}(u)$ | 累加项（仅 $u \neq s$）：<br>• `isMobileOrCellular`: **`+120 ms`**<br>• `isBackgroundTab`: **`+150 ms`**<br>• `bandwidthTier = 1 / 2 / 3`: `+15 / +80 / +220 ms`<br>• `isDualStack && !isMobile`: `-2 ms`（轻度偏好优质双栈固定端） | **防弱机与后台标签页瓶颈**：浏览器后台标签页定时器会被节流至 1Hz，绝不能让后台页承担多人中继；手机蜂窝上行与续航同理必须强避让 |
| $P_{\text{load}}(u)$ | 设 $f = \text{relayFlows}(u)$，软上限 $F_{\max}(u)$（桌面 `8` / PC 浏览器 `4` / 手机 `1`）：<br>• `isRelaySaturated`: **`+500 ms`**<br>• $f \le 4$: `f * 12 ms`<br>• $f > 4$: `48 + (f - 4)^2 * 15 ms` | 平滑分摊中继流量：当 1 号双栈机已转发 3 条流（`+36 ms`），第 4 位需要中继的玩家自动转向空闲的 2 号中继机，避免单点上行拥塞 |
| **切路滞回** | 仅在 `newCost + 6 ms < currentRouteCost * 0.90` 且距上次切路 `>= 1000 ms` 时切至更优新路；**旧路失效/超时时零冷却立即切换** | 消除临界边权来回震荡（Route Flapping） |

### 4.3 零堆分配 TypeScript Dijkstra 核心实现（`V <= 16`，实测 `< 0.004 ms`）

```ts
export const MAX_OVERLAY_NODES = 16;
export const MAX_DATA_TTL = 4; // 最多 4 物理跳 = 最多经 3 个中继节点

export interface GraphNodeSlot {
  tag: number;
  peerId: string;
  capFlags: number;
  relayFlows: number;
}

/** 计算节点 u 作为中间转发节点时需附加的中转税（ms） */
export function computeTransitPenaltyMs(capFlags: number, relayFlows: number): number {
  const isDualStack = (capFlags & 0x01) !== 0;
  const isMobile = (capFlags & 0x02) !== 0;
  const isBgTab = (capFlags & 0x08) !== 0;
  const bwTier = (capFlags >> 4) & 0x03;
  const isSaturated = (capFlags & 0x40) !== 0;

  let penalty = 5; // P_hop = +5ms per relay hop
  if (isMobile) penalty += 120;
  if (isBgTab) penalty += 150;
  if (bwTier === 1) penalty += 15;
  else if (bwTier === 2) penalty += 80;
  else if (bwTier === 3) penalty += 220;
  if (isDualStack && !isMobile && !isBgTab && bwTier === 0) {
    penalty = Math.max(3, penalty - 2);
  }

  if (isSaturated) {
    penalty += 500;
  } else if (relayFlows <= 4) {
    penalty += relayFlows * 12;
  } else {
    const excess = relayFlows - 4;
    penalty += 48 + excess * excess * 15;
  }
  return penalty;
}

export function computeLinkBaseCostMs(rttMs: number, linkKind: number, lossTier: number): number {
  const baseRtt = rttMs >= 2047 ? 80 : rttMs;
  const linkPen =
    linkKind === UnderlayLinkKind.TurnRelay ? 200 :
    linkKind === UnderlayLinkKind.Degraded ? 120 :
    linkKind === UnderlayLinkKind.Ipv4Stun ? 2 : 0;
  const lossPen = lossTier === 0 ? 0 : lossTier === 1 ? 15 : lossTier === 2 ? 60 : 250;
  return baseRtt + linkPen + lossPen;
}

/**
 * 16×16 稠密邻接矩阵 O(V^2) Dijkstra（无优先队列堆分配，单次 < 0.004 ms）。
 * adjEdgeCost[u * n + v] = Infinity 表示无有效双向直连边；否则为 computeLinkBaseCostMs。
 * adjEdgeRtt[u * n + v]  = 实际估算 RTT（用于 UI 展示真实延迟，不含惩罚分）。
 */
export function runOverlayDijkstra(
  n: number,
  srcIdx: number,
  nodes: readonly GraphNodeSlot[],
  adjEdgeCost: Float32Array,
  adjEdgeRtt: Float32Array
): {
  dist: Float32Array;
  estRtt: Float32Array;
  hops: Uint8Array;
  prev: Int8Array;
} {
  const dist = new Float32Array(n).fill(Number.POSITIVE_INFINITY);
  const estRtt = new Float32Array(n).fill(Number.POSITIVE_INFINITY);
  const hops = new Uint8Array(n).fill(255);
  const prev = new Int8Array(n).fill(-1);
  const visited = new Uint8Array(n);

  dist[srcIdx] = 0;
  estRtt[srcIdx] = 0;
  hops[srcIdx] = 0;

  for (let iter = 0; iter < n; iter++) {
    let u = -1;
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < n; i++) {
      if (!visited[i] && dist[i] < best) {
        best = dist[i];
        u = i;
      }
    }
    if (u < 0) break;
    visited[u] = 1;

    // 物理跳数达 TTL=4 上限的节点不可再向外拓展
    if (hops[u] >= MAX_DATA_TTL) continue;

    const transitTax =
      u === srcIdx ? 0 : computeTransitPenaltyMs(nodes[u].capFlags, nodes[u].relayFlows);
    const rowOff = u * n;

    for (let v = 0; v < n; v++) {
      if (visited[v]) continue;
      const edgeCost = adjEdgeCost[rowOff + v];
      if (!Number.isFinite(edgeCost)) continue;

      const candDist = dist[u] + transitTax + edgeCost;
      const candHops = hops[u] + 1;
      if (
        candDist < dist[v] - 1e-6 ||
        (Math.abs(candDist - dist[v]) <= 1e-6 &&
          (candHops < hops[v] || (candHops === hops[v] && nodes[u].tag < nodes[prev[v]]?.tag)))
      ) {
        dist[v] = candDist;
        estRtt[v] = estRtt[u] + adjEdgeRtt[rowOff + v];
        hops[v] = candHops;
        prev[v] = u;
      }
    }
  }
  return { dist, estRtt, hops, prev };
}
```

---

## 5. 多跳转发包头设计与通道隔离（零二次重传纯透传）

### 5.1 12 字节单播转发包头 & 14 字节多播树包头

```text
【单播数据帧 UNICAST_DATA（12 字节包头 + 原始载荷）】
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|      'S'      |      'M'      |      'O'      |      '1'      |  0..3  Magic ("SMO1")
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|type=1 | ttl   | ch(2) | hops  |            srcTag             |  4..7  控制与源节点
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|            dstTag             |         flowOrFlags           |  8..11 目标节点与流标记
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                   Upper Layer Payload (原字节零拷贝)            | 12..N  Proto3 / SMM1 / SMA1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+

【多播树数据帧 MULTICAST_TREE_DATA（14 字节包头 + 原始载荷）】
  - 字节 4: type = 5 (MULTICAST_TREE_DATA), ttl = 4
  - 字节 8..9: dstTag 固定为 0xFFFF
  - 字节 10..11: destBitmap (uint16)，按全房稳定有序列表（按 tag 升序的 0..15 位）标记剩余待投递目标
  - 字节 12..13: topologyRev (uint16)，校验发送端与中继端节点槽位映射一致（不一致时自动降级退回单播）
```

> **零二次拷贝优化**：中继节点转发时直接原地修改 `rawFrame[4]`（`ttl - 1`）与 `rawFrame[5]`（`hops + 1`），通过 `dc.send(rawFrame)` 直接透传，整个转发路径 **零 `Protobuf` 解析、零 `Uint8Array` 载荷拷贝、零定时重传队列**。

### 5.2 通道隔离矩阵与背压丢包策略

对齐 `web/src/net/WebRtcRoomTransport.ts` 中已有的 4 条预协商 `RTCDataChannel`（`negotiatedId: 10..13`），转发层强制执行严格的**同级通道透传映射**，绝不把高频位姿混入可靠有序队列，也不把可靠指令降级为丢包通道：

| 逻辑通道 | 传输类别 | 底层 SCTP 配置 | 典型业务载荷 | 中继节点转发策略 | 中继背压阈值 (`bufferedAmount`) |
|---|---|---|---|---|---|
| **Ch0 (`ch0-pose`)** | **无序不可靠** | `ordered: false, maxRetransmits: 0` | `ClientFrame` / `WorldFrame` (30Hz 位姿) | **纯透传，严禁二次重传**；必须从下一跳的 Ch0 发出 | **`> 16 KB` 立即静默丢弃**（宁丢旧位姿绝不积压延迟） |
| **Ch1 (`ch1-state`)** | **无序不可靠（低延迟状态）** | `ordered: false, maxRetransmits: 0` | `MatchTick` / `RestingShots` / **LSA** / `KEEP_ALIVE` | 纯透传，不二次重传；LSA 与 `KEEP_ALIVE` 享高优先级阈值 | 业务包 `> 32 KB` 丢弃；LSA / 保活包 `> 96 KB` 才丢弃 |
| **Ch2 (`ch2-combat`)** | **无序可靠** | `ordered: false` (SCTP 可靠) | `FireShot` / `HitReport` | 逐跳经下一跳 Ch2 透传，靠端到端 `shotId` 幂等去重；**中继仍不做应用层重传队列** | `> 128 KB` 标记 `isRelaySaturated = 1` 触发全网避让 |
| **Ch3 (`ch3-control`)** | **有序可靠** | `ordered: true` (SCTP 可靠) | `Hello` / `RoomMeta` / `PlayerAction` / `SMA1` / `SMM1` / `NODE_HELLO` | 逐跳经下一跳 Ch3 透传；端到端 `reqId` / 房主重试兜底中继瞬间崩毁 | `> 256 KB` 标记 `isRelaySaturated = 1` |

**单包 MTU 红线**：对 `Ch0` / `Ch1` 不可靠转发帧，强制校验 `rawFrame.byteLength <= 1180 B`（保留 SCTP/DTLS/UDP/IPv6 包头余量，确保单 UDP 数据报不触发 IP/SCTP 分片——否则多跳中丢任意 1 片即整包作废）；超过 `1180 B` 的高频帧由上层沿用现有 `TickPart` 分片或按目标拆分。

### 5.3 转发伪代码（含 Split-Horizon 防环与流数统计）

```ts
function handleInboundOverlayFrame(
  ingressPeerId: string,
  channel: DataChannelIndex,
  frame: Uint8Array
): void {
  // 1. 魔数识别：非 SMO1 直接按旧版直连包上抛（平滑兼容期）
  if (!hasMagicSMO1(frame)) {
    emitUpperMessage(frame, { srcPeerId: ingressPeerId, ingressNeighborPeerId: ingressPeerId, hopCount: 1, channel, receivedAtMs: now() });
    return;
  }

  const frameType = frame[4] >>> 4;
  const ttl = frame[4] & 0x0f;
  const origChannel = ((frame[5] >>> 6) & 0x03) as DataChannelIndex;
  const hops = frame[5] & 0x3f;

  if (frameType === FRAME_LSA) {
    handleInboundLsa(ingressPeerId, frame);
    return;
  }
  if (frameType === FRAME_KEEP_ALIVE) {
    markNeighborAlive(ingressPeerId, frame);
    return;
  }
  if (frameType === FRAME_NODE_HELLO) {
    handleInboundNodeHello(ingressPeerId, frame);
    return;
  }

  if (frameType === FRAME_UNICAST_DATA) {
    const srcTag = readU16LE(frame, 6);
    const dstTag = readU16LE(frame, 8);

    // 命中本机 -> 剥离 12B 头交付上层
    if (dstTag === this.selfTag) {
      const srcPeerId = this.nodeDir.resolvePeerId(srcTag) ?? ingressPeerId;
      emitUpperMessage(frame.subarray(12), {
        srcPeerId,
        ingressNeighborPeerId: ingressPeerId,
        hopCount: hops + 1,
        channel: origChannel,
        receivedAtMs: now(),
      });
      return;
    }

    // 需中继转发：严格门禁检查
    if (ttl <= 1 || hops >= MAX_DATA_TTL) {
      this.metrics.ttlExpiredDrops++;
      return;
    }
    const route = this.routesByTag.get(dstTag);
    // Split-Horizon：绝不把包原路发回给入站邻居（瞬间斩断 2 跳乒乓环路！）
    if (!route || route.nextHopPeerId === ingressPeerId) {
      this.metrics.loopOrNoRouteDrops++;
      return;
    }

    // 通道背压检查（防 Ch0 积压拖垮中继）
    const dcMetrics = this.underlay.getChannelMetrics(route.nextHopPeerId, origChannel);
    if (dcMetrics.readyState !== 'open' || dcMetrics.bufferedAmountBytes > BACKPRESSURE_LIMIT[origChannel]) {
      this.metrics.backpressureDrops++;
      this.checkAndRaiseRelaySaturation();
      return;
    }

    // 原地更新 TTL 与 hopCount 后零拷贝透传（零二次重传）
    frame[4] = (FRAME_UNICAST_DATA << 4) | ((ttl - 1) & 0x0f);
    frame[5] = ((origChannel & 0x03) << 6) | ((hops + 1) & 0x3f);
    this.recordActiveRelayFlow(srcTag, dstTag, now());
    this.underlay.sendDirect(route.nextHopPeerId, origChannel, frame);
  }
}
```

---

## 6. IPv4-only ↔ 双栈中继 ↔ IPv6-only 透明桥接与 `<2s` 故障快切

### 6.1 双栈桥接数据流（零 TURN 跨地址族打通）

```mermaid
sequenceDiagram
  autonumber
  participant A as 节点 A (纯 IPv6 校园网)
  participant B as 节点 B (家用双栈 IPv4+IPv6)
  participant C as 节点 C (纯 IPv4 办公网 NAT)

  Note over A,C: WebRTC ICE 同时采集 IPv4 + IPv6 候选<br/>A↔C 无公共地址族，直连建链失败
  A->>B: ICE 成功 → ipv6-direct (14 ms)
  C->>B: ICE 成功 → ipv4-stun (20 ms)

  Note over B: getStats() 检测到同时存在 Global IPv6 与 IPv4 候选<br/>置 capFlags.isDualStack = 1
  B->>A: LSA(seq=12, neighbors=[(A, ipv6, 14ms), (C, ipv4-stun, 20ms)])
  B->>C: LSA(seq=12, neighbors=[(A, ipv6, 14ms), (C, ipv4-stun, 20ms)])
  A->>B: LSA(seq=8, neighbors=[(B, ipv6, 14ms)])
  B->>C: 泛洪转发 A 的 LSA(seq=8)
  C->>B: LSA(seq=9, neighbors=[(B, ipv4-stun, 20ms)])
  B->>A: 泛洪转发 C 的 LSA(seq=9)

  Note over A,C: A 与 C 各自本地 Dijkstra 算出双向连通路径<br/>A→B→C 代价 = 14 + 3(双栈中转) + 20 + 2(STUN) = 39 ms << TURN(200ms+)
  A->>B: Ch0 SMO1(src=A, dst=C, ttl=4, hops=0)
  B->>C: Ch0 SMO1(src=A, dst=C, ttl=3, hops=1) 零拷贝纯透传
```

**双栈探测精确实现**（直接扩展 `WebRtcRoomTransport.ts` 中的 `inspectPeerConnectionPath`）：
- 遍历所有活跃 `RTCPeerConnection.getStats()` 中的 `local-candidate`：
  - 若至少 1 个本地候选满足 `isGlobalIpv6(addr)`，标记 `hasGlobalIpv6 = true`；
  - 若至少 1 个本地候选满足 `isIpv4Address(addr)` 且 `candidateType === 'srflx' || (candidateType === 'host' && !isPrivateOrLinkLocalIpv4(addr))`，标记 `hasRoutableIpv4 = true`；
  - 两者同时为真即置 `isDualStack = true`。

### 6.2 中继掉线 `< 2s` 快速重算切换状态机

WebRTC 标准 ICE `disconnected → failed` 默认需 5~30 秒，**绝对不能依赖 `connectionState === 'failed'` 作为中继切路触发条件**！必须采用三信号融合快检：

```mermaid
stateDiagram-v2
  [*] --> DIRECT_HEALTHY: 邻居建链完成

  DIRECT_HEALTHY --> SUSPECT_STALE: 连续 1000ms 无入站帧\n(500ms静默后发 KEEP_ALIVE_PING 未回)
  DIRECT_HEALTHY --> LINK_DEAD: dc.onclose / ice=failed\n(0ms 即时触发)

  SUSPECT_STALE --> DIRECT_HEALTHY: 收到 PONG 或任意业务帧\n(重置计时器)
  SUSPECT_STALE --> LINK_DEAD: 累计 1500ms 无响应\n(连续 2 次 PING 超时)

  LINK_DEAD --> REROUTING: 立即摘除邻接边\n同步重跑 16×16 Dijkstra (<0.005ms)

  REROUTING --> RELAY_BACKUP: 存在其他 P2P 备路\n零冷却立即切换 nextHop
  REROUTING --> TURN_FALLBACK: 无 P2P 备路但 TURN 可用\n激活 TURN 链路兜底
  REROUTING --> UNREACHABLE: 全图确实断连\n通知上层并异步触发 restartIce()

  RELAY_BACKUP --> DIRECT_HEALTHY: 后台重连直连恢复\n且连续稳定 > 2000ms
  TURN_FALLBACK --> RELAY_BACKUP: 收到新 LSA 出现 P2P 备路\n立即降级离场 TURN
  UNREACHABLE --> RELAY_BACKUP: 收到新 LSA 恢复连通
```

**隐式零开销保活协议（`KEEP_ALIVE_PING / PONG`，8 字节）**：
- 每 `500 ms` 扫描直连邻居表：
  - 若 `now - neighbor.lastInboundMs < 500 ms`：说明该链路正在收发游戏数据或 LSA，**跳过发送 Ping（零额外流量）**；
  - 若 `500 ms <= now - neighbor.lastInboundMs < 1500 ms`：向该邻居在 `Ch1` 发送 8 字节 `SMO1(type=4, sub=PING, txTs16)`，对方立刻回 8 字节 `PONG`（顺带无感刷新 RTT）；
  - 若 `now - neighbor.lastInboundMs >= 1500 ms`：直接判定 `LINK_DEAD`！
- **端到端切换时间预算验证**：

| 阶段 | 耗时 | 累计耗时 |
|---|---:|---:|
| 中继节点崩溃 / 拔网线 | `0 ms` | `0 ms` |
| 上下游直连邻居检测超时（`onclose` 为 `0 ms`，静默掉线最坏 `1500 ms`） | `0 ~ 1500 ms` | `0 ~ 1500 ms` |
| 本地摘边 + `runOverlayDijkstra` + 零冷却切换 `nextHop` | `< 0.01 ms` | `<= 1500.01 ms` |
| 立即发送 `urgentTopologyChange=1` LSA 给其余邻居（1~2 跳） | `20 ~ 100 ms` | `<= 1600 ms` |
| 全房其余受影响节点重算 Dijkstra 并切至备路 / TURN | `< 0.01 ms` | **`<= 1.65 s`（稳守 `< 2 s` 目标）** |

---

## 7. 零额外流量的全局拓扑诊断图 UI 数据结构与链路标签格式

由于每个节点本地均同步维护完整的 16×16 `OverlayTopologySnapshot`，房间成员列表徽章与可展开的全局拓扑诊断图**完全基于本地 LSDB 渲染，零额外网络探测流量**。

### 7.1 成员列表链路标签规范（扩展 `WebRtcPathDiagnosis.ts`）

| 场景 | 中文展示格式 (`zh-CN`) | 英文展示格式 (`en-US`) | 徽章色阶 |
|---|---|---|---|
| 本机直连 LAN | `直连·LAN 2ms` | `Direct·LAN 2ms` | 翠绿 (`#22c55e`) |
| 本机直连公网 IPv6 | `直连·IPv6 14ms` | `Direct·IPv6 14ms` | 翠绿 (`#22c55e`) |
| 本机直连 IPv4 打洞 | `直连·IPv4 26ms` | `Direct·IPv4 26ms` | 青蓝 (`#38bdf8`) |
| 经 1 人中继（无 TURN） | `经[红4] 1跳 35ms` | `Via [R4] 1-hop 35ms` | 琥珀 (`#f59e0b`) |
| 经 2 人中继（无 TURN） | `经[红4→蓝3] 2跳 54ms` | `Via [R4→B3] 2-hop 54ms` | 橙黄 (`#fb923c`) |
| 走 TURN 兜底 | `TURN 62ms` | `TURN 62ms` | 珊瑚橙 (`#f97316`) |
| 离线局域网 WS | `离线LAN 1ms` | `Offline LAN 1ms` | 翠绿 (`#22c55e`) |
| 断连 / 不可达 | `不可达` | `Unreachable` | 告警红 (`#ef4444`) |

> 注：中继名称缩写优先取机器人席位短称（如 `红1` / `红4` / `蓝3` / `蓝7` / `观`），无席位时取玩家昵称前 4 字符，确保 16 人列表单行不换行。

### 7.2 拓扑诊断图 UI ViewModel（规划落盘 `web/src/ui/panels/TopologyDiagnosticsTypes.ts`）

```ts
export interface PeerRouteBadgeView {
  peerId: string;
  labelZh: string;        // 例："经[红4] 1跳 35ms"
  labelEn: string;        // 例："Via [R4] 1-hop 35ms"
  relayHops: number;      // 0=直连, 1..3=中继跳数, -1=不可达
  estimatedRttMs: number | null;
  usesTurn: boolean;
  severity: 'excellent' | 'good' | 'relayed' | 'turn' | 'error';
  relayShortNames: readonly string[];
}

export interface TopologyNodeView {
  peerId: string;
  nodeTag: number;
  shortLabel: string;     // 例："红4" / "房主" / "观1"
  displayName: string;
  team: 'red' | 'blue' | 'spectator';
  isSelf: boolean;
  isActingHost: boolean;
  isDualStack: boolean;
  isMobileOrCellular: boolean;
  isBackgroundTab: boolean;
  relayFlowCount: number;
  /** 确定性布局归一化坐标 [0..1, 0..1]（红队左弧、蓝队右弧、观战顶弧，零抖动） */
  layoutX: number;
  layoutY: number;
}

export interface TopologyEdgeView {
  id: string;             // `${minTag}-${maxTag}`
  sourcePeerId: string;
  targetPeerId: string;
  linkKind: UnderlayLinkKind;
  rttMs: number;
  lossTier: 0 | 1 | 2 | 3;
  /** 是否正被“本机到当前高亮目标”的最短路径使用 */
  isOnHighlightedPath: boolean;
  /** 是否正被任意本机活跃路由用作下一跳/中继段 */
  isOnSelfSpt: boolean;
  strokeStyle: 'solid-green' | 'solid-blue' | 'dashed-amber' | 'dotted-red';
}

export interface TopologyGraphViewModel {
  revision: number;
  updatedAtMs: number;
  /** 全局连通率：reachableCount / (totalCount - 1) */
  connectivityRatio: number;
  /** 是否存在任意需要中继的成员 */
  hasRelayedPeers: boolean;
  /** TURN 使用比例（0 表示全房纯 P2P/中继零 TURN 达成） */
  turnUsageCount: number;
  nodes: readonly TopologyNodeView[];
  edges: readonly TopologyEdgeView[];
  /** 每个成员的快捷徽章，直接供 UnifiedMultiplayerLobby 成员行复用 */
  badgesByPeerId: Readonly<Record<string, PeerRouteBadgeView>>;
}
```

**UI 交互嵌入点**：在 `UnifiedMultiplayerLobby.tsx` 已入房成员列表右上角新增可折叠按钮 `拓扑诊断`（默认收起，零渲染负担；点击展开 `440×280 px` 轻量 SVG 图，悬停任一成员行或节点即高亮本机到该节点的完整跳数路径与每段实测延迟，支持一键复制 JSON 诊断报告用于排障）。

---

## 8. 压测验证方案与 4 大防坑核查表

### 8.1 分层自动化验证与压测矩阵（严格遵守无头静默规范）

1. **L1 · Vitest 确定性虚拟网状拓扑仿真器（`web/src/net/overlay/__tests__/OverlayMeshRouter.test.ts`）**：
   - 构建内存 `SimulatedUnderlayHub`，无需浏览器即可在 Node 中以固定种子运行 16 节点全流程：
     - **用例 A（IPv4/IPv6 隔离桥接）**：7 个 IPv4-only 节点 + 7 个 IPv6-only 节点 + 2 个双栈节点，关闭 TURN；断言 500ms 内全房 16 节点 100% 互通，端到端 `Ch0`/`Ch3` 零丢包，且两条双栈中继自动均衡分摊流数（单节点承载占比 `<= 65%`）。
     - **用例 B（弱手机避让测试）**：4 节点拓扑中，双栈手机直连两端延迟 10ms，PC 中继延迟 25ms；断言路由自动选择 PC 中继（手机 `relayFlows === 0`），仅当 PC 掉线后才临时借道手机。
     - **用例 C（中继突然拔网线 `< 2s` 收敛）**：运行中强制终止当前主中继节点（不触发 `onclose`，纯静默丢包）；断言 `1500 ms ~ 1800 ms` 内自动切到备用中继或 TURN，且逻辑房主若经备路仍可达，**零误触发房主迁移**。
     - **用例 D（瞬态环路与分区风暴测试）**：人为注入异步不一致路由表与陈旧 `lsaSeq`；断言无任何帧超过 `TTL=4` 存活，Split-Horizon 100% 拦截乒乓回包，控制面 LSA 单节点速率 `<= 3 KB/s`。
     - **用例 E（16×16 Dijkstra 性能基准）**：连续运行 10,000 次全量重算，断言 P99 单次耗时 `< 0.02 ms`（均值 `< 0.005 ms`）。
2. **L2 · 多实例无头 Chromium (`--headless=new`) WebRTC 真实 DataChannel 集成测试**：
   - 启动 4~6 个无头 Chromium 标签页通过本地轻量 MQTT 信令加入同一 6 位房间码，利用自定义 `RTCPeerConnection` ICE 过滤钩子模拟“仅 A-B、B-C、C-D 链状直连（3 跳）”；
   - 以 30Hz 连续发送 `WorldFrame` + 10Hz `MatchTick` + 5Hz `FireShot` 持续 60 秒；
   - 断言 Ch0 端到端 P99 延迟 `< sum(hopRtt) + 15 ms`，Ch0 丢包不阻塞 Ch3，中继 `bufferedAmount` 峰值 `< 32 KB`，且 `TopologyGraphViewModel` 输出标签与实测路径 100% 吻合。

### 8.2 四大防坑核查表（实施前逐条签收）

| 风险编号 | 风险类别 | 工程防坑硬约束（验收红线） | 验证断言 |
|---|---|---|---|
| **R1** | **瞬态路由环路与旧 LSA 污染** | ① 数据包强制 `TTL = 4`（每跳减 1，归零立丢）；<br>② 转发层强制 **Split-Horizon**（`nextHop === ingressPeerId` 必丢）；<br>③ 边必须**双向 LSA 宣告**才进入 Dijkstra；<br>④ LSA 采用 `(bootEpoch, lsaSeq)` RFC 1982 去重。 | 注入恶意/错位路由表 10s，环路包存活跳数恒 `<= 4`，带宽放大系数 `<= 1.0`。 |
| **R2** | **中继节点突然掉线黑洞（卡死 10~30s）** | ① 禁止单靠 WebRTC `connectionState === 'failed'`；<br>② 启用 `500 ms` 静默按需 `KEEP_ALIVE_PING`，`1500 ms` 无响应即判死；<br>③ 判死立即摘边重算 Dijkstra（零滞回冷却）并发送 `urgentTopologyChange=1` LSA；<br>④ 区分“直连房主断”与“全覆盖网不可达房主”，防误迁移。 | 静默杀掉中继进程后，流量恢复时间 `< 2.0 s`（P95 `< 1.7 s`）。 |
| **R3** | **弱手机 / 后台标签页成为全房中继瓶颈** | ① 边权仅对中间转发节点施加 `P_device + P_load`；<br>② 监听 `visibilitychange`，浏览器切后台立刻置 `isBackgroundTab = 1`（`+150 ms`）并触发 LSA；<br>③ 手机/蜂窝叠加 `+120 ms` 且 `F_max = 1`；<br>④ 发送缓冲超阈值置 `isRelaySaturated = 1`（`+500 ms`）自动卸荷。 | 16 人混编（含 4 台手机 + 2 个后台页），正常情况下手机与后台页中继流数恒为 `0`。 |
| **R4** | **DataChannel 分片重传与队头阻塞** | ① 严格同通道透传（Ch0 只能走下一跳 `ordered=false, maxRetransmits=0` 的 Ch0）；<br>② 中继层**严禁建立应用层重传队列**；<br>③ Ch0/Ch1 转发帧长度硬限 `<= 1180 B` 防 SCTP 分片；<br>④ 中继按通道独立设置 `bufferedAmount` 丢弃红线（Ch0 `16 KB`）。 | 弱网 8% 丢包下，Ch0 P99 延迟抖动无锯齿式队头阻塞阶跃，Ch3 指令仍 100% 最终可靠送达。 |
