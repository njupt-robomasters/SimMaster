<div align="center">

<img src="desktop/resources/icon.png" alt="SimMaster Logo" width="96" />

# SimMaster

### 机甲大师软件全流程仿真

**面向 RoboMaster 2027 的开源全链路软件仿真平台 — 浏览器即开即玩，桌面端打通真单片机与算法硬件在环**

<p>
  <a href="https://preview.simmaster.pages.dev/">
    <img src="https://img.shields.io/badge/%E5%9C%A8%E7%BA%BF%E4%BD%93%E9%AA%8C-Web%20%E5%8D%B3%E5%BC%80%E5%8D%B3%E7%8E%A9-E63946?style=for-the-badge&logo=googlechrome&logoColor=white" alt="在线体验" />
  </a>
  &nbsp;
  <a href="https://github.com/njupt-robomasters/SimMaster/releases">
    <img src="https://img.shields.io/badge/%E4%B8%8B%E8%BD%BD%E6%A1%8C%E9%9D%A2%E7%AB%AF-Windows%20%2F%20Linux-0096C7?style=for-the-badge&logo=github&logoColor=white" alt="下载桌面端" />
  </a>
</p>

<p>
  <a href="https://github.com/njupt-robomasters/SimMaster/releases"><img src="https://img.shields.io/github/v/release/njupt-robomasters/SimMaster?include_prereleases&style=flat-square&color=00B4D8&label=Release" alt="Release" /></a>
  <a href="https://github.com/njupt-robomasters/SimMaster/actions/workflows/ci-release.yml"><img src="https://img.shields.io/github/actions/workflow/status/njupt-robomasters/SimMaster/ci-release.yml?style=flat-square&label=CI" alt="CI Status" /></a>
  <img src="https://img.shields.io/badge/Platform-Web%20%7C%20Windows%20%7C%20Linux-2ECC71?style=flat-square" alt="Platforms" />
  <img src="https://img.shields.io/badge/Tech-WebGPU%20%7C%20MuJoCo%20%7C%20Renode%20%7C%20Diligent%20RT-3B82F6?style=flat-square" alt="Tech Stack" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT%20%2F%20CC%20BY--NC--SA%204.0-F4A261?style=flat-square" alt="License" /></a>
</p>

<p>
  <a href="#30-秒快速开始">快速开始</a> ·
  <a href="#为什么选择-simmaster">核心能力</a> ·
  <a href="#端到端闭环架构">系统架构</a> ·
  <a href="#内置战车与扩展生态">内置战车</a> ·
  <a href="#专题文档">专题文档</a> ·
  <a href="#开源致谢与许可协议">开源致谢</a> ·
  <a href="README.en.md"><strong>English</strong></a>
</p>

<br />

<img src="docs/media/showcase-web-gameplay.jpg" alt="SimMaster RMUC 2027 7V7 实时物理仿真与官方裁判 HUD" width="100%" />

<sub><strong>浏览器即开即玩</strong> — Three.js WebGPU / WebGL2 + MuJoCo WASM 实时驱动轮腿步兵、动态能量机关与 RMUC 2027 全套选手端 HUD</sub>

</div>

<br />

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/media/showcase-rt-arena.jpg" alt="Diligent Engine 硬件光追 RMUC 2027 全赛场" width="100%" />
      <br />
      <sub><strong>硬件光线追踪全赛场</strong> · Diligent Engine (D3D12 / Vulkan)</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/media/showcase-rt-power-rune.jpg" alt="2027 动态能量机关与科技核心光追近景" width="100%" />
      <br />
      <sub><strong>动态机关道具与 PBR 光影</strong> · 能量机关、科技核心与基地</sub>
    </td>
  </tr>
</table>

---

## 为什么选择 SimMaster？

从 **打开浏览器即可展开 7V7 战术对抗**，到 **不接实车即可跑通 STM32 固件、OpenOCD 断点调试与视觉/导航算法全链路联调**，SimMaster 用一套共享 3D 赛场与 2027 裁判规则贯通研发、测试与训练全周期。

