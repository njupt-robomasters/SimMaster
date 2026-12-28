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
    ShmB["ShmRenderBackend<br/>(零拷贝 SHM)"]
    UI --> Sim
    Sim --> Net
    Sim -->|"RenderFrameState (Z-up)"| RB
    RB --> WebG
    RB --> ShmB
  end

  subgraph Shell["Electron 桌面壳 (desktop/)"]
    Main["main.cjs<br/>(单实例 / 进程托管 / simmaster://)"]
    ShmBridge["shm-bridge.cjs<br/>(koffi 64B SMFB)"]
  end

  subgraph Backend["本地无头后端 (backend/)"]
    Engine["SimMaster.Engine (.NET 8)<br/>127.0.0.1:18740 WS + 租约"]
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
    Render["render / render.exe (C++17)<br/>(Diligent D3D12 / Vulkan RT)"]
  end

  subgraph Algo["战队算法端 (WSL2 / Linux / Docker)"]
    Vision["自瞄视觉 (海康 U3V / UVC)"]
    Slam["导航 SLAM (MID-360 点云 + IMU)"]
    Ide["IDE / GDB 调试器"]
  end

  Client <-->|"WS 127.0.0.1:18740 + SMIC 副相机流"| Engine
  Main --> Engine
  Render -->|"64B SMFB 双缓冲 SHM"| ShmBridge --> ShmB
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
  Host<-->Relay: W3C Perfect Negotiation (Offer / Answer / Trickle-ICE)
  Peer<-->Relay: W3C Perfect Negotiation (Offer / Answer / Trickle-ICE)
  Host<==>Peer: WebRTC P2P (ch0-pose / ch1-state / ch2-combat / ch3-control, Proto3 0.13.0)
  Note over Host,Peer: 房主维护权威时钟与 (authorityEpoch, metaVersion, arenaEpoch)<br/>本机算力慢仅降速本车，严禁拖慢全场
```

---

## 3. 开发协作、路径过滤 CI 与预览/发布闭环

```mermaid
flowchart LR
  Dev["开发 AI / 贡献者<br/>(功能分支)"] -->|"本地同源校验<br/>./SimMaster.sh ci web"| Push["git push origin <branch>"]
  Push --> PR["Pull Request (Closes #xx)"]
  PR --> Filter["ci.yml 路径过滤（调用 _build-*.yml）"]
  Filter -->|"web/desktop/scripts/proto"| WebCI["Web & Desktop CI (~2m)<br/>node scripts/ci-check.mjs --profile web"]
  Filter -->|"backend/.NET/proto"| EngCI["Engine .NET 8 CI (~3m)<br/>Win + Linux"]
  Filter -->|"backend/render"| RtCI["Render C++17 CI<br/>源码哈希二进制缓存 (~15s 命中)"]
  PR -->|"pr-preview.yml（同仓 PR）"| Prev["CF Pages 短哈希网页预览<br/>+ 桌面/后端改动或 package-preview 标签打 Win/Linux ZIP"]
  Prev -->|"原地更新 PR 评论"| URL["短哈希预览 URL + 临时桌面 Artifact"]
  URL --> Review["维护者实测预览 + 独立审稿"]
  Review -->|"不满意：原地追加 commit"| Push
  Review -->|"通过：维护者合入 master"| Master["master（自动更新 master.simmaster.pages.dev）"]
  Master -->|"维护者同意打 v* Tag"| Rel["release.yml（复用 _build-*.yml / _package-desktop.yml）<br/>→ GitHub Release + preview/根域名 CF Pages"]
```
