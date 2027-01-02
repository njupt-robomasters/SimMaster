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
  - [前端契约](../web/src/contracts/MODULE.md) 将引擎信封和 MCU 载荷分开定义。[国际化](../web/src/i18n/MODULE.md) 统一词典和比赛、战车通知。
  - [应用运行时](../web/src/app/MODULE.md) 由 `SimMasterRuntime` 组织启动、切图、音频和领域命令。`ArenaViewportController` 持有唯一帧循环，[运行时子域](../web/src/app/runtime/MODULE.md) 协调启动、视口、命令、引擎资产绑定、原生渲染与 HIL 桥。
  - [状态与动作](../web/src/store/MODULE.md)：`initialState` 负责冷启与重置，`useAppStore` 组合各领域动作。席位、车型与控制源一次提交，供 HIL 同步订阅
  - [资产管理](../web/src/assets/MODULE.md) 按清单分四阶段加载，分开管理目录、分包、单文件和持久缓存。`sim/robotZip/` 校验[车体和本机扩展](robot-package-guide.md)，为直控、观战与远端车辆提供纯车体。
  - [离线日志](../web/src/logging/MODULE.md) 分开管理写入策略、浏览器钩子和批量落盘。诊断包合并引擎记录，先脱敏再建立 `SUMMARY.md` 的首错、聚合和时间线索引。
  - 三层浏览器持久化（全线零向后兼容，版本更新清空除当前唯一 `simmaster-identity` 外的一切本地数据）
    - 永久身份层（IndexedDB `simmaster-identity`，清缓存与升级硬豁免，保护同版多标签 `onblocked`）
    - `UserPreferencesStore` 合并本地偏好，`UserPreferencesValidation` 校验字段，同版 F5 首帧同步音量、画质、键位和语言
    - `SessionPersistence` 仅保存本页会话和密码摘要，`SessionRestorePolicy` 核对版本、缓存与有效期，刷新后房主按 UID 恢复席位
- **渲染抽象与双端引擎 (`src/render/`)**
  - 唯一渲染契约：`IRenderBackend` 接收纯数据 `RenderFrameState`（右手 Z-up → 边界转 Y-up）
  - `ViewportHandoff` 在同一个显示循环内预备候选画布。预热必须在异步等待前还原渲染目标。只有当前场地、尺寸与画布的首帧确认才能解除冻结。输入宿主与模拟状态在切换期间保留。
  - [Three.js 后端](../web/src/render/MODULE.md) 的 `three/` 管理设备、预热和后处理（`bloom: false` 且无后处理特效时旁路后处理直出主渲染，竖屏强制横屏 `data-landscape-fallback` 下按未旋转 CSS 尺寸量测画布），`industrial/` 管理低曝光自瞄相机与 `SMIC` 推流。WebGPU 优先，失败后回退 WebGL2。
  - `model/` 负责文件与贴图解码，`scene/` 组装场地、场馆和道具，`rig/` 按挂点组装共享装甲、后灯与测速热量条。碰撞体透视从物理快照和装甲命中面生成。
  - `RenderShmBackend`：`RenderProtocolClient` 通过 [Render Protocol v2](../proto/render-v2.md) 控制本机原生渲染。Electron 直读 `SMFB` 共享内存，浏览器优先用 WebCodecs 解码 WS 上传来的 H.264/HEVC，无硬件支持时接收 BGRA8。两种传输共用首帧相机序号和切换代次
  - 预留槽位：`wgpu-native`
