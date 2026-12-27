<div align="center">

<img src="desktop/resources/icon.png" alt="SimMaster" width="92" height="92" />

<h2><picture><source media="(prefers-color-scheme: dark)" srcset="assets/images/brand/wordmark-white.svg" /><img src="assets/images/brand/wordmark.svg" alt="SimMaster" width="206" align="top" /></picture>&nbsp;&nbsp;机甲大师模拟器 · 电控 &amp; 算法仿真</h2>

面向 **RoboMaster 2027** 的开源机甲大师模拟器与电控 & 算法仿真平台，覆盖 **游戏直控、单片机仿真、自瞄仿真与导航仿真** 四大场景。<br />
**网页端**支持 3D 赛场直控和跨网联机。**桌面端**可用 Renode 1.17.1 或 QEMU 运行 STM32F407 / STM32H723 电控固件，与原生 MuJoCo 以 1 kHz 锁步。Windows 与 Linux 还可通过 USB/IP、UDP 将相机、USB CDC 串口与 MID-360 接入战队的视觉和导航程序。

<p>
  <a href="https://preview.simmaster.pages.dev/"><img src="https://img.shields.io/badge/%E5%9C%A8%E7%BA%BF%E4%BD%93%E9%AA%8C-preview.simmaster.pages.dev-2ea44f?style=flat" alt="在线体验" /></a>
  <a href="https://github.com/njupt-robomasters/SimMaster/releases"><img src="https://img.shields.io/badge/%E6%A1%8C%E9%9D%A2%E7%AB%AF-Windows%20%7C%20Linux%20%7C%20macOS-0969da?style=flat" alt="下载桌面端" /></a>
  <a href="https://github.com/njupt-robomasters/SimMaster/releases"><img src="https://img.shields.io/badge/version-v0.1.0-blue?style=flat" alt="Version v0.1.0" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT%20%2F%20CC%20BY--NC--SA%204.0-brightgreen?style=flat" alt="License" /></a>
</p>

<p>
  <a href="https://preview.simmaster.pages.dev/"><strong>在线体验</strong></a> ·
  <a href="https://github.com/njupt-robomasters/SimMaster/releases"><strong>下载桌面端</strong></a> ·
  <a href="#赛场与双渲染引擎">赛场与画面</a> ·
  <a href="#内置开源战车">内置战车</a> ·
  <a href="#四大仿真流程">仿真流程</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#专题文档">专题文档</a> ·
  <a href="#开源致谢与许可协议">开源致谢</a> ·
  <a href="README.en.md"><strong>English</strong></a>
</p>

<br />

<img src="docs/media/showcase-web-gameplay.jpg" alt="SimMaster RMUC 2027 7V7 网页端实时光栅与官方选手端 HUD" width="100%" />

<sub><strong>网页端实时光栅 · 第三人称视角</strong> — Three.js WebGPU / WebGL2 与 MuJoCo WASM 实时驱动轮腿步兵、动态能量机关与 RMUC 2027 选手端 HUD</sub>

</div>

---

## 赛场与双渲染引擎

### 全赛制 3D 赛场（7V7 / 3V3 / 1V1）

内置 **RMUC 2027 7V7**、**RMUL 2027 3V3**、**RMUL 2027 1V1** 与 **平地实验室** 四套赛场，同步 2027 官方裁判规则以及能量机关、科技核心、基地、前哨站与飞镖站等动态机关道具。

<table>
  <tr>
    <td width="33.3%" align="center">
      <img src="docs/media/showcase-rt-arena.jpg" alt="RMUC 2027 7V7 超级对抗赛硬件光追全景" width="100%" />
      <br />
      <sub><strong>RMUC 2027 7V7 超级对抗赛</strong><br />导播全景 · 全套动态机关道具</sub>
    </td>
    <td width="33.3%" align="center">
      <img src="docs/media/showcase-arena-3v3.jpg" alt="RMUL 2027 3V3 高校联盟赛硬件光追全景" width="100%" />
      <br />
      <sub><strong>RMUL 2027 3V3 高校联盟赛</strong><br />中心增益区与高低台地形</sub>
    </td>
    <td width="33.3%" align="center">
      <img src="docs/media/showcase-arena-1v1.jpg" alt="RMUL 2027 1V1 步兵对抗赛硬件光追全景" width="100%" />
      <br />
      <sub><strong>RMUL 2027 1V1 步兵对抗赛</strong><br />单挑掩体与对称对抗围栏</sub>
    </td>
  </tr>
