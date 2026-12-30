<div align="center">

<img src="desktop/resources/icon.png" alt="SimMaster" width="92" height="92" />

<h2><picture><source media="(prefers-color-scheme: dark)" srcset="assets/images/brand/wordmark-white.svg" /><img src="assets/images/brand/wordmark.svg" alt="SimMaster" width="206" align="top" /></picture>&nbsp;&nbsp;机甲大师模拟器 · 电控 &amp; 算法仿真</h2>

面向 **RoboMaster 2027** 的开源 3D 赛场仿真环境，覆盖 **游戏直控 · 单片机 · 自瞄 · 导航**。<br />
浏览器即开 3D 联机对战；桌面端运行真实 STM32 固件，虚拟相机、串口与雷达直连战队算法。

<p>
  <a href="https://preview.simmaster.pages.dev/"><img src="https://img.shields.io/badge/%E5%9C%A8%E7%BA%BF%E4%BD%93%E9%AA%8C-preview.simmaster.pages.dev-2ea44f?style=flat" alt="在线体验" /></a>
  <a href="https://github.com/njupt-robomasters/SimMaster/releases"><img src="https://img.shields.io/badge/%E6%A1%8C%E9%9D%A2%E7%AB%AF-Windows%20%7C%20Linux%20%7C%20macOS-0969da?style=flat" alt="下载桌面端" /></a>
  <a href="https://github.com/njupt-robomasters/SimMaster/releases"><img src="https://img.shields.io/github/v/release/njupt-robomasters/SimMaster?include_prereleases&label=version&color=blue&style=flat" alt="Latest Release" /></a>
  <a href="#开源许可与致谢"><img src="https://img.shields.io/badge/license-MIT%20%2F%20GPL--2.0%2B%20%2F%20CC%20BY--NC--SA%204.0-brightgreen?style=flat" alt="License" /></a>
</p>

<p>
  <a href="https://preview.simmaster.pages.dev/"><strong>在线体验</strong></a> ·
  <a href="https://github.com/njupt-robomasters/SimMaster/releases"><strong>下载桌面端</strong></a> ·
  <a href="#赛场与双渲染引擎">赛场与画面</a> ·
  <a href="#内置开源战车">内置战车</a> ·
  <a href="#四大仿真流程">仿真流程</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#专题文档">专题文档</a> ·
  <a href="#开源许可与致谢">开源许可</a> ·
  <a href="README.en.md"><strong>English</strong></a>
</p>

<br />

<img src="docs/assets/showcase-web-gameplay.jpg" alt="SimMaster RMUC 2027 7V7 网页端实时光栅与官方选手端 HUD" width="100%" />

<sub><strong>网页端实时光栅 · 第三人称视角</strong> — Three.js WebGPU / WebGL2 与 MuJoCo WASM 实时驱动轮腿步兵、动态能量机关与 RMUC 2027 选手端 HUD</sub>

</div>

---

## 赛场与双渲染引擎

### 全赛制 3D 赛场（7V7 / 3V3 / 1V1）

内置 **RMUC 2027 7V7**、**RMUL 2027 3V3**、**RMUL 2027 1V1** 与 **平地实验室** 四套赛场，同步 2027 官方裁判规则以及能量机关、科技核心、基地、前哨站与飞镖站等动态机关道具。

<table>
  <tr>
    <td width="33.3%" align="center">
      <img src="docs/assets/showcase-rt-arena.jpg" alt="RMUC 2027 7V7 超级对抗赛硬件光追全景" width="100%" />
      <br />
      <sub><strong>RMUC 2027 7V7 超级对抗赛</strong><br />导播全景 · 全套动态机关道具</sub>
    </td>
    <td width="33.3%" align="center">
      <img src="docs/assets/showcase-arena-3v3.jpg" alt="RMUL 2027 3V3 高校联盟赛硬件光追全景" width="100%" />
      <br />
      <sub><strong>RMUL 2027 3V3 高校联盟赛</strong><br />中心增益区与高低台地形</sub>
    </td>
    <td width="33.3%" align="center">
      <img src="docs/assets/showcase-arena-1v1.jpg" alt="RMUL 2027 1V1 步兵对抗赛硬件光追全景" width="100%" />
      <br />
      <sub><strong>RMUL 2027 1V1 步兵对抗赛</strong><br />单挑掩体与对称对抗围栏</sub>
    </td>
  </tr>