| 能力维度 | 网页版 · 打开即用 | 桌面版 · 全链路硬件在环（Windows / Linux 便携包） |
| :--- | :--- | :--- |
| **3D 渲染与画质** | Three.js `WebGPURenderer`（自动回退 WebGL2）、PBR / Bloom、主视口与自瞄工业相机独立曝光预览 | 完整包含网页端能力，并内置 **Diligent Engine C++17 硬件光追渲染器（`render`）**（D3D12 / Vulkan），支持显卡选择、光追质量档位与共享内存零重启热切 |
| **物理与 2027 裁判** | Web Worker 内置 `MuJoCo WASM` 实时物理；完整覆盖 RMUC 2027 7V7 / RMUL 3V3 / 1V1 / 平地实验室规则、能量机关/基地/前哨站/飞镖站/科技核心动态道具与全套选手端 HUD | 额外提供 **1 kHz 进程内原生 MuJoCo 物理引擎**，与虚拟单片机精准锁步 |
| **电控真机仿真** | 键鼠直控、Gamepad 手柄、移动端可拖拽虚拟摇杆、网页自瞄与弹道预测 | 内置 **便携 Renode 1.17.1**，直接运行 **STM32F407（C板）/ STM32H723（MC02）** 真实 `.elf` 固件；支持双板 CAN / FDCAN / UART / IMU / 虚拟 VT13 遥控器 / 裁判链路 / `0x0301` 自定义 UI 与 **OpenOCD 虚拟 SWD / GDB 调试** |
| **算法外设虚拟化** | 浏览器端低曝光工业相机实时预览 | 基于 **WSL2 / 原生 Linux USB/IP 与 UDP** 向算法侧暴露标准真机设备：**海康 USB3 Vision（`2bdf:0001`）与 UVC 工业相机**、**USB CDC 虚拟串口（上板 `CDC1`，`/dev/ttyACM*`）**、**Livox MID-360 激光雷达点云与 IMU** |
| **跨网多人联机** | 无服务器 **Direct-MQTT + WebRTC** 点对点联机（4 通道 Proto3 `0.13.0`），内置 STUN/TURN 穿透、路径诊断、全网格房主迁移、无账号加密身份（PKCS#8 PEM）与房间号/二维码直连 | 完整支持跨网 WebRTC 联机，并支持多标签页与桌面端通过**单一操作权租约**无缝接管正在运行的单片机与外设会话 |
| **调试、更新与诊断** | 4 阶段 SHA-256 离线资产缓存（支持一键完整缓存全量资源）、内置诊断日志 `.zip` 导出 | 额外提供 **100 Hz 实时示波器**、**3D 空间位置指示器**、**内置自动更新检查**与合并前端/引擎/Renode/渲染器的一键诊断包导出 |

### 核心亮点

- **零门槛即刻开打**：打开浏览器即可运行完整 RMUC 2027 7V7 物理与裁判仿真，支持桌面键鼠、手柄与手机/平板触控操作，并支持离线资产缓存。
- **直接跑真实电控固件**：便携 Renode 1.17.1 在 1 ms 锁步下仿真双 C 板（STM32F407）与 MC02（STM32H723），直接烧录并运行战队 `.elf` 固件，支持 CLion / VS Code（Cortex-Debug）经 OpenOCD 单步调试与 100 Hz 示波器观测。
- **算法代码零改动接入**：通过 USB/IP 与标准 UDP 协议向 WSL2、原生 Linux 或 Docker 容器呈现标准 `/dev/video*`、海康 U3V（`2bdf:0001`）、`/dev/ttyACM*` 与 MID-360 点云/IMU，视觉自瞄与导航 SLAM 直接按真机方式联调。
- **硬件光追与实时双渲染后端**：桌面端随附 C++17 / HLSL 原生光追渲染器（Windows D3D12 / Linux Vulkan），可在运行中与 Three.js WebGPU / WebGL2 无缝切换。
- **清单驱动，一键导入战队自研车型**：拖入一个 `.zip` 战车包即可完成 Schema、MJCF 碰撞与 GLB 网格校验并立即上场，无需修改代码或重启客户端。