</table>

### 光栅与光追双引擎 · 多视角切换

支持第一人称、第三人称、导播、俯视与自由视角切换：网页端采用 **Three.js WebGPU / WebGL2 实时光栅** 打开即用；桌面端额外随附 **Diligent Engine C++17 硬件光线追踪（D3D12 / Vulkan）**，支持独显 / 核显选择、光追分档与共享内存零重启热切。

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/media/showcase-fpv-raster.jpg" alt="Three.js WebGPU / WebGL2 实时光栅第一人称图传视角与官方准星 HUD" width="100%" />
      <br />
      <sub><strong>实时光栅 · 第一人称图传视角</strong> · Three.js WebGPU / WebGL2 与官方准星 HUD</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/media/showcase-rt-power-rune.jpg" alt="Diligent Engine 硬件光线追踪动态能量机关、科技核心与基地近景" width="100%" />
      <br />
      <sub><strong>硬件光线追踪 · 动态机关道具与 PBR 光影</strong> · 能量机关、科技核心与基地</sub>
    </td>
  </tr>
</table>

---

## 内置开源战车

战车能力、关节、挂点、控制板与器件协议完全由清单（`robot.json`、`physics/mujoco.xml`、`model/robot.glb` 与可选 `ecu.json`）描述。出厂内置两款高完成度开源构型，并支持通过 `assets/robots/<profileId>/` 目录规范与 `cad/` STEP 离线管线接入战队自研车型。

<div align="center">
  <img src="docs/media/showcase-robots.jpg" alt="SimMaster 内置开源战车：左为串联轮腿步兵，右为过洞双云台哨兵" width="100%" />
  <sub><strong>左：串联轮腿步兵（<code>wheel_leg</code>）</strong> · <strong>右：过洞双云台哨兵（<code>tunnel_sentry</code>）</strong></sub>
</div>

<br />

| 车型 ID | 名称与构型 | 仿真控制板与固件链路 | 核心机构与传感器 |
| :--- | :--- | :--- | :--- |
| **`wheel_leg`** | **串联轮腿步兵** | 双 STM32F407 C 板（`up` / `down`）<br>`up.USART6` 遥控 · `down.USART1` 裁判 · `up.CDC1` 算法串口 | 对称五连杆串联腿、3 档腿长、跳跃与小陀螺、17mm 发射机构、云台工业相机、顶部雷达 |
| **`tunnel_sentry`** | **过洞双云台哨兵** | 单 STM32H723 MC02（`main`）<br>`main.USART1` 遥控 · `main.FDCAN1` 裁判中继 · `CDC1` + `CDC2` | 全向底盘、可折叠过洞双云台、4 路独立悬挂、云台工业相机、前倾 15° MID-360 雷达 |

> 制作战队专属战车、配置电机/超电参数或绑定自研固件，请参阅 **[机器人包制作与配置指南](docs/robot-package-guide.md)** 与 **[CAD 离线加工管线](cad/README.md)**。

---

## 四大仿真流程

一套共享 3D 赛场与 2027 官方裁判规则，贯通游戏直控、真单片机运行与视觉/导航算法联调：

| 仿真场景 | 运行形态 | 数据与外设链路 | 典型用途 |
| :--- | :--- | :--- | :--- |
| **游戏直控** | 网页端 / 桌面端 | 键鼠 · 手柄 · 触控 → MuJoCo 物理与 2027 裁判 → Direct-MQTT + WebRTC 跨网联机（4 通道 Proto3 `0.13.0`） | 7V7 / 3V3 / 1V1 战术对抗、操作手训练、跨网组队 |
| **单片机仿真** | 桌面端（Renode 1.17.1 / QEMU） | 真实 `.elf` 固件（STM32F407 / H723）↔ 1 kHz 原生 MuJoCo 锁步 · CAN / FDCAN / UART / IMU · 虚拟 VT13 & 裁判链路 · OpenOCD 虚拟 SWD/GDB & 100 Hz 示波器 | 不接实车跑通电控固件、IDE 断点调试与控制参数整定 |
| **自瞄仿真** | 桌面端 → WSL2 / Linux / Docker | 低曝光工业相机实时渲染 → USB/IP 虚拟海康 U3V（`2bdf:0001`，支持 GenICam 曝光/增益同步）与 UVC（`/dev/video*`）→ 视觉自瞄 → USB CDC 串口（`/dev/ttyACM*`）回传电控 | 装甲板识别、预测跟踪、曝光联动与弹道闭环联调 |
| **导航仿真** | 桌面端 → WSL2 / Linux / Docker | 3D 场景扫描点云与 IMU → 标准 Livox MID-360 UDP 协议（点云 `:56300` / IMU `:56400`）→ SLAM 定位与路径规划 → USB CDC 串口下发底盘指令 | 建图重定位、过洞/爬坡避障规划与自主哨兵联调 |

