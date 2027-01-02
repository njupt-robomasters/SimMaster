# SimMaster 系统架构与数据流图

配套思维导图见 [ARCHITECTURE-MAP.md](./ARCHITECTURE-MAP.md)，跨模块硬契约见 [ARCHITECTURE-CONTRACT.md](./specs/ARCHITECTURE-CONTRACT.md)。

---

## 1. 全系统模块拓扑

```mermaid
flowchart LR
  subgraph Client["统一前端 (web/)"]
    UI["React 19 HUD & 设置"]
    Sim["Worker MuJoCo WASM & 2027 裁判"]
    Net["MQTT 发现与信令 + 星型 WebRTC 4 通道"]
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

  subgraph Robot["战车包 (robots/profileId/)"]
    Body["车体 · robot.json + model/ + physics/"]
    Local["本机扩展 · local/ecu.json + local/firmware/"]
    Local -.->|绑定关节和挂点| Body
  end

  subgraph Backend["本地无头后端 (backend/)"]
    CLI["engine/cli<br/>启动与注册 · 配置 · 外设自检"]
    Engine["SimMaster.Engine (C++20)<br/>独立版默认 127.0.0.1:18740–18744"]
    Phys["engine/physics<br/>(原生 MuJoCo 1 kHz)"]
    Boards["manifests/board-*.json"]
    Mcu["engine/mcu · Wire v7"]
    Qemu["QEMU · simmaster-stm32<br/>one process per board"]
    Boards --> Mcu
    Mcu <--> Qemu
    Ocd["openocd_proxy (独立拉起)<br/>(SWD/GDB/EmberProbe)"]
    Sensors["engine/sensors<br/>(USB/IP :3241 & MID-360 UDP)"]
    Render["render / render.exe (C++17)<br/>D3D12 / Vulkan / Metal"]
  end

  subgraph Algo["战队算法端 (WSL2 / Linux / Docker)"]
    Vision["自瞄视觉 (海康 U3V / UVC)"]
    Slam["导航 SLAM (MID-360 点云 + IMU)"]
    Ide["IDE / GDB 调试器"]
  end

  Body --> Sim
  Body --> Phys
  Body --> Render
  Local -.->|按需选用| Mcu
  Client <-->|"/ws 主控租约与 SMIC · HTTP 资产同步"| Engine
  Main -->|"内置引擎 · 私有随机回环端口"| Engine
  Client -->|"用户请求唤起 · simmaster-engine://launch"| CLI
  CLI --> Engine
  External["无界面调用示例"] <-->|"HTTP · /ws · /render"| Engine
  NativeView <-->|"/render WS 控制与 SMVC / BGRA8"| Engine
  Render -->|"SMFB 双槽共享内存"| ShmBridge --> NativeView
  Engine <--> Phys
  Engine <--> Mcu
  Qemu <-->|"SWD + opcode 14"| Ocd <--> Ide
  Engine <--> Sensors
  Engine <--> Render
  Render -->|工业相机 SHM| Sensors
  Phys -->|1 kHz 位姿| Sensors
  Phys -->|SMP1| ShmBridge
  Sensors -->|"USB/IP (2bdf:0001 / /dev/video* / /dev/ttyACM*)"| Vision
  Sensors -->|"UDP :56300 / :56400"| Slam
  Vision -->|"USB CDC 控制回传"| Sensors
  Slam -->|"USB CDC 底盘指令"| Sensors
```

[独立引擎和命令行示例](engine-cli.md)默认仅限本机。跨机调试须[显式开启局域网配对](mcu-and-sensors-guide.md#局域网配对)。

---

## 2. 跨网多人联机与信令架构

```mermaid
sequenceDiagram
  participant Host as 房主
  participant Bus as MQTT 节点
  participant Peer as 客机
  participant CF as 官方凭证入口

  Note over Host,Peer: 大厅和房间按版本与六位房号隔离，各节点收到有效 SUBACK 才就绪
  Peer->>CF: 大厅后台 POST /api/turn-credentials
  Peer->>Bus: lobby/query
  Bus-->>Host: query
  Host->>Bus: lobby/版本/房号
  Bus-->>Peer: 房名、赛制、密码标志、在线人数
  opt 凭证可用
    CF-->>Peer: 一小时临时凭证，仅内存缓存
  end
  Note over Host,Peer: 两端使用 STUN 和已有的 TURN，建连不等凭证
  Peer->>Bus: room/版本/房号 · who
  Bus-->>Host: who
  Host->>Bus: host
  Bus-->>Peer: host
  Peer->>Bus: offer
  Bus-->>Host: offer
  Host->>Bus: answer
  Bus-->>Peer: answer
  Note over Host,Peer: 双向 ice 按候选发送，收集完再补整批
  Peer->>Host: WebRTC 四通道全开，Ch3 JOIN
  Host-->>Peer: Ch3 WELCOME 或 REJECT
  Note over Host,Peer: Ch0 位姿、Ch1 比赛、Ch2 战斗、Ch3 控制<br/>仅房主与客机通信，本机降速只影响本车
```

---

## 3. 开发协作、路径过滤 CI 与预览/发布闭环

```mermaid
flowchart TD
  Local["本地验证后推送功能分支<br/>./SimMaster.sh ci web"] -->|"普通推送免 CI"| PR["面向 master 或 refactor/** 的 PR"]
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
  Release --> Verify["核对 Web 和各平台桌面、引擎<br/>跨平台源码归档至 qemu-sources<br/>分别生成 SHA256SUMS.txt"]
  Verify --> Publish["GitHub Release<br/>从 Web ZIP 部署 Pages"]
```
