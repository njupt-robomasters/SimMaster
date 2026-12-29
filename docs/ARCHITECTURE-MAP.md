---
title: SimMaster Architecture Map
markmap:
  colorFreezeLevel: 2
  initialExpandLevel: 2
---

# SimMaster 2027 全景架构图

> 本文件遵循 **Markmap** 纯 Markdown 语法（VS Code 安装 *Markmap* 插件或使用在线 Markmap 预览即可一键展开为交互式思维导图）。系统拓扑与数据流详见 [ARCHITECTURE-DIAGRAMS.md](./ARCHITECTURE-DIAGRAMS.md)，硬契约详见 [ARCHITECTURE-CONTRACT.md](./specs/ARCHITECTURE-CONTRACT.md)。

## 1. 网页前端 (`web/`)
- **技术栈**：Vite 6 · React 19 · TypeScript 5 · Zustand 5 · Tailwind v4
- **应用编排 (`src/app/`)**
  - `SimMasterRuntime`：主循环、模式切换（直控 / 本地引擎 HIL / 联机）
  - 资产冷启预加载（分阶段 Stage 0..3、首帧就绪门槛、零黑屏切换）
  - 三层浏览器持久化
    - 永久身份层（IndexedDB `simmaster-identity`，清缓存与升级豁免）
    - 同步偏好层（`localStorage`，音量/画质/键位/语言首帧同步）
    - 会话恢复层（`sessionStorage` + `localStorage`，刷新自动回房与恢复席位）
- **渲染抽象与双端引擎 (`src/render/`)**
  - 唯一渲染契约：`IRenderBackend` 接收纯数据 `RenderFrameState`（右手 Z-up → 边界转 Y-up）
  - `ViewportHandoff` 在同一个显示循环内预备候选画布。收到首帧确认后才替换原画布。输入宿主与模拟状态在切换期间保留。
  - `ThreeJsRenderBackend`：WebGPU 优先，自动回退 WebGL2；主视口 + 低曝光自瞄副相机（`SMIC`）
  - `RenderShmBackend`：`RenderProtocolClient` 通过 [Render Protocol v2](../proto/render-v2.md) 控制本机原生渲染。Electron 直读 `SMFB` 共享内存，标准浏览器使用 WebSocket 二进制帧流。两种传输共用首帧相机序号和切换代次
  - 预留槽位：`wgpu-native`
- **物理与 2027 裁判 (`src/sim/`)**
  - Web Worker `mujoco-js`（WASM 物理步进，按 `robot.json` + `mujoco.xml` 声明式驱动）
  - 2027 官方裁判内核（7V7 / 3V3 / 1V1 / 平地实验室、动态机关道具、热量/功率/增益/复活）
  - 虚拟传感器预览（工业相机成像预设、MID-360 点云预览）
- **跨网联机与身份 (`src/net/`, `src/identity/`)**
  - 无账号 Ed25519 PKCS#8 身份（`.pem` 头部校验 + 公钥派生 12 位 UID）
  - MQTT 大厅发现，房间逻辑话题经 `SignalingEnvelope` 加密后交给 MQTT / Nostr 适配器
  - 纯 WebRTC 4 通道 Proto3 `0.13.0`（`ch0-pose` / `ch1-state` / `ch2-combat` / `ch3-control`）
  - STUN 映射流式探测（锥形 / 对称）、CF Functions / 自建 TURN 逐客短效凭证、队友中继择路
  - 已验证名册与多数租约（`AuthorityLease`）、信令失联与双主证据（`RoomConnection`）、主动退票（`RoomDeparture`）、原房主验签及检查点和解
  - `MatchTick` 与检查点共用单调序号，客机平滑校正能量机关相位
- **HUD 与交互 (`src/ui/`, `src/input/`, `src/audio/`)**
  - 1:1 对齐 2027 官方选手端 HUD（小地图、准星、状态栏、极简 4 项 `F12` 帮助、设置面板）
  - 键鼠 / 手柄 / 移动触控输入 + 联机同步 BGM 与无损音效