</table>

### 光栅与光追双引擎 · 多视角切换

支持第一人称、第三人称、导播、俯视与自由视角。网页端和桌面端均可使用 **Three.js WebGPU / WebGL2 实时光栅**。桌面端和连接独立引擎的浏览器还可热切至**光追渲染器**。Windows 使用 D3D12，Linux 使用 Vulkan，Apple Silicon 使用 Metal（macOS 14+）。硬件光追取决于显卡能力。

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/showcase-fpv-raster.jpg" alt="Three.js WebGPU / WebGL2 实时光栅第一人称图传视角与官方准星 HUD" width="100%" />
      <br />
      <sub><strong>实时光栅 · 第一人称图传视角</strong> · Three.js WebGPU / WebGL2 与官方准星 HUD</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/showcase-rt-power-rune.jpg" alt="Diligent Engine 硬件光线追踪动态能量机关、科技核心与基地近景" width="100%" />
      <br />
      <sub><strong>硬件光线追踪 · 动态机关道具与 PBR 光影</strong> · 能量机关、科技核心与基地</sub>
    </td>
  </tr>
</table>

---

## 内置开源战车

战车能力、关节、挂点、控制板与器件协议完全由清单（`robot.json`、`physics/mujoco.xml`、`model/robot.glb` 与可选 `ecu.json`）描述。出厂内置两款高完成度开源构型，并支持通过 `assets/robots/<profileId>/` 目录规范与 `cad/` STEP 离线管线接入战队自研车型。

<div align="center">
  <img src="docs/assets/showcase-robots.jpg" alt="SimMaster 内置开源战车：左为串联轮腿步兵，右为过洞双云台哨兵" width="100%" />
  <sub><strong>左：串联轮腿步兵（<code>wheel_leg</code>）</strong> · <strong>右：过洞双云台哨兵（<code>tunnel_sentry</code>）</strong></sub>
</div>

<br />

| 车型 ID | 名称与构型 | 仿真控制板与固件链路 | 核心机构与传感器 |
| :--- | :--- | :--- | :--- |
| **`wheel_leg`** | **串联轮腿步兵** | 双 STM32F407 C 板（`up` / `down`）<br>`up.USART6` 遥控 · `down.USART1` 裁判 · `up.CDC1` 算法串口 | 对称五连杆串联腿、3 档腿长、跳跃与小陀螺、17mm 发射机构、云台工业相机、顶部雷达 |
| **`tunnel_sentry`** | **过洞双云台哨兵** | 单 STM32H723 MC02（`main`）<br>`main.USART1` 遥控 · `main.FDCAN1` 裁判中继 · `CDC1` + `CDC2` | 全向底盘、可折叠过洞双云台、4 路独立悬挂、云台工业相机、前倾 15° MID-360 雷达 |

> 制作战队专属战车或接入自研固件，请参阅 **[机器人包制作与配置指南](docs/robot-package-guide.md)** 与 **[CAD 离线加工管线](cad/README.md)**。

---

## 四大仿真流程

一套共享 3D 赛场与 2027 官方裁判规则，贯通游戏直控、真单片机运行与视觉/导航算法联调：