---

## 快速开始

### 方式 1：浏览器直接体验（无需安装）

直接打开在线网页版即可体验 3D 赛场、物理仿真与 WebRTC 跨网联机（支持键鼠、手柄、移动触控与全量离线资产缓存）：

> **[立即打开 SimMaster 在线版 → `https://preview.simmaster.pages.dev/`][web-demo]**

### 方式 2：下载便携桌面端（解压即用）

核对 `SHA256SUMS.txt` 后解压对应平台的便携包。已发布的版本见 **[GitHub Releases][releases]**，本机构建见 `release/dist/`。

- **Windows (`x64`)**：解压 `SimMaster-<version>-win-x64.zip`，运行 **`SimMaster.exe`**
- **Linux (`x64`)**：解压 `SimMaster-<version>-linux-x64.zip`，终端执行 **`./SimMaster`**
- **macOS（Apple Silicon）** 解压 `SimMaster-<version>-osx-arm64.zip`，打开 **`SimMaster.app`**。

双后端包在「战车与操控 → 单片机仿真 → 仿真后端」切换。macOS 使用 WebGPU / WebGL2，提供 OpenOCD 虚拟调试。原生光追与 USB/IP 外设挂载适用于 Windows 和 Linux。参见[固件](docs/specs/MCU-FIRMWARE.md)、[桌面组装](docs/specs/MCU-DESKTOP.md)与[同机 A/B 和调试](docs/specs/MCU-BENCHMARK.md)。

### 方式 3：从源码构建与外设联调

环境要求：**Node.js 22+**、**`pnpm` 9+**、**.NET 8 SDK**（Linux / WSL2 外设自检按需 **Python 3.10+**）。

```bash
git clone https://github.com/njupt-robomasters/SimMaster.git
cd SimMaster
```

Windows 使用 **`.\SimMaster.ps1`**，Linux / macOS 使用 **`./SimMaster.sh`**；**无参运行**即进入编号交互菜单，也可传入子命令：

| 命令 | 用途 |
| :--- | :--- |
| `.\SimMaster.ps1` / `./SimMaster.sh` | 打开编号交互菜单，快速启动、构建或测试 |
| `... setup <web\|desktop\|engine\|all>` | 按职责安装对应依赖与仓内工具链（如 `setup web` 免下 Electron） |
| `... doctor` | 体检本机已装/缺失工具链及当前可开发范围 |
| `... web` | 启动本地解包网页版预览服务并打开浏览器（加 `--dev` 进入 Vite 热重载） |
| `... desktop` | 启动本地便携桌面端（加 `--dev` 进入 Electron 开发模式） |
| `... build [web\|desktop\|engine\|qemu\|render\|all]` | 按目标构建（`web`/`desktop`/`all` 同步打包至 `release/`） |
| `... test [web\|desktop\|scripts\|engine\|all]` | 按模块运行单元测试 |
| `... ci [web\|engine\|render\|all] [--fast]` | 运行本地与云端同源 CI 校验 |
| `... clean [--all]` | 清理 `build/` 中间产物（加 `--all` 一并清理 `release/` 与 `tmp/`） |

桌面端开启算法外设桥接后，可在 WSL2 / Linux 侧使用根目录零依赖工具 **`SimSensors.py`**（无参进入交互菜单）完成自检与预览：

