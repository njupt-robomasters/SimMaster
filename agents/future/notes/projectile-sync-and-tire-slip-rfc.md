# 落地弹丸全量同步、平滑滚动收敛、确定性碾压踢弹与踩弹物理打滑架构预研 RFC

> **文档路径**：`agents/future/notes/projectile-sync-and-tire-slip-rfc.md`  
> **归属阶段**：远期演进架构预研（Post-Parity Backlog，承接 [`agents/review/FUTURE-ROADMAP.md`](../../review/FUTURE-ROADMAP.md) §3.1–§3.3）  
> **实施红线**：本 RFC 为纯架构预研与详细工程规范；**前置条件**是独立 1 ms 解析弹道 + 扫掠求交已完成原版 1:1 对齐（弹丸不作为 MuJoCo 刚体）。立项后，Web 与原生双端可直接按本规范协议、算法与物理耦合细节落地。  
> **目标代码锚点**：  
> - Web 端：`web/src/sim/combat/BallisticsEngine.ts`、`web/src/sim/physics/MujocoDirectCore.ts`、`web/src/sim/physics/PhysicsBridge.ts`、`web/src/render/ArenaSceneManager.ts`、`web/src/net/ProtoCodec.ts`  
> - 原生参考端：`proto/combat.proto`、`proto/envelope.proto`、`src/SimMaster.Shell/Simulation/ArenaCombatController.cs`、`src/SimMaster.Shell/Simulation/ArenaNetwork.cs`、`src/SimMaster.Physics/MujocoArenaPhysicsWorld.Peripherals.cs`、`src/SimMaster.Physics/MujocoModelBuilder.cs`

---

## 1. 背景、现状瓶颈与整体架构总览

### 1.1 现状代码痛点对照

| 维度 | 现状实现（原生 & Web） | 7V7 满局实战痛点 |
|---|---|---|
| **静止弹丸上限** | 原生 `ArenaCombatController.cs:11` 硬限 `MaxRestingSlots = 1500`；Web `BallisticsEngine.ts:57` 设定 `maxRestingSeconds = 15.0` 过期清除且 `ArenaSceneManager.ts:81` 上限 `2048` | 7V7 七分钟交战实际落地弹丸可达 `6,000 ~ 10,000+` 颗，早中局满地弹丸被过早裁切，丢失赛场真实残骸氛围与打滑热区 |
| **入房全量快照体积** | `combat.proto` 中 `FloorAmmoHeatmap.contacts` 逐颗编码 Proto3 `RestingShot`（含 3×float `Vec3` + 嵌套 tag ≈ `28~34 B/颗`） | 若放开至 10,000 颗直接用原 Proto 结构，单次快照高达 `300+ KB`，触发 DataChannel 队头阻塞与重连卡顿 |
| **落点收敛跳变** | 原生 `ArenaCombatController.UpsertResting()`（第 126–144 行）收到发射方 `RestingShot` 时直接移除飞行实例并瞬移定格 | 跨网延迟下常见弹丸仍在半空或刚弹起半米就突然“闪现定死”在地面某处，观感极假 |
| **地面弹丸交互** | 静止弹丸为纯静态渲染点，车轮穿过毫无响应；机器人压过百颗弹丸抓地力丝毫不变 | 缺失真实 RoboMaster 赛场核心物理体验——战车碾压弹丸堆时“弹丸四散滚飞 + 轮胎像踩滚珠一样打滑、单侧跑偏、轮式里程计滑移飘移” |

### 1.2 四层解耦架构总览（零弹丸刚体开销）

```mermaid
flowchart LR
  subgraph Net["① 按需全量快照 & 增量同步层"]
    Snap["10,000 颗 int16 SoA + deflate-raw 快照<br/>(20~28 KB · 仅入房/重连按需拉取)"]
    Inc["实时 RestingShots 增量<br/>+ 2 Hz 踢弹停稳纠偏批 (>15cm)"]
  end

  subgraph Ballistics["② 解析弹道与确定性交互层 (1ms / 60Hz)"]
    Pool["静止弹丸池 (上限 10,000)<br/>+ 2D 空间密度网格 (10cm 格 · O(1) 增删)"]
    Kick["确定性碾压踢弹器<br/>平动 + 小陀螺切向速度 + SplitMix32 哈希"]
    Conv["平滑滚动收敛视觉器<br/>2cm~1.5m 减速纯滚插值 + >1.5m 淡出重定位"]
  end

  subgraph Physics["③ 双端单轮摩擦耦合层 (不把弹丸变刚体)"]
    Sample["轮迹 3×3 网格密度采样<br/>计算每轮有效滚珠数 n_eff & 摩擦衰减 m_i"]
    Wasm["Web mujoco-js Worker<br/>直控单轮 μ_i / 偏航扰动力矩 + geom_friction"]
    Native["原生 MuJoCo (Renode MCU)<br/>单轮 geom_friction (priority=1) + 真实轮速打滑"]
  end

  subgraph Render["④ 渲染合批与分级降级层"]
    Inst["InstancedMesh 脏区间局部更新<br/>支持球体滚动四元数 + 低端机渲染上限"]
  end

  Snap --> Pool
  Inc --> Conv
  Pool --> Kick
  Kick --> Inc
  Kick --> Pool
  Pool --> Sample
  Sample --> Wasm
  Sample --> Native
  Conv --> Inst
  Pool --> Inst
```

---

## 2. 突破 1500 颗上限：10,000 颗落地弹丸按需全量同步协议

### 2.1 `int16` 毫米级量化 + SoA 列式 `deflate-raw` 二进制格式

依据 `web/src/sim/referee/RuleSet2027.ts`（`getArenaPlayableBounds`）中所有官方场地尺寸：
- `rmuc2027_7v7`：`X ∈ [-13.94, +13.94] m`，`Y ∈ [-7.44, +7.44] m`，`Z ∈ [-0.01, +3.50] m`；
- `rmul2027_3v3`：`X ∈ [-5.96, +5.96] m`，`Y ∈ [-3.96, +3.96] m`；
- `lab_flat`：无界平地，允许在头部指定 `anchorMm (int32 x, y, z)` 相对原点，支持以当前战场中心为原点覆盖 **`65.534 m × 65.534 m`** 的毫米级空间！

#### 2.1.1 逻辑数据布局（按 `shooterId` 分桶 + SoA 列式排布）

为最大化 `deflate-raw`（Web 原生 `CompressionStream('deflate-raw')` 与 .NET `System.IO.Compression.DeflateStream` 100% 字节互通，零第三方库依赖）的 LZ77 + Huffman 压缩率，将每颗弹丸的 6 字节量化坐标与极简 ID 增量拆分为 **Structure-of-Arrays（列式流）**，并按 `(shooterId, shotId)` 升序存储：