| 仿真场景 | 运行形态 | 数据与外设链路 | 典型用途 |
| :--- | :--- | :--- | :--- |
| **游戏直控** | 网页端 / 桌面端 | 键鼠 · 手柄 · 触控 → MuJoCo 物理与 2027 裁判 → Direct-MQTT + WebRTC 跨网联机（4 通道 Proto3 `0.13.0`） | 7V7 / 3V3 / 1V1 战术对抗、操作手训练、跨网组队 |
| **单片机仿真** | 桌面端或浏览器配合独立引擎（QEMU 9.2.4） | 真实 `.elf` 固件（STM32F407 / H723）↔ 1 kHz 原生 MuJoCo 锁步 · CAN / FDCAN / UART / IMU · 虚拟 VT13 & 裁判链路 · OpenOCD 虚拟 SWD/GDB & 100 Hz 示波器 | 不接实车跑通电控固件、IDE 断点调试与控制参数整定 |
| **自瞄仿真** | 桌面端或独立引擎 → WSL2 / Linux / Docker | 低曝光工业相机实时渲染 → USB/IP 虚拟海康 U3V（`2bdf:0001`，支持 GenICam 曝光/增益同步）与 UVC（`/dev/video*`）→ 视觉自瞄 → USB CDC 串口（`/dev/ttyACM*`）回传电控 | 装甲板识别、预测跟踪、曝光联动与弹道闭环联调 |
| **导航仿真** | 桌面端或独立引擎 → WSL2 / Linux / Docker | 3D 场景扫描点云与 IMU → 标准 Livox MID-360 UDP 协议（点云 `:56300` / IMU `:56400`）→ SLAM 定位与路径规划 → USB CDC 串口下发底盘指令 | 建图重定位、过洞/爬坡避障规划与自主哨兵联调 |

---

## 快速开始

### 方式 1：浏览器直接体验（无需安装）

直接打开网页版即可体验 3D 赛场、物理仿真与 WebRTC 跨网联机（支持键鼠、手柄、触控与离线缓存）：

> **[打开 SimMaster 在线版 → `https://preview.simmaster.pages.dev/`][web-demo]**
> <sub>主分支实时构建：<a href="https://master.simmaster.pages.dev/"><code>master.simmaster.pages.dev</code></a>（正式版发布后启用 <code>simmaster.pages.dev</code>）</sub>

### 方式 2：下载便携桌面端（解压即用）

已发布的版本见 **[GitHub Releases][releases]**，本机构建见 `release/dist/`。核对 `SHA256SUMS.txt` 后解压对应平台的便携包。

- **Windows (`x64`)**：解压 `SimMaster-<version>-windows-x64.zip`，运行 **`SimMaster.exe`**
- **Linux (`x64`)**：解压 `SimMaster-<version>-linux-x64.zip`，终端执行 **`./SimMaster`**
- **macOS（Apple Silicon）** 解压 `SimMaster-<version>-macos-arm64.zip`，打开 **`SimMaster.app`**。

在「战车与操控 → 单片机仿真」中运行 QEMU 固件并连接 OpenOCD。USB/IP 外设挂载需要 Windows 或 Linux。桌面数据写入同级 `user_data/`。macOS 将数据放在应用包外，只读时改用 `~/Library/Application Support/SimMaster/<版本>/`。

### 方式 3：浏览器配合独立引擎

1. 从 [GitHub Releases][releases] 选择 `SimMaster-Engine-<版本>-<rid>.zip`（`windows-x64`、`linux-x64` 或 `macos-arm64`）。核对 `SHA256SUMS.txt` 后完整解压到可写目录。
2. 打开[网页版][web-demo]，在解压目录运行 `.\SimMaster.Engine.exe`（Windows）或 `./SimMaster.Engine`（Linux / macOS）。
3. 在网页主菜单点击「连接本地引擎」。看到「引擎已连接」后即可在当前页使用单片机、调试和光追功能。