---

## 端到端闭环架构

```mermaid
flowchart LR
  subgraph MCU["电控固件仿真 (Desktop · Renode 1.17.1)"]
    STM["STM32F407 C板 / STM32H723 MC02\n真实 .elf 固件 · CAN / UART / IMU"]
    OCD["OpenOCD 虚拟 SWD\nGDB :3333 · Tcl :6666"]
  end

  subgraph Core["仿真核心 (1 kHz 原生 MuJoCo / 浏览器 WASM)"]
    PHY["刚体动力学 & 2027 官方裁判\n7V7 / 3V3 / 1V1 / 平地 · 弹道与热量"]
    HUD["统一交互前端 · HUD / 100 Hz 示波器\nVT13 遥控器 · 0x0301 自定义 UI"]
  end

  subgraph Render["双渲染后端"]
    WEBGPU["Three.js\nWebGPU / WebGL2"]
    RT["Diligent Engine C++17\nD3D12 / Vulkan 硬件光追"]
  end

  subgraph Algo["算法外设虚拟化 (WSL2 / Linux / Docker)"]
    CAM["工业相机 USB/IP\n海康 U3V 2bdf:0001 · UVC"]
    CDC["USB CDC 串口\n/dev/ttyACM* (CDC1/CDC2)"]
    LIDAR["MID-360 激光雷达\nUDP 点云 :56300 · IMU :56400"]
    CV["自瞄视觉 & 导航 SLAM 算法"]
  end

  subgraph Net["跨网多人联机"]
    RTC["Direct-MQTT + WebRTC\n4 通道 Proto3 · STUN/TURN 穿透"]
  end

  OCD <--> STM
  STM <-->|"1 ms 锁步 · 电机 / 裁判 / VT13"| PHY
  PHY <--> HUD
  PHY --> WEBGPU
  PHY --> RT
  RT -.->|"低曝光工业相机画面"| CAM
  WEBGPU -.->|"工业相机画面"| CAM
  STM <-->|"CDC 通信"| CDC
  PHY -->|"3D 扫描点云 & IMU"| LIDAR
  CAM --> CV
  LIDAR --> CV
  CV <-->|"云台目标 / 底盘指令"| CDC
  PHY <-->|"30 Hz 位姿 / 弹丸 / 裁判同步"| RTC
```

---

## 30 秒快速开始

### 方式 1：浏览器直接开玩（无需安装）

直接访问在线网页版即可体验完整 3D 赛场、物理仿真与跨网联机（支持桌面浏览器与移动触控，内置一键全量离线缓存）：

> **[立即打开 SimMaster 在线版 → `https://preview.simmaster.pages.dev/`][web-demo]**

---

### 方式 2：下载便携桌面端（解压即用）

前往 **[GitHub Releases][releases]** 下载对应平台便携压缩包，核对同页 `SHA256SUMS.txt` 后解压运行（内嵌前端、共享压缩资产、`.NET 8` 本地引擎、原生光追渲染器与便携 Renode 运行时，无需额外安装依赖）：

- **Windows (`x64`)**：解压 `SimMaster-<version>-win-x64.zip`，双击运行 **`SimMaster.exe`**
- **Linux (`x64`)**：解压 `SimMaster-<version>-linux-x64.zip`，终端执行 **`./SimMaster`**

---

### 方式 3：从源码构建与联调

#### 环境要求

- **前端与桌面壳**：Node.js 22+、`pnpm` 9+
- **本地引擎**：.NET 8 SDK
- **外设诊断脚本（Linux / WSL2 按需）**：Python 3.10+

#### 克隆并初始化

```bash
git clone https://github.com/njupt-robomasters/SimMaster.git
cd SimMaster
```