```text
【解压后的完整二进制载荷（Little-Endian）】
┌─────────────────────────────────────────────────────────────────────────┐
│ SnapshotHeader (24 bytes)                                               │
│  [0..3]   magic = "SMRS" (0x53 0x4D 0x52 0x53)                          │
│  [4]      version = 1 (uint8)                                           │
│  [5]      flags (uint8: bit0=hasShotIds, bit1=deltaEncodedXY)           │
│  [6..7]   count (uint16, 0..10000)                                      │
│  [8..9]   mapId (uint16)                                                │
│  [10..13] resetSequence (uint32)                                        │
│  [14..15] shooterBucketCount (uint16, 0..32)                            │
│  [16..19] anchorXMm (int32, 默认 0)                                      │
│  [20..23] anchorYMm (int32, 默认 0)                                      │
├─────────────────────────────────────────────────────────────────────────┤
│ ShooterBuckets (7 bytes × B, B <= 14 -> <= 98 bytes)                    │
│  每个桶：{ shooterId: uint8, bucketCount: uint16, baseShotId: uint32 }   │
├─────────────────────────────────────────────────────────────────────────┤
│ Column A: deltaShotId (1 byte × N, 溢出转义 0xFF + uint32)               │
│   同一发射者连发弹丸 deltaShotId 几乎全为 1 -> 极高压缩比                 │
├─────────────────────────────────────────────────────────────────────────┤
│ Column B: qxHi (uint8 × N) + Column C: qxLo (uint8 × N)                 │
│   qx = clampInt16(round((x - anchorX) * 1000))  [范围 ±32.767m, 精度1mm] │
│   按高低字节分离（Byte-Shuffle）：高位字节对应 25.6cm 走廊块，高度重复！   │
├─────────────────────────────────────────────────────────────────────────┤
│ Column D: qyHi (uint8 × N) + Column E: qyLo (uint8 × N)                 │
│   qy = clampInt16(round((y - anchorY) * 1000))  [范围 ±32.767m, 精度1mm] │
├─────────────────────────────────────────────────────────────────────────┤
│ Column F: qzMetaHi (uint8 × N) + Column G: qzMetaLo (uint8 × N)         │
│   qzMeta (uint16) 位打包：                                               │
│   • bits 0..12  (13b): qz = clamp(round((z + 0.500) * 1000), 0, 8191)   │
│                        覆盖 z ∈ [-0.500 m, +7.691 m]，精度 1 mm          │
│   • bit  13     (1b) : ammoType (0 = 17mm, 1 = 42mm)                    │
│   • bits 14..15 (2b) : kickEpochMod4 (同步该弹丸已被踢次数 mod 4)        │
└─────────────────────────────────────────────────────────────────────────┘
```

#### 2.1.2 10,000 颗弹丸体积与压缩率精确测算

| 组成部分 | 未压缩字节（`N = 10,000`） | 字节熵特性分析 | `deflate-raw` 压缩后估算 |
|---|---:|---|---:|
| `SnapshotHeader` + `ShooterBuckets` (14 车) | `122 B` | 极小固定头 | `~90 B` |
| `Column A: deltaShotId` | `~10,150 B` | 98%+ 值为 `0x01`（连续射击）或 `0x02` | **`0.4 ~ 1.2 KB`** |
| `Column B + D: qxHi, qyHi`（高字节） | `20,000 B` | 1 单位 = `25.6 cm`，交战区弹丸高度聚簇在 ~40 个区域 | **`3.5 ~ 6.5 KB`** |
| `Column C + E: qxLo, qyLo`（低字节） | `20,000 B` | `0..255 mm` 近似均匀分布（高熵，不可强压） | **`15.5 ~ 19.0 KB`** |
| `Column F + G: qzMetaHi, qzMetaLo` | `20,000 B` | 95%+ 落地弹丸 `z = 0.0084 m` 或高地固定高度，近常量流 | **`1.2 ~ 2.5 KB`** |
| **合计（含每颗完整 `(shooterId, shotId)` 身份！）** | **`70.3 KB`**（纯坐标 6B/颗 = `60.0 KB`） | 较原 Proto3 (`~310 KB`) 缩小 **12 倍** | **`20.7 ~ 29.3 KB`** |

> **极速压缩模式补充**：若进一步将低端/大局 `qx, qy` 精度按可选 `flag` 放宽至 `2 mm`（完全满足视觉与踢弹需求，单颗 `qxLo/qyLo` 最低 1 bit 归零），压缩后可进一步降至 **`16 ~ 22 KB`**。

### 2.2 Proto 协议扩展草案（同步维护 `proto/combat.proto` 与 `ProtoCodec.ts`）

遵守仓库维护门禁 2（同仓协议同步更新生产者、消费者与契约测试），未来立项时在 `proto/combat.proto` 与 `proto/envelope.proto` 新增 3 条消息（均走按需/低频通道，**不破坏现有字段**）：

```protobuf
// 走 Ch3（有序可靠）：新入房 / 断线重连客户端向房主或任意持有全量池的邻居按需拉取
message RestingSnapshotReq {
  uint32 req_id = 1;
  uint32 map_id = 2;
  int64 reset_sequence = 3;
  uint32 known_count = 4;        // 本地已有数量，用于跳过重复拉取
  uint32 max_capacity = 5;       // 客户端期望上限（默认 10000）
}

// 走 Ch3（有序可靠）：分片返回 deflate-raw 压缩块（每片 <= 12 KB，防 SCTP 单包过大）
message RestingSnapshotChunk {
  uint32 req_id = 1;
  uint32 map_id = 2;
  int64 reset_sequence = 3;
  uint32 chunk_index = 4;        // 0 .. chunk_count - 1
  uint32 chunk_count = 5;        // 10,000 颗通常仅 2 ~ 3 片
  uint32 uncompressed_bytes = 6; // 解压前防 Zip Bomb 校验上限（<= 128 KB）
  uint32 crc32 = 7;              // 完整压缩流的 CRC32 校验（末片或每片携带）
  bytes data = 8;
}

// 走 Ch1（低频 2 Hz 合并批）：仅含位移 > 15cm 且重新停稳的被踢弹丸
message RestingKickDeltaBatch {
  uint32 map_id = 1;
  int64 reset_sequence = 2;
  uint32 kicker_robot_id = 3;
  // 紧缩二进制阵列，每条 10 字节：
  // [shooterId: u8][shotId: u32 LE][qx: i16 LE][qy: i16 LE][qzMeta: u16 LE -> 11B]
  // 若采用 bucket 压缩头：[shooterId: u8][count: u8] + count * [shotId: u32][qx:i16][qy:i16][qzMeta:u16] = 10B/颗
  bytes packed_entries = 4;
}
```