## 2. 桌面壳 (`desktop/`)
- **架构**：Electron 35（Windows / Linux / macOS arm64），不承载物理/裁判/联机业务逻辑
- **核心模块**
  - `main.cjs`：单实例锁、禁 Windows EcoQoS、拉起嵌入式 `SimMaster.Engine`、`simmaster://` 深链
  - `preload.cjs`：经 `contextBridge` 暴露 `window.simmasterDesktop`（GPU 选择、SHM 帧、缓存清理）
  - `shm-bridge.cjs` 只读映射 v2 `SMFB` 双槽，在 64 字节头两次验序后由预加载脚本直接上传已绑定的 WebGL2 纹理。Canvas2D 路径使用像素副本
  - `updater.cjs` & `logger.cjs`：GitHub Releases 校验更新与滚动日志

## 3. 无头本地引擎 (`backend/`)
- **宿主 (`SimMaster.Engine`)**：.NET 8 Kestrel 独立版默认回环 `127.0.0.1:18740`，仅显式 LAN 模式允许配对调试。桌面内置版用随机回环端口与 IPC 密钥。
  - 单一控制权租约（`ActiveControllerClientId` + 原子接管 `control.takeover`）
  - `EngineCapabilities` 声明 `availableMcuBackends`、`canUseOpenOcd`、`canUseNativeRender` 与 `canBridgeWslSensors`。macOS 支持 MCU 与 OpenOCD，在 Apple Silicon 上检测到 `render` 时开放 Metal
  - `availableMcuBackends` 按 QEMU、Renode 顺序列出已就绪的运行时。新会话优先使用可用的本地偏好，未设置或不可用时选首项
  - `EngineAssetBinding` 选择当前地图、环境、车包和固件。独立引擎经已认证的 HTTP 从浏览器接收缺失 Blob。计算、传感器和原生渲染读取同一份已校验视图。
  - 本机 HIL 可协商 SMP1。1 kHz 硬件步末发布双槽位姿，preload 同步只读，前端同一拍更新车体和相机。WS 继续传送遥测、事件、示波器和无映射时的位姿。
  - 单车 HIL 切换后端时重启会话，串行释放旧板卡与调试端点。控制端与同席位跟随端通过 `mcu.scopeSubscribe` 分别订阅。任一连接订阅时，100 Hz 样本按仿真时钟随 `mcu.hilPose` 分批下发。跟随及接管复用当前后端，保留本地偏好
- **核心与物理 (`SimMaster.Core`, `SimMaster.Physics`)**
  - 2027 赛规模型、声明式机器人/板卡包校验
  - 进程内原生 MuJoCo 3.17.0 单车 1 kHz 锁步物理
  - 位姿与示波器使用各自所需的快照。HIL 本车由宿主推进，Web 端按射线查询更新已编译机关的碰撞几何
  - `RenderProcessManager` 按显式资产目录启动独立进程。主控凭一次性票据连接 `/render`，`RenderTunnel` 双向转发控制消息和二进制数据。主控连接或租约失效时同时撤销票据与隧道
- **单片机仿真 (`SimMaster.Mcu`, `SimMaster.RenodePlugins`, `SimMaster.OpenOcd`)**
  - `SimMaster.Core/Boards/*.board.json` 是存储、总线、IRQ 和芯片标识的公用声明，`ecu.json` 连接板卡、执行器与裁判
  - `IMcuEmulatorSession` 统一 Wire v7 与虚拟 SWD。每车一个完整便携 Renode 1.17.1 进程，或每板一个 [QEMU](../backend/qemu-mcu/MODULE.md) ARM TCG 进程
  - 双板并行派发 1 ms 时间片，共享 CAN 仲裁，宿主同时推进物理。定时器与外设开关在装载时解析
  - 外设插件：bxCAN / FDCAN(MCAN) / SPI / UART / DWC2 USB OTG / Flash / W25Q64 / 虚拟 VT13 & 裁判链路
  - 虚拟 OpenOCD（`openocd_proxy`）：SWD / GDB `:3333` + FastTcl `:6666` 断点调试与 100 Hz 示波器
