# SimMaster 系统架构与数据流图

配套思维导图见 [ARCHITECTURE-MAP.md](./ARCHITECTURE-MAP.md)，跨模块硬契约见 [ARCHITECTURE-CONTRACT.md](./specs/ARCHITECTURE-CONTRACT.md)。

---

## 1. 全系统模块拓扑

```mermaid
flowchart LR
  subgraph Client["统一前端 (web/)"]
    UI["React 19 HUD & 设置"]
    Sim["Worker MuJoCo WASM & 2027 裁判"]
    Net["MQTT/Nostr + WebRTC 4 通道"]
    RB["IRenderBackend 抽象层"]
    WebG["ThreeJsRenderBackend<br/>(WebGPU / WebGL2)"]
    NativeView["RenderShmBackend<br/>浏览器 WS / 桌面 SMFB"]
    UI --> Sim
    Sim --> Net
    Sim -->|"RenderFrameState (Z-up)"| RB
    RB --> WebG
    RB --> NativeView
  end

  subgraph Shell["Electron 桌面壳 (desktop/)"]
    Main["main.cjs<br/>(单实例 / 进程托管 / simmaster://)"]
    ShmBridge["shm-bridge.cjs<br/>(koffi 64B SMFB)"]
  end

  subgraph Backend["本地无头后端 (backend/)"]
    Engine["SimMaster.Engine (.NET 8)<br/>独立版默认 127.0.0.1:18740–18744"]
    Phys["SimMaster.Physics<br/>(原生 MuJoCo 1 kHz)"]
    Boards["*.board.json + ecu.json"]
    Mcu["SimMaster.Mcu · Wire v7<br/>IMcuEmulatorSession"]
    Renode["Renode 1.17.1<br/>one process per vehicle"]
    Qemu["QEMU · simmaster-stm32<br/>one process per board"]
    Boards --> Mcu
    Mcu <--> Renode
    Mcu <--> Qemu
    Ocd["SimMaster.OpenOcd<br/>(SWD/GDB :3333)"]
    Sensors["SimMaster.Sensors<br/>(USB/IP :3241 & MID-360 UDP)"]
    Render["render / render.exe (C++17)<br/>D3D12 / Vulkan / Metal"]
  end

  subgraph Algo["战队算法端 (WSL2 / Linux / Docker)"]
    Vision["自瞄视觉 (海康 U3V / UVC)"]
    Slam["导航 SLAM (MID-360 点云 + IMU)"]
    Ide["IDE / GDB 调试器"]
  end

  Client <-->|"/ws 主控租约与 SMIC · HTTP 资产同步"| Engine
  Main -->|"内置引擎 · 私有随机回环端口"| Engine
  NativeView <-->|"/render WS 控制与浏览器画面"| Engine
  Render -->|"SMFB 双槽共享内存"| ShmBridge --> NativeView
  Engine <--> Phys
  Engine <--> Mcu
  Mcu <--> Ocd <--> Ide
  Engine <--> Sensors
  Engine <--> Render
  Sensors -->|"USB/IP (2bdf:0001 / /dev/video* / /dev/ttyACM*)"| Vision
  Sensors -->|"UDP :56300 / :56400"| Slam
  Vision -->|"USB CDC 控制回传"| Sensors
  Slam -->|"USB CDC 底盘指令"| Sensors
```

独立引擎默认仅限本机。跨机调试须[显式开启局域网配对](mcu-and-sensors-guide.md#局域网配对)。

---

## 2. 跨网多人联机与信令架构

```mermaid
sequenceDiagram
  participant Host as 房主客户端
  participant Relay as MQTT / Nostr 信令池
  participant STUN as STUN / TURN (ICE)
  participant Peer as 加入成员

  Host->>Relay: 发布房间条目 (simmaster/v1/lobby/rooms/<roomId>)
  Peer->>Relay: 订阅大厅 + 发布 query 探测
  Relay-->>Peer: 实时回传在线房间列表
  Peer->>Relay: 加入信令频道 (simmaster/v1/sig/<roomHash>/*)
  Host->>STUN: 收集 host / srflx / relay ICE 候选
  Peer->>STUN: 收集 host / srflx / relay ICE 候选
  Host<<-->>Relay: W3C Perfect Negotiation (Offer / Answer / Trickle-ICE)
  Peer<<-->>Relay: W3C Perfect Negotiation (Offer / Answer / Trickle-ICE)
  Host<<->>Peer: WebRTC P2P (ch0-pose / ch1-state / ch2-combat / ch3-control, Proto3 0.13.0)
  Note over Host,Peer: 房主维护权威时钟与 (authorityEpoch, metaVersion, arenaEpoch)<br/>本机算力慢仅降速本车，严禁拖慢全场
```

---

## 3. 开发协作、路径过滤 CI 与预览/发布闭环

```mermaid
flowchart TD
  Local["本地验证后推送功能分支<br/>./SimMaster.sh ci web"] -->|"普通推送免 CI"| PR["面向 master 的 PR"]
  PR --> CI["ci.yml · ci-path-filter.mjs<br/>按路径选择任务和依赖"]
  Master["master 推送"] --> CI
  Manual["手动全量验证<br/>workflow_dispatch"] --> CI
  CI -->|"纯文档"| Gate["CI Gate<br/>检查所有已选任务"]
  CI -->|"Web 或打包依赖"| Web["_build-web.yml<br/>共享 Web 产物与版本戳"]
  CI -->|"Engine、render 或 MCU"| Native["_build-native.yml<br/>Windows x64 · Linux x64<br/>macOS arm64"]
  Web -->|"Web 有改动"| Preview["_preview-web.yml<br/>同仓 PR 短哈希快照<br/>master 预览"]
  Web -->|"打包时复用"| Native
  Native -->|"同树已验收则免打包"| Packages["桌面与独立引擎<br/>配套 QEMU 源码"]
  Preview -->|"同仓 PR"| Comment["原地更新 PR 评论<br/>预览地址与产物链接"]
  Packages -.->|"同仓 PR"| Comment
  Web --> Gate
  Native --> Gate
  Preview --> Gate
  Comment --> Gate
  Gate -->|"PR 验收与审阅通过"| Merge["维护者合入 master"]
  Merge -->|"经批准打 v* 标签"| Release["release.yml 独立洁净构建<br/>_build-web.yml<br/>_build-native.yml"]
  Release --> Verify["核对 10 份 ZIP<br/>1 份 Web、3 份桌面<br/>3 份引擎、3 份源码<br/>生成 SHA256SUMS.txt"]
  Verify --> Publish["GitHub Release<br/>从 Web ZIP 部署 Pages"]
```