### 2.3 入房 / 断线重连按需拉取与 Barrier Buffer 状态机

```mermaid
stateDiagram-v2
  [*] --> IDLE
  IDLE --> FETCHING_SNAPSHOT: 收到 RoomMeta / 换图 / 重连\n发送 RestingSnapshotReq (Ch3)

  state FETCHING_SNAPSHOT {
    [*] --> RECEIVING_CHUNKS
    RECEIVING_CHUNKS --> RECEIVING_CHUNKS: 收集 Chunk 0..K-1\n同时将实时 RestingShots / KickDelta 写入 pendingDeltaQueue
    RECEIVING_CHUNKS --> DECOMPRESS_AND_APPLY: 集齐全部 Chunk 且 CRC32 校验通过
  }

  FETCHING_SNAPSHOT --> RETRY_BACKOFF: 超时 2500ms 或 CRC 失败\n(最多重试 3 次，换向其他在线成员拉取)
  RETRY_BACKOFF --> FETCHING_SNAPSHOT: 退避 500ms 重试
  RETRY_BACKOFF --> SYNCED: 超过 3 次降级仅收增量（不阻断游戏）

  DECOMPRESS_AND_APPLY --> SYNCED: 批量写入 10,000 弹丸池 + 重建 2D 网格\n按 (shooterId, shotId, kickEpoch) 幂等重放 pendingDeltaQueue
  SYNCED --> FETCHING_SNAPSHOT: 检测到 resetSequence 变更或断线重连
```

- **幂等冲突消解规则**：每颗静止弹丸由主键 `(shooterId, shotId)` 唯一标识并附带单调 `kickEpoch`；重放 `pendingDeltaQueue` 时，若增量事件的 `kickEpoch >= snapshot.kickEpoch`（或快照中无此弹丸），则用更新坐标覆盖，彻底消除快照传输期间的竞态丢失。
- **渲染侧设备分级降级**：
  - 模拟层 `RestingProjectilePool` 全端统一上限 **`10,000`**（确保任何设备的踢弹与踩弹网格物理完全一致）；
  - 渲染层 `ArenaSceneManager` 按 `RenderQualityConfig.preset` 设置独立可视上限：`low = 1,500`、`medium = 4,000`、`high / ultra = 10,000`；超限时优先保留**距当前主相机最近 + 最新落地**的弹丸实例。

---

## 3. 消除落地弹丸“突变瞬移”：平滑滚动收敛（含球体角速度滚动）

### 3.1 误差分区处理策略

当客户端收到发射方发来的权威 `RestingShot`（或踢弹停稳纠偏 `RestingKickDeltaBatch`）目标落点 $\mathbf{p}_{\text{auth}}$ 时，与本地对应弹丸的当前/预测落点 $\mathbf{p}_{\text{local}}$ 计算欧氏距离 $d = \|\mathbf{p}_{\text{auth}} - \mathbf{p}_{\text{local}}\|$：

| 误差区间 | 处理分支 | 视觉与逻辑行为 |
|---|---|---|
| **$d < 0.02\text{ m}$ (`< 2 cm`)** | **静默死区（`SNAP_SILENT`）** | 不启动插值拉扯，视觉坐标留在 $\mathbf{p}_{\text{local}}$；逻辑池与 2D 网格坐标同步记录 $\mathbf{p}_{\text{auth}}$，保证后续确定性踢弹起点完全一致 |
| **$0.02\text{ m} \le d \le 1.50\text{ m}$** | **平滑滚动收敛（`CONVERGING_ROLL`）** | 在自适应时长 $T_{\text{conv}} \in [0.25, 0.50]\text{ s}$ 内沿地形贴地**减速纯滚**至 $\mathbf{p}_{\text{auth}}$，叠加真实球体角速度旋转 |
| **$d > 1.50\text{ m}$** | **异常分叉重定位（`FADE_RELOCATE`）** | 防止跨半场鬼畜超速滑行：`120 ms` 缩小淡出（`scale: 1 → 0.05`）→ 瞬移至 $\mathbf{p}_{\text{auth}}$ → `120 ms` 弹出恢复（`scale: 0.05 → 1`） |

**飞行中提前到达权威落点的处理**：
- 若本地对应弹丸仍在 `FLYING` 状态且**尚未落地**（高延迟或网络乱序）：
  - 若预计距首次触地 `<= 0.12 s`（或水平距离已落入 `1.5 m` 内），让弹丸继续自然飞行直至首次触地，再无缝转入 `CONVERGING_ROLL`；
  - 若仍处于高速远程飞行（距目标 `> 1.5 m` 且时间超 `0.12 s`），直接切 `FADE_RELOCATE` 避免悬空水平漂移。

### 3.2 平滑滚动收敛数学模型与 TypeScript 实现

1. **自适应滚动收敛时长**：
   $$T_{\text{conv}}(d) = \text{clamp}\!\left(0.25 + 0.25 \cdot \frac{d - 0.02}{1.48},\; 0.25,\; 0.50\right)$$
   - `5 cm` 偏差在 `0.255 s` 内温和滚到位（等效初速 ~`0.59 m/s`）；
   - `1.2 m` 偏差在 `0.45 s` 内减速滚停（等效初速 ~`8.0 m/s` 快速衰减，观感酷似真实小弹丸最后一段贴地滚停）。
2. **Ease-Out Cubic 位置曲线 + 地形贴合**：
   $$u = \text{clamp}(t / T_{\text{conv}}, 0, 1), \qquad s(u) = 1 - (1 - u)^3$$
   $$x_{\text{vis}}(t) = x_0 + s(u)(x_{\text{auth}} - x_0), \qquad y_{\text{vis}}(t) = y_0 + s(u)(y_{\text{auth}} - y_0)$$
   $$z_{\text{vis}}(t) = \text{floorZ}(x_{\text{vis}}, y_{\text{vis}}) + R_{\text{ammo}}$$
   （其中 17mm 球 $R_{\text{ammo}} = 0.0084\text{ m}$，42mm 球 $R_{\text{ammo}} = 0.021\text{ m}$；利用 `sampleArenaFloorZ` 防止滚过斜坡或台阶边沿时穿模入地。）