Windows 使用 **`.\SimMaster.ps1`**，Linux / macOS 使用 **`./SimMaster.sh`**。**直接无参运行**会打开编号交互菜单，也可传入子命令直接执行：

| 命令 | 用途 |
| :--- | :--- |
| `.\SimMaster.ps1` / `./SimMaster.sh` | 打开编号交互菜单，按数字快速启动、构建或测试 |
| `... install-deps` | 安装工作区依赖并生成 Proto3 通信描述符 |
| `... web` | 启动本地解包网页版预览服务并打开浏览器（加 `--dev` 进入 Vite 热重载） |
| `... desktop` | 启动本地便携桌面端（加 `--dev` 进入 Electron 开发模式） |
| `... build all` | 全量构建并打包网页版与桌面端至 `release/unpacked/` 与 `release/dist/`（亦可单选 `build web` / `build desktop`） |
| `... ci --fast` | 一键运行类型检查、前端/桌面/脚本测试与 `.NET 8` 引擎测试 |
| `... clean [--all]` | 清理中间编译产物（加 `--all` 一并清理 `release/` 与 `tmp/`） |

#### Linux / WSL2 算法外设自检与预览

桌面端开启工业相机、CDC 串口或 MID-360 雷达桥接后，可在 WSL2 / Linux 侧直接运行根目录零依赖工具 **`SimSensors.py`**（无参进入交互菜单）：

```bash
python3 SimSensors.py                  # 打开交互式外设自检菜单
python3 SimSensors.py install-deps     # 检查并安装 v4l-utils / ffmpeg / gstreamer / usbutils
python3 SimSensors.py hik check        # 检测海康 USB3 Vision 相机 (2bdf:0001)
python3 SimSensors.py uvc view         # 实时预览标准 UVC 工业相机 (/dev/video*)
python3 SimSensors.py serial check     # 检测 CDC 虚拟串口节点与权限 (/dev/ttyACM*)
python3 SimSensors.py lidar check      # 校验 MID-360 UDP 发现、点云与 IMU 速率
```

---

## 内置战车与扩展生态

SimMaster 采用完全清单驱动的战车描述体系（`robot.json` + `physics/robot.xml` + `model/robot.glb` + 可选 `ecu.json` / `firmware/*.elf`），出厂内置两款高完成度开源构型，并支持在网页端与桌面端 **直接拖拽 `.zip` 战车包零重启热导入**。

| 车型 ID | 名称与构型 | 仿真控制板与固件链路 | 核心机构与传感器 |
| :--- | :--- | :--- | :--- |
| **`wheel_leg`** | **串联轮腿步兵** | 双 STM32F407 C 板（`up` / `down`）<br>`up.USART6` 遥控 · `down.USART1` 裁判 · `up.CDC1` 算法串口 | 对称五连杆串联腿、3 档腿长（`Z/X/C`）、跳跃（`E`）、小陀螺、17mm 发射机构、云台工业相机、顶部雷达 |
| **`tunnel_sentry`** | **过洞双云台哨兵** | 单 STM32H723 MC02（`main`）<br>`main.USART1` 遥控 · `main.FDCAN1` 裁判中继 · `CDC1` + `CDC2` | 全向底盘、可折叠过洞双云台（`E` 折叠 / `Q` 展开）、4 路独立悬挂、云台工业相机、前倾 15° MID-360 雷达 |

> 制作战队专属战车包、配置自定义电机/超电参数或绑定自研 STM32 固件，请参阅 **[机器人包制作、校验与导入指南](docs/robot-package-guide.md)**。

<details>
<summary><strong>⌨️ 点击展开常用操控与裁判快捷键速查</strong></summary>