- **物理与 2027 裁判 (`src/sim/`)**
  - [本机会话](../web/src/sim/MODULE.md) 由 `WebLocalSession` 编排。`session/` 维护机器人与弹道生命周期、比赛投影和物理步进，`camera/` 负责视角切换与镜头采样。
  - [物理桥](../web/src/sim/physics/MODULE.md) 管理 Worker 和场景代次，分开处理资产收集、输入积压和回包。Worker 依据 `robot.json` 与 `mujoco.xml` 驱动 `mujoco-js`，`tunnel_sentry` 完整保留 64 颗独立全向轮滚子。
  - 直控在物理 Worker 内以原生 V8 受限沙箱（方案 C）运行 `local/controller.js` 与 `assets/robots/shared/controllers/`，主线程配超时看门狗；核心物理仅保留通用受控原语与不可绕过的 `ChassisEnergy2027`。
  - [裁判内核](../web/src/sim/referee/MODULE.md) 拆分赛制参数、伤害与补给、占领、复活和结算。[场地道具](../web/src/sim/props/MODULE.md) 按设备接收操作，向裁判与渲染提供同步快照。
  - `frame/` 组装弹道碰撞与瞄准目标，`coreArm/` 提供机械臂几何与间隙检测（未并入主链的 905 nm 雷达反射率原型已独立迁出至 `experiments/calibration/mid360-905nm/`）。
  - [2027 正赛核查](./specs/2027-RULES-AUDIT.md) 列出各赛制依据、真实输入和模拟边界。`RefereeSnapshotForSync` 将同一裁判结果投影到 HIL 与示波器。
  - 虚拟传感器预览（工业相机成像预设）
- **跨网联机与身份 (`src/net/`, `src/identity/`)**
  - 无账号 Ed25519 PKCS#8 身份（`.pem` 头部校验 + 公钥派生 12 位 UID）
  - `UnifiedMultiplayerManager` 仅依赖 [ILobbyDirectory](../web/src/net/ILobbyDirectory.ts) 和 [IRoomTransport](../web/src/net/IRoomTransport.ts)，预留 Steam 大厅和 SDR 实现
  - `DumbMqttBus` 并行发布，逐节点验 SUBACK、独立退避重连。目录 `MqttLobbyDirectory` 与房内信令共三条话题，按版本路径隔离
  - `NatTypeDetector` 复用大厅、入房与切网检测，在同一出口比对 STUN 映射，通过 Ch3 同步 NAT 类型。
  - `StarRtcTransport.ts` 实现星型连接，客机只连房主。`TurnCredentialResolver` 与大厅共享官方 TURN 预取，冷启动建连最多等 2 秒。原生 ICE 优先直连
  - `SimpleRoomCore` 按代次和已验顺位交接。管理器排除本机卡顿与入场加载，原房主恢复同步并进场后自动收回。断流、全信令丢失、建连三个超时统一在 [netConstants.ts](../web/src/net/netConstants.ts)
  - [网络层](../web/src/net/MODULE.md) 用 `wire/` 编解码协议，`engine/` 维护本机 WS 请求与流，`sync/` 处理比赛、战斗和运动快照。
  - `MultiplayerSessionBridge` 同步四通道。Ch0 位姿与 `int16` 量化关节每帧 30 Hz 同步（支持 `worldStabilizedJoints[]` 多级世界稳定解算与 ≤150 ms 全关节连续外推），Ch1 裁判 2/10 Hz，Ch2 开火命中去重，Ch3 单往返入房、房管与电控自绘
  - 房主负责比赛和 BGM 时钟，客机平滑校正能量机关相位。本机慢只影响本车。本地战车调参留在本机，房主只广播共同规则。
  - `ownerUid` 标识永久房主，`hostUid` 标识当前执权者。代理只可移交执权，房主身份随已核验的永久移交更新。