3. **无滑动纯滚四元数更新**：
   每帧取水平位移增量 $\Delta\mathbf{r} = (\Delta x, \Delta y, 0)$，路程 $\Delta l = \sqrt{\Delta x^2 + \Delta y^2}$：
   - 滚转轴：$\hat{\mathbf{a}} = \hat{\mathbf{z}} \times \frac{\Delta\mathbf{r}}{\Delta l} = \left(-\frac{\Delta y}{\Delta l},\; \frac{\Delta x}{\Delta l},\; 0\right)$
   - 滚转角：$\Delta\theta = \frac{\Delta l}{R_{\text{ammo}}}$
   - 姿态累乘：$\mathbf{q}_{\text{next}} = \text{quatFromAxisAngle}(\hat{\mathbf{a}}, \Delta\theta) \otimes \mathbf{q}_{\text{curr}}$

```ts
export interface ConvergingRollState {
  shotKey: bigint;          // (BigInt(shooterId) << 32n) | BigInt(shotId)
  slotIndex: number;        // 在 RestingProjectilePool 中的槽位索引
  mode: 'roll' | 'fade-relocate';
  startPos: Vec3Tuple;
  targetPos: Vec3Tuple;
  prevVisPos: Vec3Tuple;
  visOrientation: QuatTuple;
  elapsedSec: number;
  durationSec: number;      // roll: 0.25..0.50s; fade-relocate: 0.24s (0.12 out + 0.12 in)
  radiusM: number;
}

export function stepConvergingRoll(
  c: ConvergingRollState,
  dt: number,
  floorZAt: (x: number, y: number) => number
): { position: Vec3Tuple; orientation: QuatTuple; scale: number; finished: boolean } {
  c.elapsedSec += dt;
  const u = clamp(c.elapsedSec / Math.max(1e-4, c.durationSec), 0, 1);

  if (c.mode === 'fade-relocate') {
    if (u < 0.5) {
      const s = 1 - (u * 2) * 0.95; // 1.0 -> 0.05
      return { position: c.startPos, orientation: c.visOrientation, scale: s, finished: false };
    }
    const s = 0.05 + ((u - 0.5) * 2) * 0.95; // 0.05 -> 1.0
    return {
      position: c.targetPos,
      orientation: c.visOrientation,
      scale: u >= 1 ? 1 : s,
      finished: u >= 1,
    };
  }

  // Smooth Ease-Out Cubic rolling
  const ease = 1 - (1 - u) * (1 - u) * (1 - u);
  const nx = c.startPos.x + (c.targetPos.x - c.startPos.x) * ease;
  const ny = c.startPos.y + (c.targetPos.y - c.startPos.y) * ease;
  const floorZ = floorZAt(nx, ny);
  const nz = Math.max(floorZ + c.radiusM, c.startPos.z + (c.targetPos.z - c.startPos.z) * ease);

  const dx = nx - c.prevVisPos.x;
  const dy = ny - c.prevVisPos.y;
  const dist = Math.hypot(dx, dy);
  if (dist > 1e-5) {
    const axis: Vec3Tuple = { x: -dy / dist, y: dx / dist, z: 0 };
    const deltaAngle = dist / c.radiusM;
    const dq = quatFromAxisAngle(axis, deltaAngle);
    c.visOrientation = multiplyQuatNormalized(dq, c.visOrientation);
  }

  c.prevVisPos = { x: nx, y: ny, z: nz };
  return {
    position: u >= 1 ? c.targetPos : c.prevVisPos,
    orientation: c.visOrientation,
    scale: 1,
    finished: u >= 1,
  };
}
```

**渲染接口最小改动**：在 `web/src/contracts/IRenderBackend.ts` 的 `RenderProjectileState` 中新增两个可选字段 `orientation?: QuatTuple` 与 `visualScale?: number`；在 `ArenaSceneManager.ts:1844` 的 `syncProjectiles` 中将硬编码 `_tmpQuat.identity()` 替换为消费 `p.orientation`，并为落地弹丸球体材质添加极轻微的粗糙度噪点/接缝高光，使滚转清晰可见。

---

## 4. 确定性车轮碾压踢弹模型 + 2 Hz 停稳纠偏批

### 4.1 借鉴 `KevinXu07/rmul-1v1` 的平动 + 小陀螺切向速度踢弹模型

对场上**全部在线车辆**（本车 + 远端同步车辆）均在本地每帧（60 Hz）执行完全相同的确定性碾压检测，利用 §5 的 2D 稀疏空间网格仅扫描车辆包围圆覆盖的格子（平均每车检查 `10 ~ 40` 颗弹丸）。

#### 4.1.1 触发与速度分解公式

设机器人底盘中心坐标 $\mathbf{c} = (c_x, c_y, c_z)$、水平平动速度 $\mathbf{v}_c = (v_x, v_y, 0)$、绕 Z 轴自转角速度 $\omega_z$（小陀螺时通常 $|\omega_z| \in [6, 15]\text{ rad/s}$）、底盘清扫半径 $R_{\text{sweep}}$（由 `manifest.standingPose.collisionRadiusM + R_ammo` 决定，不写死车型分支，遵守门禁 1！）：

1. **高度与水平触发门控**：
   - 弹丸处于 `RESTING` 且 `simTime - shot.lastKickedAt >= 0.15 s`（防同一车轮连续 60Hz 重复抽打）；
   - 相对底盘脚底高度 $|p_z - c_{\text{floorZ}}| < 0.05\text{ m}$；
   - 水平偏移 $\mathbf{r} = (p_x - c_x,\; p_y - c_y)$，满足 $r = \|\mathbf{r}\| \le R_{\text{sweep}}$。
2. **接触点线速度合成（平动 + 小陀螺切向速度）**：
   $$\mathbf{v}_{\text{contact}} = \begin{pmatrix} v_x - \omega_z r_y \\ v_y + \omega_z r_x \end{pmatrix}$$
   若 $v_{\text{mag}} = \|\mathbf{v}_{\text{contact}}\| < 0.25\text{ m/s}$，则车辆接近静止，不触发踢弹。
3. **径向外推 + 切向甩飞 + 确定性微扰动**：
   设单位径向向量 $\hat{\mathbf{e}}_r = \mathbf{r} / \max(r, 10^{-4})$（若弹丸恰在车底正中心 $r < 10^{-4}$，用 $\hat{\mathbf{e}}_r = \mathbf{v}_{\text{contact}} / v_{\text{mag}}$）：
   - 先构造确定性基础速度：
     $$\mathbf{v}_{\text{base}, xy} = k_v \mathbf{v}_{\text{contact}} + k_r \cdot v_{\text{mag}} \cdot \hat{\mathbf{e}}_r$$
   - 对 $\mathbf{v}_{\text{base}, xy}$ 施加确定性偏航角微扰 $\delta\phi \in [-12^\circ, +12^\circ]$ 与速率微扰 $(1 + \delta s) \in [0.85, 1.15]$，并生成确定性微弹起速度：
     $$v_z = \text{clamp}\!\left(k_z \cdot v_{\text{mag}} + 0.14 \cdot u_{\text{lift}},\; 0.04,\; v_{z,\max}\right)$$
   - **按弹种物理参数表**（由 `ammoType` 决定，零车型硬编码）：