| 分类 | 按键 | 功能说明 |
| :--- | :--- | :--- |
| **底盘操控** | `W` `A` `S` `D` | 前后左右移动（自由飞行视角下平移相机） |
| **小陀螺 / 升降** | `Shift` / `Ctrl` | 逆时针 / 顺时针小陀螺（自由视角上升 / 下降） |
| **特殊机构与翻正** | `E` / `Q` · `Z` / `X` / `C` · `R` | 轮腿跳跃 / 过洞车折展 · 轮腿低/中/高腿长 · 一键翻正 |
| **射击与视角** | `左键` / `右键` · `1`–`5` · `滚轮` · `Alt` | 吸附鼠标并射击 / 自瞄 · FPV / TPV / 导播 / 俯视 / 自由视角 · 缩放 · 释放/吸附鼠标 |
| **裁判交互** | `O` / `I` · `H` · `F` · `F1` · `Y` / `N` | 补给区兑换 17mm/42mm · 远程兑换 · 长按激活能量机关 · 买活 · 确认 / 取消 |
| **面板与调试** | `P` · `M` · `Tab` · `~` · `F10` · `F11` · `F12` · `Esc` | 席位与设置 · 战术大地图 · 对局属性 · 伤害与模块状态 · VT13 遥控器 · 全屏 · 快捷键帮助 · 菜单 |

</details>

---

## 专题文档

| 文档 | 内容概览 |
| :--- | :--- |
| **[机器人包制作、校验与导入指南](docs/robot-package-guide.md)** | 右手 Z-up 坐标系规范、`robot.json` / `robot.xml` / `materials.json` 结构、`.zip` 热导入校验与资产压缩管线 |
| **[单片机仿真、SWD 调试与算法外设桥接指南](docs/mcu-and-sensors-guide.md)** | Renode 1 kHz HIL、虚拟 VT13、100 Hz 示波器、OpenOCD SWD/GDB、WSL2/Linux USB/IP 相机与串口、MID-360 雷达与 `SimSensors.py` |
| **[WebRTC 多人联机部署指南](docs/multiplayer-webrtc-guide.md)** | 4 通道 Proto3 契约、无账号 PKCS#8 身份、MQTT/Nostr 信令池配置、STUN 路径诊断与自建 `coturn` TURN 中继 |

---

## 开源致谢与许可协议

### 项目许可

- **SimMaster 源代码与原创文档**采用 **[MIT License](LICENSE)** 开源。
- 第三方组件清单、原始许可证全文与商标声明详见 **[THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md)**。

### 开源 3D 赛场与机器人资产致谢（CC BY-NC-SA 4.0）

本项目内置的 2027 赛场与标准战车 3D 衍生资产均源自 RoboMaster 官方与高校战队开源成果，严格沿用 **[CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)**（署名-非商业性使用-相同方式共享）许可协议，衷心感谢以下开源贡献者：

| 序号 | 资产类别 | 原开源作品 | 原作者 / 开源战队 | 来源链接 |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **官方场地开源** | `RMU 2027 场地图纸 & 可移动道具开源` | DJI / RoboMaster 组委会 | [RoboMaster 论坛 #1970956](https://bbs.robomaster.com/article/1970956) |
| **2** | **轮腿步兵开源** | `【RM2026-串联腿步兵机械结构开源】` | 南京航空航天大学金城学院 · Born of Fire 战队 | [RoboMaster 论坛 #1938192](https://bbs.robomaster.com/article/1938192) |
| **3** | **过洞哨兵开源** | `【RM2026-元胤哨兵机器人机械结构开源】` | 华南理工大学 · 华南虎战队 + 南京邮电大学 Potential 战队 RMLAB | [RoboMaster 论坛 #1969791](https://bbs.robomaster.com/article/1969791) |

<sub>声明：RoboMaster / RMUC / RMUL 名称与官方标识归深圳市大疆创新科技有限公司 / RoboMaster 组委会所有；SimMaster 为社区非商业开源仿真项目。</sub>

---

<div align="center">

欢迎提交 Issue、Pull Request 或分享你的战队自定义 `.zip` 战车包！<br />
如果 SimMaster 帮助了你的战队备赛，欢迎点一颗 **Star** 支持我们。

</div>

[web-demo]: https://preview.simmaster.pages.dev/
[releases]: https://github.com/njupt-robomasters/SimMaster/releases