- **HUD 与交互 (`src/ui/`, `src/input/`, `src/audio/`)**
  - [前端界面](../web/src/ui/MODULE.md) 的 `ArenaViewport` 组合视口、操作和裁判 HUD，按三大子域拆分：[官方 HUD 与标记/结算](../web/src/ui/hud/MODULE.md)、[赛场顶栏/房间/操控/外设面板](../web/src/ui/arena/MODULE.md)、[菜单/大厅/示波器/VT13/缓存浮窗](../web/src/ui/panels/MODULE.md)。键鼠、触控和 VT13 各有独立适配层。
    - 手机由 [PhoneViewport](../web/src/app/PhoneViewport.ts) 订阅视口和指针能力，[mobileArena](../web/src/mobileArena.ts) 管理转屏与全屏。`ui/handheld/` 承载左上返回主菜单、右上静音、红蓝阵营血条/超电条/增益条、直出 `P/O(I)/H/F` 裁判入口、战车面板与地图；`ui/mobile/` 提供右手自瞄+开火一体化键、动态脚本导出 `actions` 触控键与自定义布局。
  - [输入适配](../web/src/input/MODULE.md) 将浏览器事件、按键绑定与逐帧采样分离，键鼠、手柄与触控共用输入契约。[音频管理](../web/src/audio/MODULE.md) 分开调度联机背景音乐、阶段提示与并发音效，共享解码缓存。

## 2. 桌面壳 (`desktop/`)
- **架构**：Electron 35（Windows / Linux / macOS arm64），不承载物理/裁判/联机业务逻辑
- **核心模块**
  - [桌面入口](../desktop/MODULE.md) `main.cjs` 管理单实例锁、退出和 Windows EcoQoS。窗口、深链及内置引擎分别由 `desktop-window`、`desktop-protocol` 与 `embedded-engine` 管理
  - `preload.cjs`：经 `contextBridge` 暴露 `window.simmasterDesktop`（GPU 选择、SHM 帧、缓存清理）
  - `shm-bridge.cjs` 只读映射 v2 `SMFB` 双槽，在 64 字节头两次验序后由预加载脚本直接上传已绑定的 WebGL2 纹理。Canvas2D 路径使用像素副本
  - `updater.cjs` 按版本选择、下载校验、解压和替换回滚四步更新。退房与重启由 `desktop-updates` 协调，`logger.cjs` 写滚动日志

## 3. 无头本地引擎 (`backend/engine/`)

- [C++20 Engine](../backend/engine/MODULE.md) 由 CMake 与 Ninja 构建。`common/` 提供进程间映射、单调计时和版本生成。
- [独立引擎](engine-cli.md) 的 `cli/` 处理启动、用户级协议注册、配置、外设自检与挂载命令。双击登记当前路径并打开网页，网页只在用户请求时通过 `simmaster-engine://launch` 唤起。
- `server/` 的 CivetWeb 宿主默认监听 `127.0.0.1:18740..18744`，支持自定义端口和范围。桌面使用随机回环端口与私有凭据。显式开启局域网调试时，按本机网卡或网段筛选地址并独立配对。
  - [无界面示例](../scripts/engine-examples/) 通过 `/v1/session`、`/ws`、`/render` 演示外部裁判快照、QEMU HIL 和原生图像回读。
  - 仅主控可修改状态。`control.takeover` 交接时撤销旧资产凭据和渲染票据，返回新快照。各连接独立订阅 100 Hz 示波器。
  - `core/` 校验板卡与战车包。主控按 SHA-256 上传缺失文件，物理与渲染共用已提交的资产视图。`localRobotIds` 限定本机单片机仿真需要的车型，房间不传送扩展。
- `mcu/` 和 `physics/` 每 1 ms 并行派发 Wire v7 时间片，仲裁 CAN，调用 MuJoCo 3.17.0 C API，推进 UART、VT13、裁判串口和电源。WS 同步遥测，Electron 可读 SMP1 双槽位姿。
  - `manifests/board-*.json` 描述芯片、存储、总线和 IRQ，`manifests/camera-hikvision-u3v.xml` 描述海康相机 GenICam。`local/ecu.json` 指定主频、接线与驱动，固件在 `local/firmware/`。QuickJS-NG 执行本机与共享设备脚本，C++ 求解供电、能量与动力学。每板一个 [QEMU 9.2.4 ARM TCG](../backend/qemu/MODULE.md) 进程。
  - `openocd/` 独立构建至 `build/<rid>/openocd_proxy/`，由外部 IDE / EmberProbe 拉起并通过 QEMU SWD `opcode 14` 读取板卡元信息；Engine 仅维护 QEMU SWD 端口与 `user_data/swd`，不拉起代理也不占听 `3333`/`6666`。`EngineCapabilities` 按实际可用文件报告能力。