| 弹种 | $k_v$（速度传递） | $k_r$（径向排挤） | $k_z$（跳起系数） | $v_{xy,\max}$ | $v_{z,\max}$ | 贴地滚动等效摩擦 $\mu_{\text{roll}}$ |
|---|---:|---:|---:|---:|---:|---:|
| **`17mm` 小弹丸** (3.2 g) | `0.65` | `0.45` | `0.12` | `4.5 m/s` | `1.10 m/s` | `0.14` |
| **`42mm` 大弹丸** (41 g) | `0.45` | `0.30` | `0.06` | `2.8 m/s` | `0.45 m/s` | `0.18` |

4. **关键安全红线（被踢弹丸不可误触发装甲扣血！）**：
   - 弹丸被唤醒进入 `KICKED_ROLLING` 状态后，**强制置 `hasImpacted = true` 且 `canDealDamage = false`**，仅做地形/墙体反弹与贴地滚动减速，**绝不参与 `tryBuildDamageEvent` 装甲板判伤**，彻底避免“小陀螺把地上弹丸踢到敌方装甲板触发 0x0206 假伤害”的规则漏洞！

### 4.2 跨语言比特一致的确定性哈希（严格禁用 `Math.random()`）

为了确保 Web（TypeScript）与原生桌面（C#）对同一颗被踢弹丸算出**比特级完全一致**的扰动方向，采用无符号 32-bit `SplitMix32 / MurmurHash3 fmix32` 哈希，仅以 `(shooterId, shotId, eventIndex)` 为输入：

```ts
// TypeScript 版（web/src/sim/combat/DeterministicKickHash.ts）
export function kickHashU32(shooterId: number, shotId: number, eventIndex: number): number {
  let h = (Math.imul(shooterId >>> 0, 0x9e3779b1) ^
           Math.imul(shotId >>> 0, 0x85ebca6b) ^
           Math.imul(eventIndex >>> 0, 0xc2b2ae35)) >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

/** 一次哈希拆出 3 个独立确定性浮点：uAngle ∈ [-1,1], uSpeed ∈ [-1,1], uLift ∈ [0,1] */
export function sampleDeterministicKickJitter(
  shooterId: number,
  shotId: number,
  eventIndex: number
): { uAngle: number; uSpeed: number; uLift: number } {
  const h1 = kickHashU32(shooterId, shotId, eventIndex);
  const h2 = kickHashU32(shooterId, shotId, (eventIndex + 0x9e37) >>> 0);
  // 11-bit + 11-bit + 10-bit 精确拆分（无浮点平台差异）
  const uAngle = ((h1 & 0x7ff) / 1023.5) - 1.0;          // [-1, +1]
  const uSpeed = (((h1 >>> 11) & 0x7ff) / 1023.5) - 1.0; // [-1, +1]
  const uLift = (h2 & 0x3ff) / 1023.0;                   // [0, +1]
  return { uAngle, uSpeed, uLift };
}
```

```csharp
// C# 原生端 1:1 对等实现（unchecked uint 乘法与 TS Math.imul 比特全同）
public static uint KickHashU32(uint shooterId, uint shotId, uint eventIndex)
{
    unchecked
    {
        uint h = (shooterId * 0x9E3779B1u) ^ (shotId * 0x85EBCA6Bu) ^ (eventIndex * 0xC2B2AE35u);
        h ^= h >> 16;
        h *= 0x85EBCA6Bu;
        h ^= h >> 13;
        h *= 0xC2B2AE35u;
        h ^= h >> 16;
        return h;
    }
}
```

### 4.3 2 Hz 停稳增量纠偏批（解决偶发跨端微小漂移）

尽管两端的初始落点与踢弹规则高度一致，但远端车辆经 30Hz 插值平滑后与本车真实 400Hz 轨迹仍可能存在 `2~8 cm` 相位差，偶尔导致边缘弹丸“本车踢到了、远端没擦到”。采用极低带宽的**碾压者停稳纠偏机制**：

1. **只记录本车踢出的弹丸**：当**本机控制车辆**触发某弹丸踢出时，标记 `shot.localKickOrigin = { x, y, z }` 并置 `shot.pendingSettleReport = true`。
2. **停稳过滤（位移 `> 15 cm`）**：当该弹丸经 `0.3~1.8 s` 减速重新停稳（速度 `< 0.12 m/s`）时，计算总位移 $D = \|\mathbf{p}_{\text{final}} - \mathbf{p}_{\text{origin}}\|$：
   - 若 $D \le 0.15\text{ m}$：忽略不发（肉眼与打滑网格几乎无感）；
   - 若 $D > 0.15\text{ m}$：将其 `(shooterId, shotId, kickEpoch, qx, qy, qzMeta)` 压入 `settleCorrectionQueue`（同弹丸多次被踢自动覆盖合并，仅发最新停稳位）。
3. **2 Hz 定时合批下发**：每 `500 ms` 最多取出 `64` 颗（单批 `<= 650 B`，峰值上行仅 **`1.3 KB/s`**）打成一条 `RestingKickDeltaBatch` 经 Ch1 发往全房。
4. **接收端平滑吸收**：各端收到后校验 `kickEpoch`（拒绝过期包），把最终停稳坐标喂入 §3 的 **`stepConvergingRoll`** 平滑滚动到位，零瞬移且全房长期一致。

---

## 5. 轻量 2D 空间网格与单轮动态 `geom_friction` 踩弹打滑

### 5.1 零 GC 2D 空间密度网格设计

将静止弹丸索引同时服务于**踢弹空间粗筛**和**车轮触地密度查询**，彻底消除 $O(N)$ 全表扫描：