- **算法外设桥 (`SimMaster.Sensors` + `SimSensors.py`)**
  - USB/IP 1.1.1（严格回环 `127.0.0.1:3241` + `usbip_attach.py`）：虚拟海康 U3V（`2bdf:0001`）、UVC（`/dev/video*`）、USB CDC（`/dev/ttyACM*`）
  - 工业相机二进制摄入协议 `SMIC`（32 字节小端头，支持 MJPEG / H264 / RGBA / BayerRG8）
  - Livox MID-360 标准 UDP 协议（点云 `:56300` / IMU `:56400`，`SMLD` 内部帧）

## 4. 原生光追渲染器 (`backend/render/`)
- **技术栈**：Windows D3D12 与 Linux Vulkan 使用 C++17 / HLSL + Diligent Engine。macOS 14+ Apple Silicon 使用 Objective-C++ / Metal / MSL，无需窗口或额外运行库
- **产物命名**：全小写 `render` / `render.exe`（产物 `build/render/<rid>/`）
- **数据流**：共用 `assets/`（Meshopt + WebP），`SRF2` 传输相机、机器人、动态赛场和增量弹丸状态。渲染边界统一从 Z-up 转 Y-up，按设备能力启用光追。主相机双槽异步回读，副相机独立曝光并输出 `SMIC`。比赛 HUD 归前端管理

## 5. 唯一协议与共享资产 (`proto/`, `assets/`, `cad/`)
- **Proto3 单源 (`proto/`)**：`common` / `room` / `match` / `combat` / `envelope`，握手强校验 `0.13.0`；`scripts/gen-proto.mjs` 同步生成 TS 描述符，C# 共用同源 `.proto`
- **共享压缩资产 (`assets/`)**：`scripts/assets/build-assets.mjs` 压制（Meshopt 14-bit + WebP，无损 `floor-print.png`，`audio/` 禁压缩，单文件 `≤ 25 MiB`，SHA-256 `manifest.json`）
- **离线 CAD 管线 (`cad/`)**：Python + OCCT 从官方 2027 STEP 生成 GLB / 小地图 / MJCF 碰撞体（`cad/raw/` 不入库）