```bash
python3 SimSensors.py                  # 打开交互式外设自检菜单
python3 SimSensors.py install-deps     # 检查并安装 v4l-utils / ffmpeg / gstreamer / usbutils
python3 SimSensors.py hik check        # 检测海康 USB3 Vision 相机 (2bdf:0001)
python3 SimSensors.py uvc view         # 实时预览标准 UVC 工业相机 (/dev/video*)
python3 SimSensors.py serial check     # 检测 CDC 虚拟串口节点与权限 (/dev/ttyACM*)
python3 SimSensors.py lidar check      # 校验 MID-360 UDP 发现、点云与 IMU 速率
```

---

## 专题文档

| 文档 | 内容概览 |
| :--- | :--- |
| **[全景架构思维导图与数据流图](docs/ARCHITECTURE-MAP.md)** | Markmap 全仓模块导图、[Mermaid 拓扑与 CI/PR 闭环图](docs/ARCHITECTURE-DIAGRAMS.md)、[硬契约](docs/specs/ARCHITECTURE-CONTRACT.md)与远期 [RFC](docs/rfcs/) |
| **[机器人包制作与配置指南](docs/robot-package-guide.md)** | 右手 Z-up 坐标系规范、`robot.json` / `mujoco.xml` / `materials.json` / `ecu.json` 结构与资产压缩管线 |
| **[单片机仿真、SWD 调试与算法外设桥接指南](docs/mcu-and-sensors-guide.md)** | Renode / QEMU 1 kHz 仿真、虚拟 VT13、100 Hz 示波器、OpenOCD SWD/GDB、WSL2/Linux USB/IP 相机与串口、MID-360 雷达与 `SimSensors.py` |
| **[WebRTC 多人联机部署指南](docs/multiplayer-webrtc-guide.md)** | 4 通道 Proto3 契约、无账号 PKCS#8 身份、MQTT/Nostr 信令池配置、STUN 路径诊断与自建 `coturn` TURN 中继 |
| **[CAD 源图纸与离线加工管线](cad/README.md)** | 官方 2027 STEP 图纸校验、OCCT 网格剖分、MJCF 碰撞生成与 `pnpm run assets:build` 压制流程 |

---

## 开源致谢与许可协议

### 项目许可

- **SimMaster 源代码与原创文档**采用 **[MIT License](LICENSE)** 开源。
- 第三方组件清单、原始许可证全文与商标声明详见 **[THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md)**。

### 开源 3D 赛场与机器人资产致谢（CC BY-NC-SA 4.0）

本项目内置的 2027 赛场与标准战车 3D 衍生资产均基于以下开源结构进行**二次修改与仿真重建**，沿用 **[CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)**（署名-非商业性使用-相同方式共享）许可协议。其中两款内置战车已针对仿真与配套固件**调整了电机型号、减速比、局部机械结构及传感器/控制板配置**，并非原开源战队的 1:1 实车参数；请以各车型目录内的 `robot.json`、`ecu.json` 与 `physics/mujoco.xml` 为准（修改明细见 [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md)）：

| 序号 | 资产类别 | 原开源作品 | 原作者 / 开源战队 | 来源链接 |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **官方场地开源** | `RMU 2027 场地图纸 & 可移动道具开源` | DJI / RoboMaster 组委会 | [RoboMaster 论坛 #1970956](https://bbs.robomaster.com/article/1970956) |
| **2** | **轮腿步兵开源** | `【RM2026-串联腿步兵机械结构开源】` | 南京航空航天大学金城学院 · Born of Fire 战队 | [RoboMaster 论坛 #1938192](https://bbs.robomaster.com/article/1938192) |
| **3** | **过洞哨兵开源** | `【RM2026-元胤哨兵机器人机械结构开源】` | 华南理工大学 · 华南虎战队 | [RoboMaster 论坛 #1969791](https://bbs.robomaster.com/article/1969791) |

<sub>声明：RoboMaster / RMUC / RMUL 名称与官方标识归深圳市大疆创新科技有限公司 / RoboMaster 组委会所有；SimMaster 为社区非商业开源仿真项目。</sub>

---

<div align="center">

欢迎提交 Issue、Pull Request 或分享你的战队开源战车配置！<br />
如果 SimMaster 帮助了你的战队备赛，欢迎点一颗 **Star** 支持我们。

</div>

[web-demo]: https://preview.simmaster.pages.dev/
[releases]: https://github.com/njupt-robomasters/SimMaster/releases