```ts
export const PELLET_GRID_CELL_M = 0.10;   // 10cm × 10cm（匹配车轮接触印迹尺度）
export const PELLET_GRID_W = 320;         // 覆盖 32.0m（RMUC 28m + 4m 余量）
export const PELLET_GRID_H = 200;         // 覆盖 20.0m（RMUC 16m + 4m 余量）
export const PELLET_GRID_CELLS = PELLET_GRID_W * PELLET_GRID_H; // 64,000 格
export const MAX_RESTING_SLOTS = 10_000;

export class RestingPelletSpatialGrid {
  /** 每格 17mm / 42mm 静止弹丸数量（各 64 KB，供车轮打滑 O(1) 采样） */
  readonly count17 = new Uint8Array(PELLET_GRID_CELLS);
  readonly count42 = new Uint8Array(PELLET_GRID_CELLS);
  /** 每格加权平均高度（mm，用于区分高地/低区跨层不误触发） */
  readonly meanZMm = new Int16Array(PELLET_GRID_CELLS);

  /** 侵入式单链表索引（共 296 KB，供踢弹 O(k) 遍历格内弹丸，零对象分配） */
  readonly cellHead = new Int32Array(PELLET_GRID_CELLS).fill(-1);
  readonly nextSlot = new Int32Array(MAX_RESTING_SLOTS).fill(-1);
  readonly prevSlot = new Int32Array(MAX_RESTING_SLOTS).fill(-1);
  readonly slotCell = new Int32Array(MAX_RESTING_SLOTS).fill(-1);

  /** lab_flat 无界场地动态重锚定偏移；固定场地恒为 (-16.0, -10.0) */
  originX = -16.0;
  originY = -10.0;
}
```

- **总内存占用**：`64 KB + 64 KB + 128 KB + 256 KB + 40 KB + 40 KB + 40 KB = 632 KB`（固定连续 TypedArray，零 GC 停顿）；
- **增删复杂度**：弹丸落地插入、被踢唤醒摘除均为严格的 **`O(1)`** 双向链表操作。

### 5.2 单轮触地密度采样与摩擦衰减物理模型

对机器人的第 $i$ 个车轮，取其真实世界触地点 $(w_{x,i}, w_{y,i}, w_{z,i})$（由物理引擎直接给出 `geom_xpos` 底部，或由车体位姿 + 清单轮偏移投影）：

1. **高程过滤 + 3×3 高斯加权密度采样**（采样半径覆盖轮印 $\pm 15\text{ cm}$）：
   $$n_{\text{eff}, i} = \sum_{dx=-1}^{1}\sum_{dy=-1}^{1} K(dx, dy) \cdot \mathbb{I}\!\left[|z_{\text{cell}} - w_{z,i}| < 0.06\text{ m}\right] \cdot \Big(N_{17}(c) + 2.5 \cdot N_{42}(c)\Big)$$
   其中 3×3 归一化权重核（中心轮辙权重最高）：
   $$K = \begin{pmatrix} 0.25 & 0.50 & 0.25 \\ 0.50 & 1.00 & 0.50 \\ 0.25 & 0.50 & 0.25 \end{pmatrix}$$
2. **等效滚珠打滑摩擦倍率曲线**：
   $$m_i^{\text{raw}} = \mu_{\min,\text{ratio}} + (1 - \mu_{\min,\text{ratio}}) \cdot \exp\!\left(-\lambda \cdot n_{\text{eff}, i}\right)$$
   - 推荐默认标定参数：$\mu_{\min,\text{ratio}} = 0.22$，$\lambda = 0.35$：
     - 0 颗弹丸：$m_i = 1.00$（满抓地力）
     - 1 颗 17mm 在轮下：$m_i \approx 0.77$（轻微打滑感）
     - 3 颗 17mm 密集：$m_i \approx 0.49$（明显推头/起步空转）
     - ≥ 6 颗 17mm 或 ≥ 2 颗 42mm：$m_i \approx 0.31 \to 0.22$（强滚珠打滑，仍保留 22% 基础摩擦不致失控永动）
3. **时间一阶低通平滑（防止 MuJoCo 接触求解器高频抖振）**：
   $$m_i(t) = m_i(t - \Delta t) + \left(1 - e^{-\Delta t / \tau_{\text{slip}}}\right) \cdot \left(m_i^{\text{raw}} - m_i(t - \Delta t)\right), \qquad \tau_{\text{slip}} = 0.035\text{ s}$$

### 5.3 关键 MuJoCo 工程细节：`geom_priority` 陷阱与双模式精确落地

> **重大代码实证防坑（必须先修）**：  
> 查阅 `assets/arenas/*/physics/arena.xml` 可见场地地面定义均为 `friction="1.0 0.01 0.002"` 且默认 `priority="0"`。MuJoCo 接触对默认在同 `priority` 下取 **`max(geom1.friction, geom2.friction)`**！  
> - 原生端 `MujocoModelBuilder.cs:342` 已给所有机器人 geom 注入了 `el.SetAttributeValue("priority", "1")`，因此修改轮胶 `geom_friction` 可以直接把接地摩擦压低到 `< 1.0`；  
> - **但 Web 端 `MujocoDirectCore.ts:276`（`composeCombinedSceneXml`）目前尚未为机器人 geom 注入 `priority="1"`**！若直接调低 `model.geom_friction[treadGeomId * 3]` 而不把 `model.geom_priority[treadGeomId]` 设为 `1`，MuJoCo 仍会取地面的 `1.0`，踩弹打滑将在 WASM 物理接触层完全静默失效！

#### 5.3.1 模式 A：原生 MuJoCo / 本地引擎 Renode MCU 硬件在环模式

在 `MujocoArenaPhysicsWorld.cs`（第 79、409–423 行）与 `MujocoArenaPhysicsWorld.Peripherals.cs`（第 72–77 行）中，原生端已把轮与全向轮滚子 geom 收集在 `b.Treads` 并能直接写入 `OffModelGeomFriction`：

1. 将扁平的 `List<int> Treads` 升级为按车轮分组的 `WheelTreadGroup[]`：
   ```csharp
   public sealed class WheelTreadGroup
   {
       public int WheelIndex;
       public int WheelBodyId;
       public int[] TreadGeomIds = [];       // wheel_leg 为 1 个圆柱；全向轮为该轮下属全部滚子 capsule
       public double BaseSlideFriction = 0.52;
       public double BaseRollFriction = 0.001;
       public double SmoothedMultiplier = 1.0;
   }
   ```
2. 仅在 **Hardware / MCU 模式**（`b.ExternalJointTorquesNm != null`）下，每 5ms（200 Hz，无需 400 Hz 每子步重复写）根据各轮 `WheelBodyId` 世界坐标 `xpos` 查 2D 网格并更新：
   ```csharp
   var frictionPtr = MujocoNative.ReadDoublePtr(_model, MujocoNative.OffModelGeomFriction);
   foreach (var wg in b.WheelTreadGroups)
   {
       double slide = Math.Clamp(baseWheelMu * wg.SmoothedMultiplier, 0.08, 3.0);
       double roll  = wg.BaseRollFriction * (0.4 + 0.6 * wg.SmoothedMultiplier);
       foreach (int gid in wg.TreadGeomIds)
       {
           frictionPtr[gid * 3 + 0] = slide;
           frictionPtr[gid * 3 + 2] = roll;
       }
   }
   ```