## 6. 工具链、CI 与开源协作 (`scripts/`, `.github/`)
- **双端统一 CLI**：`SimMaster.ps1` / `SimMaster.sh`
  - `setup <web|desktop|engine|all>`（纯 CLI 按需装工具链，无参打印引导）
  - `doctor`（工具链体检）、`build` / `test` / `ci`（按模块细分）、`web` / `desktop` / `package` / `clean`
  - [`package engine`](./specs/MCU-DESKTOP.md#浏览器配合独立引擎) 复用原生构建，组装 `SimMaster-Engine-<ver>-<rid>.zip`，从中文空格目录冷启。包根放置 Engine、`render` 和 `openocd_proxy`，依赖位于 `runtime/`，运行数据默认写在包内 `user_data/`
- `build qemu` 只编译 `arm-softmmu`。上游缓存在 `tools/cache/qemu/`，输出到 `build/qemu/<rid>/`，配套源码归档按成品指纹校验
- [ci.yml](../.github/workflows/ci.yml) 接收面向 `master` 的 PR、`master` 推送和手动验证。普通分支推送不自动构建。`scripts/ci-path-filter.mjs` 先按路径划分 Web、Engine、render 和 MCU，再计算打包依赖。`CI Gate` 汇总所选任务。
- [_build-web.yml](../.github/workflows/_build-web.yml) 运行本地同源的 `node scripts/ci-check.mjs --profile web`，将已测 Web 产物与版本戳共享给预览和打包。[_preview-web.yml](../.github/workflows/_preview-web.yml) 在 Web 变更时部署 Cloudflare Pages，同仓 PR 原地更新短哈希链接，合入后刷新 `master` 预览。
- [_build-native.yml](../.github/workflows/_build-native.yml) 按 `win-x64`、`linux-x64`、`osx-arm64` 分别在同一运行器构建、测试并按需打包。PR 预览包按路径或本次修订已有的 `package-preview` 标签生成。合入的 Git 树与已验收的同仓 PR 一致且验收记录有效时，跳过重复打包。
- [release.yml](../.github/workflows/release.yml) 仅由 `v*` 标签触发独立洁净全量构建。发版核对 10 份 ZIP 和 `SHA256SUMS.txt`，发布 GitHub Release 后从该版 Web ZIP 部署 Pages。
  - Web 一份 `SimMaster-<ver>-web.zip`。
  - 每个 RID 各三份 `SimMaster-<ver>-<rid>.zip`、`SimMaster-Engine-<ver>-<rid>.zip`、`SimMaster-<ver>-<rid>-qemu-source.zip`。两种应用的 QEMU 声明与配套源码指纹必须一致。
  - 归档使用 `ZIP_DEFLATED` 级别 6，音频原样存储。应用完整保留便携 Renode，独立引擎在含中文与空格的解压路径冷启动验收。

## 7. 架构规范与远期 RFC (`docs/`)
- **工程规格与领域约定 (`docs/specs/`)**
  - [固件构建](./specs/MCU-FIRMWARE.md) · [双后端打包](./specs/MCU-DESKTOP.md) · [A/B 与调试](./specs/MCU-BENCHMARK.md)
  - [跨模块硬契约](./specs/ARCHITECTURE-CONTRACT.md)
  - [官方客户端 REA 规格](./specs/OFFICIAL-CLIENT-REA-SPEC.md)
  - [渲染光照与材质规范](./specs/RENDER-LIGHTING-MATERIAL-SPEC.md)
  - [端到端验收矩阵](./specs/E2E-VERIFICATION-MATRIX.md)
  - [高频排坑手册](./specs/LIVE-BUG-DOSSIER.md) · [1 kHz WS 基准](./specs/BENCHMARK-WS-1KHZ.md)
  - **六大领域硬约定与防再犯清单 (`docs/specs/conventions/`)**：[desktop](./specs/conventions/desktop.md) · [engine](./specs/conventions/engine.md) · [hud](./specs/conventions/hud.md) · [net](./specs/conventions/net.md) · [physics](./specs/conventions/physics.md) · [render](./specs/conventions/render.md)
- **远期蓝图与预研 (`docs/rfcs/`)**
  - **独立无头引擎 (`v0.2`)**：[standalone-headless-engine-rfc.md](./rfcs/standalone-headless-engine-rfc.md)（单可执行文件唤起、浏览器直连本地计算/渲染引擎）
  - **网络与弹丸物理**：[overlay-mesh-routing-rfc.md](./rfcs/overlay-mesh-routing-rfc.md) · [projectile-sync-and-tire-slip-rfc.md](./rfcs/projectile-sync-and-tire-slip-rfc.md)
  - **Sim2Real 视觉与雷达**：[mid360-905nm-calibration.md](./rfcs/mid360-905nm-calibration.md) · [mid360-reflectivity-calibration.md](./rfcs/mid360-reflectivity-calibration.md) · [photoreal-ruler-and-isp-pipeline.md](./rfcs/photoreal-ruler-and-isp-pipeline.md) · [synthetic-cv-dataset-pipeline.md](./rfcs/synthetic-cv-dataset-pipeline.md)
  - **赛事转播与多端生态**：[broadcast-ceremony.md](./rfcs/broadcast-ceremony.md)（自动导播/高光/颁奖） · [mobile-pwa-and-app-packaging.md](./rfcs/mobile-pwa-and-app-packaging.md) · [rmpp-wfi-speedup.md](./rfcs/rmpp-wfi-speedup.md)