- [外设与传感器桥 (`sensors/`)](../backend/engine/sensors/MODULE.md) 以 USB/IP 1.1.1 接入海康 U3V、UVC 1.1 和 CDC。引擎内置挂载管理。Windows 自动反连 WSL2，Linux 直接挂本机内核。
  - 设备开流才采集。原生副相机经共享内存交给引擎，Three.js 通过 `SMIC` 输入。图像和串口以采样到发完的时间计延迟。
  - MID-360 独立线程按物理位姿对场地几何批量发射射线，通过 Livox UDP 发送点云与 IMU。

## 4. 原生光追渲染器 (`backend/render/`)
- [原生模块](../backend/render/MODULE.md) 的 `platform/` 分离系统监测、窗口输入和设备初始化，`assets/` 管理场景导入与驻留，`pipeline/` 管理绘制和后处理，`ipc/` 处理宿主会话。
- **技术栈**：Windows D3D12 与 Linux Vulkan 使用 C++17 / HLSL + Diligent Engine。macOS 14+ Apple Silicon 使用 Objective-C++ / Metal / MSL，无需窗口或额外运行库
- **产物命名**：全小写 `render` / `render.exe`（产物 `build/<rid>/render/`）
- **数据流**：共用 `assets/`（Meshopt + WebP），`SRF2` 传输相机、机器人、动态赛场和增量弹丸状态。渲染边界统一从 Z-up 转 Y-up，按设备能力启用光追。主相机双槽异步回读，副相机以独立节拍读取物理位姿并通过共享内存交付。比赛 HUD 归前端管理

## 5. 唯一协议与共享资产 (`proto/`, `assets/`, `cad/`)
- [战车分层](../scripts/assets/robot-layers.mjs)按实际目录生成车体 `robot_<profileId>` 和可选本机扩展 `robot-local:<profileId>`。车体保留真实关节、发射机构几何与传感器挂点。独立 CAD 导出默认仅车体，`--include-local` 附带本机扩展。
- **Proto3 单源 (`proto/`)**：`common` / `room` / `match` / `combat` / `envelope`，握手强校验构建版本；`scripts/gen-proto.mjs` 同步生成 TS 描述符，本地引擎的 WS 契约见 `scripts/engine-contract.mjs`
- **共享压缩资产 (`assets/`)**：`scripts/assets/build-assets.mjs` 压制（Meshopt 14-bit + WebP，无损 `floor-print.png`，`audio/` 禁压缩，单文件 `≤ 25 MiB`，SHA-256 `manifest.json`）
- **离线 CAD 管线 (`cad/`)**：Python + OCCT 从官方 2027 STEP（7V7 V1.1.0）生成 GLB / 小地图 / MJCF 碰撞体（`cad/raw/` 不入库），脚本索引见 [cad/scripts/MODULE.md](../cad/scripts/MODULE.md)
- [场馆目录](../scripts/assets/asset-pipeline.config.json) 独立于赛场。`shenzhen_bay_sports_center_gymnasium` 为春茧，`venue_none` 仅提供默认环境探针。Web 与原生端按当前视角独立选层。自由飞行主相机（SRF2 模式 5）保留全馆遮挡，环绕、导播和俯视裁去遮挡赛场的吊具、近侧看台和场边设施，工业预览与副摄各用自己的机位。
- [春茧屏幕](../cad/venue/screens.json) 用 glTF 材质的 `extras.screen` 定位九处显示面，`extras.source` 标识共用图源。换图和接线由 [CAD 管线](../cad/README.md) 更新外部 WebP 和材质表，主副摄与反射读取同一模型。旗面、看台与静态受光按图集发布。
- 基地、前哨和装甲从道具状态和点阵纹理取色。Web `props/towerOptics.ts` 与原生 `shaders/appearance.hlsli` 依据灯罩位置和视角计算灯芯，工业相机独立控制场馆背景增益，展示泛光仅用于普通主画面。
- **2027 装甲**：`cad/scripts/lib/armor.py` 从基地实体提取 `robots/shared/armor-module.glb`，按 `scripts/assets/armor-2027.json` 生成 `robots/shared/armor-matrix.png`。渲染端依 `mounts.armor` 与 `mounts.rearLed` 挂载装甲和 `rear-led.glb`。场地 PBR 收在 `arenas/shared/`，场馆自带贴图，界面图标由 Vite 打包。场地屏面与命中判定共用 `web/src/sim/combat/armorMounts.json`。