3. **里程计真实反馈闭环**：在 MCU 闭环模式下，由于 `geom_friction` 真实降低，电机 PID 施加同样转矩时打滑车轮角速度 `qvel[wheel.Dof]` 瞬间飙升空转，电控固件通过 `ReadJointState` 读到的编码器速度积分自动产生与真机一致的**里程计滑移误差**，轮腿 LQR/VMC 也会真实感知到轮地打滑扰动！

#### 5.3.2 模式 B：Web `mujoco-js` WASM Worker（`MujocoDirectCore.ts` + `PhysicsBridge.ts`）与原生直控模式

**零大数据跨 Worker 传输设计**：10,000 颗弹丸与 2D 空间网格留在主线程 `BallisticsEngine` 中；`PhysicsBridge.ts` 在每帧发往 Worker 的 `WorkerStepRequest` 中仅新增 1 个极轻数组（16~32 字节），Worker 回包 `WorkerStateResponse` 返回各轮世界触地点 `wheelContactsWorld` 供下一帧主线程采样：

```ts
// web/src/sim/physics/MujocoDirectCore.ts 扩展字段
export interface WorkerStepRequest {
  // ... 保持现有字段不变 ...
  /** 各车轮（按 manifest.kinematics.wheelJoints 顺序）的踩弹摩擦倍率 [0.22 .. 1.0] */
  wheelSlipMultipliers?: readonly number[];
}

export interface WorkerStateResponse {
  // ... 保持现有字段不变 ...
  /** 各车轮触地世界坐标（供主线程 O(1) 采样 2D 弹丸网格） */
  wheelContactsWorld?: readonly Vec3Tuple[];
  /** 各车轮当前打滑后的有效角速度（rad/s，供里程计/示波器遥测） */
  wheelAngularVelRadS?: readonly number[];
}
```

在 `MujocoDirectCore.ts` 内部双轨生效（既支持直控手感，也预留未来 Web-MCU 模式）：
1. **初始化时确保 `geom_priority` 与轮位记录**：在 `bindModelMetadata()` 绑定 `this.wheels` 时，除收集每个车轮及其子滚子体下属全部 `treadGeomIds` 并显式设 `model.geom_priority[gid] = 1`、记录 `baseFriction` 外，同步在 `WheelBinding` 上保存循环中已累加的底盘局部坐标 `localX / localY`（区别于现有用于运动学投影的 `x = axisY, y = -axisX`）。
2. **更新 `model.geom_friction`**：若存在物理接触牵引（非直控 `0.001` 切向屏蔽模式），按单轮 `m_i` 实时写入 `model.geom_friction[gid * 3]`。
3. **直控模型（`applyDirectController`）真实单轮打滑 + 非对称偏航扰动**：
   - 设各轮倍率 $m_0, \dots, m_{W-1}$，计算等效底盘平均摩擦 $\mu_{\text{eff}} = \mu_{\text{base}} \cdot \left(\frac{1}{W}\sum_i m_i\right)$：
     - 用 $\mu_{\text{eff}}$ 驱动横向防滑刹车系数 `1 - Math.exp((-mu_eff * dt) / 0.004)`、牵引上限 `grip = Math.min(1, mu_eff / DEFAULT_WHEEL_FRICTION / demand)` 与 `followAim` 转向抓地力 —— 踩进弹丸堆时车辆立刻出现真实的加速变肉、刹车制动距离拉长与过弯侧滑！
   - **单侧踩弹非对称偏航力矩（关键手感差异化）**：
     当左轮与右轮踩弹密度不同时，在加速/制动瞬间产生真实力矩差叠加到 `tauZBody`：
     ```ts
     // 计算左右轮抓地力矩不平衡（利用 wheel.y 相对底盘中心横向力臂，通用兼容双轮腿与四轮底盘！）
     let asymMoment = 0;
     for (let i = 0; i < this.wheels.length; i++) {
       const w = this.wheels[i];
       const m = clamp(req.wheelSlipMultipliers?.[i] ?? 1.0, 0.22, 1.0);
       // 沿车头方向驱动力分量 fxBody 乘以单轮 (m - meanM) 与横向力臂 (-w.localY)
       asymMoment += (fxBody / this.wheels.length) * (m - meanMultiplier) * (-w.localY);
     }
     tauZBody += clamp(asymMoment * 0.85, -18.0, 18.0);
     ```
     效果：右轮压过弹丸堆、左轮在干净胶皮上急加速时，左轮提供更强向前推力，车头自然向右（打滑侧）偏航跑偏，驾驶员必须反打方向修正！
   - **单轮空转角速度与里程计滑移**：在 `MujocoDirectCore.ts:1512` 同步 `qvel[wheel.dofAdr]` 时，对打滑轮（`m_i < 0.98`）在驱动指令存在期间叠加物理滑移率：
     $$\omega_{\text{wheel}, i} = \omega_{\text{kin}, i} + \text{driveSign}_i \cdot \frac{(1 - m_i) \cdot v_{\text{cmd}}}{R_{\text{wheel}}} \cdot 0.65$$
     使轮子在渲染中真实高速空转、且轮速里程计读数产生真实正滑移误差。

---

## 6. 性能与内存预算实算（10,000 颗弹丸 × 14 辆车）

### 6.1 每帧 CPU 耗时预算（60 Hz 主循环，帧预算 `16.67 ms`）

| 子模块 | 运算量（7V7 极端 10,000 颗满地 + 14 辆车全速小陀螺） | 桌面端估算 | 中端移动端估算 |
|---|---|---:|---:|
| 2D 空间网格增量维护 | 每帧 `~15` 次 `O(1)` 增删（落地/被踢） | `< 0.002 ms` | `< 0.005 ms` |
| 14 辆车单轮密度采样 | `14 × 4 轮 × 9 格 = 504` 次 TypedArray 访存 | `0.012 ms` | `0.035 ms` |
| 14 辆车确定性踢弹粗筛 + 哈希 | 经 2D 网格仅扫车底周围平均 `25` 颗 × 14 = `350` 颗 | `0.055 ms` | `0.140 ms` |
| 活跃/被踢滚动弹丸步进 | 并发滚动上限 `300` 颗（1ms 或 16ms 贴地积分） | `0.110 ms` | `0.260 ms` |
| 平滑滚动收敛视觉更新 | 并发收敛上限 `200` 颗（Cubic + 四元数） | `0.035 ms` | `0.085 ms` |
| Worker 摩擦倍率通信 + WASM 写入 | 16 B `wheelSlipMultipliers` + 4~32 次 `Float64` 写 | `0.006 ms` | `0.015 ms` |
| **`InstancedMesh` 脏区间上传（关键优化）** | **静态静止弹丸仅增量上传变动槽位（`addUpdateRange`），绝不每帧拷贝 10,000 × 64B = 640 KB！** | `0.075 ms` | `0.190 ms` |
| **总增量 CPU 开销** | — | **`~0.295 ms`** (`1.8%`) | **`~0.730 ms`** (`4.4%`) |