独立包自带运行时，不含网页、赛场和战车资产。浏览器按需同步资源。离线使用前先[准备资源](docs/mcu-and-sensors-guide.md#离线使用与资产同步)。配套的 `*-qemu-source.zip` 仅供查阅和构建 QEMU，运行时无需解压。

### 方式 4：从源码运行与构建

环境要求：**Node.js 22+**、**`pnpm` 9+**（[原生构建](docs/specs/MCU-DESKTOP.md#开发机组装)需 **C++20、CMake、Ninja 和 Python 3**，Linux / WSL2 外设自检按需 **Python 3.10+**）。

```bash
git clone https://github.com/njupt-robomasters/SimMaster.git
cd SimMaster
./SimMaster.sh setup web       # Windows 用 .\SimMaster.ps1（支持 web | desktop | engine | all）
./SimMaster.sh web --dev       # 启动网页热重载；桌面端用 desktop --dev，体检用 doctor
./SimMaster.sh ci web          # 本地运行与云端同源的 CI 校验（打包用 build）
```

> 无参直接运行 `.\SimMaster.ps1` / `./SimMaster.sh` 即可进入交互式菜单；WSL2 / Linux 外设自检请在开启引擎外设桥接后运行 `python3 SimSensors.py`（详见 [单片机与外设指南](docs/mcu-and-sensors-guide.md)）。

---

## 专题文档

| 文档 | 内容概览 |
| :--- | :--- |
| **[架构导图与设计契约](docs/ARCHITECTURE-MAP.md)** | 全仓模块思维导图、[拓扑与 CI/PR 闭环图](docs/ARCHITECTURE-DIAGRAMS.md)、[架构硬契约](docs/specs/ARCHITECTURE-CONTRACT.md)与 [RFC](docs/rfcs/) |
| **[机器人包制作与配置指南](docs/robot-package-guide.md)** | 坐标系规范、自研战车清单结构、固件绑定与资产压制流程 |
| **[单片机仿真与外设桥接指南](docs/mcu-and-sensors-guide.md)** | 独立引擎连接、离线资源、局域网配对、QEMU、OpenOCD、虚拟相机/串口与 MID-360 |
| **[WebRTC 多人联机部署指南](docs/multiplayer-webrtc-guide.md)** | 无账号 PKCS#8 身份、MQTT/Nostr 信令池、STUN 诊断与自建 TURN 中继 |
| **[CAD 离线加工管线](cad/README.md)** | 官方 2027 STEP 图纸校验、网格剖分与碰撞生成管线 |

---

## 开源许可与致谢

- **代码与原创文档**除另有标注外采用 [MIT License](LICENSE)。QEMU 9.2.4 主程序和 [STM32 仿真模块](backend/qemu-mcu/)中标注 **GPL-2.0-or-later** 的源码采用该许可。源码包与组件许可见 [第三方许可清单](THIRD-PARTY-LICENSES.md)。
- **3D 赛场与内置战车衍生资产**：基于以下开源图纸二次修改与仿真重建，沿用 **[CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)**（署名-非商业-相同方式共享）。两款内置战车已针对仿真与配套固件**调整了电机型号、减速比、局部机械结构及传感器/控制板配置**，并非原开源战队 1:1 实车参数，具体参数以各车型目录内的 `robot.json`、`ecu.json` 与 `physics/mujoco.xml` 为准。

| 资产类别 | 原开源作品 | 原作者 / 开源战队 | 来源 |
| :--- | :--- | :--- | :--- |
| **官方场地** | `RMU 2027 场地图纸 & 可移动道具开源` | DJI / RoboMaster 组委会 | [论坛 #1970956](https://bbs.robomaster.com/article/1970956) |
| **轮腿步兵** | `【RM2026-串联腿步兵机械结构开源】` | 南京航空航天大学金城学院 · Born of Fire 战队 | [论坛 #1938192](https://bbs.robomaster.com/article/1938192) |
| **过洞哨兵** | `【RM2026-元胤哨兵机器人机械结构开源】` | 华南理工大学 · 华南虎战队 | [论坛 #1969791](https://bbs.robomaster.com/article/1969791) |

<sub>声明：RoboMaster / RMUC / RMUL 名称与官方标识归深圳市大疆创新科技有限公司 / RoboMaster 组委会所有；SimMaster 为社区非商业开源仿真项目。</sub>

---

<div align="center">

欢迎提交 Issue、Pull Request 或分享你的战队开源战车配置！<br />
如果 SimMaster 帮助了你的战队备赛，欢迎点一颗 **Star** 支持我们。

</div>

[web-demo]: https://preview.simmaster.pages.dev/
[releases]: https://github.com/njupt-robomasters/SimMaster/releases