## 6. 工具链、CI 与开源协作 (`scripts/`, `.github/`)
- **双端统一 CLI**：`SimMaster.ps1` / `SimMaster.sh`
  - `setup <web|desktop|engine|all>`（纯 CLI 按需装工具链，无参打印引导）
  - `doctor`（工具链体检）、`build` / `test` / `ci`（按模块细分）、`web` / `desktop` / `package` / `clean`
  - [`package engine`](./specs/MCU-DESKTOP.md#浏览器配合独立引擎) 复用原生构建，组装 `SimMaster-Engine-<ver>-<rid>.zip`，从中文空格目录冷启。包根放置 Engine 和 `openocd_proxy/`，展平后的 `runtime/` 含 `render`、`qemu`、MuJoCo 与 `manifests/`，`licenses/` 含 `engine.txt`/`qemu.txt`/`render.txt`。macOS 另带 `SimMaster Engine.app`，运行数据默认写在包内 `user_data/`
- `build qemu` 只编译 `arm-softmmu`。上游缓存在 `tools/cache/qemu/`，输出 `qemu(.exe)` 到 `build/<rid>/qemu/`，配套源码归档按成品指纹校验
- [工具脚本](../scripts/MODULE.md) 通过 `native-toolchain.mjs` 统一发现编译器、生成器与编译缓存，`render-staging.mjs` 校验平台二进制与可执行权限。
- [ci.yml](../.github/workflows/ci.yml) 接收面向 `master` 或 `refactor/**` 基线的 PR、`master` 推送和手动验证。普通分支推送不自动构建。`scripts/ci-path-filter.mjs` 先按路径划分 Web、Engine、render 和 MCU，再计算打包依赖。`CI Gate` 汇总所选任务。
- [站点统计](../functions/MODULE.md) 由 Pages 转发设备心跳。Durable Object 内存统计在线人数，SQLite 保存盐与每日访客哈希。正式版标签先更新统计 Worker 再部署 Pages。
- [_build-web.yml](../.github/workflows/_build-web.yml) 从 `scripts/ci-check.mjs` 选择类型、构建与核心单测，将已测 Web 产物与版本戳共享给预览和打包。[_preview-web.yml](../.github/workflows/_preview-web.yml) 在 Web 变更时部署 Cloudflare Pages，同仓 PR 原地更新短哈希链接，合入后部署 Pages `canary` 分支并刷新 `canary.simmaster.app`。
- [_build-native.yml](../.github/workflows/_build-native.yml) 默认按 `windows-x64`、`linux-x64` 构建、测试并按需打包，`macos-arm64` 仅在显式指定时启用（仓库变量 `INCLUDE_MACOS=true`、PR 标签 `include-macos` 或手动 `workflow_dispatch`）。PR 预览包按路径或本次修订已有的 `package-preview` 标签生成。合入的 Git 树与已验收的同仓 PR 一致且验收记录有效时，跳过重复打包。
- [release.yml](../.github/workflows/release.yml) 仅由 `v*` 标签触发独立洁净全量构建。主版本默认发布 Web 与 Windows/Linux 共 5 份 ZIP（设 `INCLUDE_MACOS=true` 时含 macOS 共 7 份）及 `SHA256SUMS.txt`，随后从该版 Web ZIP 部署 Pages。
  - Web 一份 `SimMaster-Web-<ver>.zip`。
  - 每个 RID 各两份 `SimMaster-Desktop-<ver>-<rid>.zip`、`SimMaster-Engine-<ver>-<rid>.zip`。Linux 生成三平台共用的 `SimMaster-QEMU-Source-<sourceHash8>.zip`。发布前逐包比对 QEMU 声明与完整源码指纹，源码按指纹复用或上传到 `qemu-sources`，独立维护校验和。
  - 归档使用 `ZIP_DEFLATED` 级别 6，音频原样存储。桌面包的 `resources/engine/` 与独立包引擎主体（不含独立 `openocd_proxy/`）逐文件比对，桌面包根的 `openocd_proxy/` 与独立包逐文件比对，独立引擎在含中文与空格的解压路径冷启动验收。

## 7. 架构规范与三态 RFC 索引 (`docs/`)
- **工程规格与领域约定 (`docs/specs/`, `docs/conventions/`)**
  - [固件构建](./specs/MCU-FIRMWARE.md) · [引擎与桌面打包](./specs/MCU-DESKTOP.md) · [HIL 与调试](./specs/MCU-BENCHMARK.md)
  - [跨模块硬契约](./specs/ARCHITECTURE-CONTRACT.md)
  - [官方客户端 REA 规格](./specs/OFFICIAL-CLIENT-REA-SPEC.md)
  - [端到端验收矩阵](./specs/E2E-VERIFICATION-MATRIX.md)
  - [高频排坑手册](./specs/LIVE-BUG-DOSSIER.md)
  - **六大领域硬约定与防再犯清单 (`docs/conventions/`)**：[desktop](./conventions/desktop.md) · [engine](./conventions/engine.md) · [hud](./conventions/hud.md) · [net](./conventions/net.md) · [physics](./conventions/physics.md) · [render](./conventions/render.md)
- **活跃未进提案 (`docs/rfcs/` · 8 份)**
  - **Sim2Real 视觉与雷达**：[mid360-905nm-calibration.md](./rfcs/mid360-905nm-calibration.md)（原型目录 `experiments/calibration/mid360-905nm/`，`#132`） · [photoreal-ruler-and-isp-pipeline.md](./rfcs/photoreal-ruler-and-isp-pipeline.md) · [synthetic-cv-dataset-pipeline.md](./rfcs/synthetic-cv-dataset-pipeline.md)
  - **弹丸物理与打滑**：[projectile-sync-and-tire-slip-rfc.md](./rfcs/projectile-sync-and-tire-slip-rfc.md)
  - **自主决策与强化学习**：[rl-autonomous-decision-rfc.md](./rfcs/rl-autonomous-decision-rfc.md)
  - **赛事转播与多端生态**：[broadcast-ceremony.md](./rfcs/broadcast-ceremony.md) · [mobile-pwa-and-app-packaging.md](./rfcs/mobile-pwa-and-app-packaging.md) · [plugin-marketplace-rfc.md](./rfcs/plugin-marketplace-rfc.md)
- **已完成归档 (`docs/rfcs/archive/` · 1 份)**
  - [RENDER-LIGHTING-MATERIAL-SPEC.md](./rfcs/archive/RENDER-LIGHTING-MATERIAL-SPEC.md)（2026-12 渲染校色记录，活规则已并入 `docs/conventions/render.md`）
- **已废止提案 (`docs/rfcs/deprecated/` · 1 份)**
  - [overlay-mesh-routing-rfc.md](./rfcs/deprecated/overlay-mesh-routing-rfc.md)（已被纯星型 `StarRtcTransport` + `SimpleRoomCore` 替代）