> **渲染层关键防坑提示**：现状 `ArenaSceneManager.ts:1834` 每帧遍历全部 `projectiles` 数组并全量重写 `restingProjectiles17Mesh.instanceMatrix`。当静止弹丸扩至 `10,000` 颗时，全量重算 10,000 个 `Matrix4.compose()` + 640 KB GPU buffer 上传将吞掉 `2~4 ms/帧`！立项时必须升级为**静态槽位常驻 + 脏槽位位图（`dirtyRestingSlots`）增量刷新**，每帧只更新新落地、正在收敛或被踢醒的几十个槽位。

### 6.2 内存与网络带宽预算

| 资源项 | 预算值 | 说明 |
|---|---:|---|
| 10,000 颗弹丸逻辑池（SoA TypedArrays） | `~440 KB` | `pos(3×f32) + shooterId(u8) + shotId(u32) + kickEpoch(u16) + flags(u8) + z/vel` |
| 2D 空间网格（64,000 格 + 链式索引） | `~632 KB` | 固定预分配，整局零 GC |
| `InstancedMesh` 10,000 矩阵显存 | `~640 KB` | 17mm + 42mm 合计 `< 1.3 MB` 显存 |
| 入房/重连按需全量快照（10,000 颗） | **`20 ~ 29 KB`** | 仅按需拉取 1 次，2~3 片，10 Mbps 耗时 `< 25 ms` |
| 局内 2 Hz 踢弹停稳纠偏流 | **`0 ~ 1.3 KB/s`** | 仅位移 `> 15 cm` 才发，无人碾压弹丸时恒为 `0 B/s` |

---

## 7. 多端一致性与物理真实性验证方案

所有自动化测试严格遵循无头静默规范（Node Vitest / `.NET xUnit` / Chromium `--headless=new`，绝不弹可见前台窗口）。

### 7.1 协议与编解码契约测试（Web + Native 双端互通）

1. **10,000 颗往返精度与体积基准**：
   - 生成模拟 7V7 实战聚簇分布的 `10,000` 颗 17mm/42mm 弹丸（含斜坡、高地、隧道不同 Z 高度）；
   - Web 编码 → `deflate-raw` → 断言压缩体积 **`< 30 KB`** → .NET `DeflateStream` 解压（及反向）；
   - 断言 100% 弹丸的 `(shooterId, shotId, ammoType, kickEpoch)` 精确还原，三维坐标误差严格 **`<= 0.5 mm`**，全流程解压耗时 **`< 3 ms`**。
2. **Zip-Bomb 与异常包防御**：输入篡改 `uncompressed_bytes > 128 KB` 或损坏 CRC32 的分片，断言安全拒绝并触发重传退避，零内存溢出。

### 7.2 视觉平滑收敛验证

- **边界行为单测**：
  - `1.5 cm` 偏差：断言不进入收敛队列，视觉位置 0 抖动；
  - `0.60 m` 偏差：断言 `durationSec ∈ [0.34, 0.36] s`，首帧速度平滑、末帧速度收敛到 0，任意时刻 $z_{\text{vis}} \ge \text{floorZ} + R_{\text{ammo}}$，累计滚转角严格等于路径弧长 $/ R_{\text{ammo}}$；
  - `2.20 m` 偏差：断言走 `fade-relocate` 分支，无超高速跨场滑行。

### 7.3 确定性踢弹与多端一致性仿真测试

1. **TS ↔ C# 跨语言哈希 Golden Vectors 测试**：准备 1,000 组 `(shooterId, shotId, eventIndex)` 固定测试向量，断言 TypeScript `kickHashU32` 与 C# `KickHashU32` 逐比特 100% 相同。
2. **双端无头对抗漂移压测（60 秒，1,000 颗弹丸走廊）**：
   - 模拟主机（本地 400Hz 轨迹）与远端客户端（经 30Hz 打包 + `40 ms` 延迟 + `10 ms` 抖动插值轨迹）同步驾驶小陀螺战车反复碾压 1,000 颗弹丸堆：
     - **纯确定性基线（关闭 2 Hz 纠偏）**：断言 30 秒后 `>= 88%` 的被踢弹丸双端距离偏差 `< 15 cm`，且两端的 2D 网格车轮平均密度误差 `< 10%`；
     - **开启 2 Hz 停稳纠偏（`> 15 cm` 阈值）**：断言每轮停稳后 1 秒内 `100%` 弹丸双端位置偏差收敛至 **`< 2 cm`**，且全过程无任何误触装甲板伤害事件（`falseDamageEvents === 0`），纠偏带宽均值 `< 0.8 KB/s`。

### 7.4 踩弹物理打滑与里程计反馈测试（WASM + Native 双端）

1. **对称满铺弹丸直道加速对照测试**（`lab_flat`，在 `x ∈ [1.0, 4.0] m` 铺设 400 颗/m² 密度弹丸带）：
   - 干净地面 vs 弹丸带以同等指令全速加速 2 秒：
     - 断言弹丸带内实测加速度衰减 **`>= 35%`**，制动距离拉长 **`>= 40%`**；
     - 断言车轮编码器积分距离比真实底盘位移超前 **`>= 15%`**（真实里程计打滑特征）；
     - 断言 MuJoCo 稳定无发散（`circuitBreakerTrips === 0`，全程无 `NaN/Inf` 或穿地）。
2. **单侧压弹丸非对称偏航测试**（仅在右侧车轮轨迹 `y < 0` 铺设密集弹丸带，左侧保持干净地面）：
   - 直线全油门加速 1.5 秒（不手动修正方向）：
     - 断言底盘发生可复现的向打滑侧偏航（`abs(yawDeltaRad) >= 0.08 rad`），验证 `geom_priority = 1` 与非对称偏航力矩均真实生效。
3. **跨层隔离防误触测试**：在 `rmuc2027_7v7` 高地下方低区堆满 200 颗弹丸，机器人行驶在上方高地同 `(x, y)` 处，断言高程差过滤生效，摩擦倍率保持 `1.00`（绝不隔空打滑）。
