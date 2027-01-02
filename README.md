<div align="center">

<p>
  <picture><source media="(prefers-color-scheme: dark)" srcset="web/src/assets/images/brand/simmaster-wordmark-white.svg" /><img src="web/src/assets/images/brand/simmaster-wordmark.svg" alt="SimMaster" width="288" align="center" /></picture>&nbsp;&nbsp;&nbsp;<strong>×</strong>&nbsp;&nbsp;&nbsp;<picture><source media="(prefers-color-scheme: dark)" srcset="web/src/assets/images/brand/luoma-logo-white.svg" /><img src="web/src/assets/images/brand/luoma-logo.svg" alt="萝马车圈" height="48" align="center" /></picture>
</p>

<h2>机甲全栈模拟器<br /><sub>赛场对战 · 电控 · 算法一体化模拟</sub></h2>

面向 **RoboMaster 2027** 的开源 3D 全栈仿真环境，一套赛场贯通 **赛场直控 · 真单片机 · 视觉自瞄 · 雷达导航**。<br />
浏览器即开 3D 跨网联机对战；桌面端运行真实 STM32 固件，虚拟工业相机、串口与雷达直连战队算法。

<p>
  <a href="https://simmaster.app/"><img src="https://img.shields.io/badge/%E5%9C%A8%E7%BA%BF%E4%BD%93%E9%AA%8C-simmaster.app-2ea44f?style=flat" alt="在线体验" /></a>
  <a href="https://github.com/njupt-robomasters/SimMaster/releases"><img src="https://img.shields.io/badge/%E6%A1%8C%E9%9D%A2%E7%AB%AF-Windows%20%7C%20Linux%20%7C%20macOS-0969da?style=flat" alt="下载桌面端" /></a>
  <a href="https://github.com/njupt-robomasters/SimMaster/releases"><img src="https://img.shields.io/github/v/release/njupt-robomasters/SimMaster?include_prereleases&label=version&color=blue&style=flat" alt="Latest Release" /></a>
  <a href="#开源许可与致谢"><img src="https://img.shields.io/badge/license-MIT%20%2F%20GPL--2.0%2B%20%2F%20CC%20BY--NC--SA%204.0-brightgreen?style=flat" alt="License" /></a>
</p>

<p>
  <a href="https://simmaster.app/"><strong>在线体验</strong></a> ·
  <a href="https://github.com/njupt-robomasters/SimMaster/releases"><strong>下载桌面端</strong></a> ·
  <a href="#四大仿真能力">四大仿真能力</a> ·
  <a href="#全赛制赛场与双渲染引擎">赛场与画质</a> ·
  <a href="#内置战车与后续规划">内置战车</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#文档导航">文档导航</a> ·
  <a href="#开源许可与致谢">开源许可</a> ·
  <a href="README.en.md"><strong>English</strong></a>
</p>

<br />

<img src="docs/assets/showcase-web-gameplay.jpg" alt="SimMaster RMUC 2027 7V7 网页端实时光栅与官方选手端 HUD" width="100%" />

<sub><strong>RMUC 2027 7V7 实战视角</strong> — 实时物理驱动战车机动、动态能量机关与 1:1 官方选手端 HUD</sub>

</div>

---

## 四大仿真能力

一套共享 3D 赛场与 2027 官方裁判规则，让操作手、电控、视觉与导航在无场地、无实车时也能同步闭环推进备赛：

### 1. 赛场直控与跨网联机

- 支持键鼠、手柄与移动端触控，内置 7V7 / 3V3 / 1V1 / 平地四套赛场与 2027 官方裁判规则。
- 支持无账号 WebRTC 跨网多人开房、观战编队与公平性规则配置，随时组织操作手训练与战术演练。

<div align="center">
  <img src="docs/assets/showcase-match-setup.jpg" alt="SimMaster 全赛制选择与跨网联机房间配置" width="100%" />
  <sub><strong>全赛制切换与联机配置</strong> · 一键选择四大 2027 赛场、开放跨网联机与自定义公平性规则</sub>
</div>

### 2. 真单片机固件仿真（电控 HIL）

- 直接运行真实 STM32F407 / H723 `.elf` 固件，与原生 MuJoCo 物理引擎 1 kHz 锁步同步，还原 CAN / FDCAN、IMU、功率与裁判串口链路。
- 配套虚拟 VT13 遥控器、固件 `0x0301` 自定义 UI 渲染、OpenOCD 虚拟 SWD / GDB 断点调试与 100 Hz 多通道实时示波器，无实车安心调参。

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/showcase-mcu-hil.jpg" alt="真实 STM32 双板固件运行、自定义 UI、虚拟 VT13 遥控器与 SWD 调试面板" width="100%" />
      <br />
      <sub><strong>真单片机运行与虚拟遥控</strong><br />双板实时运行 · 固件自绘 UI · 虚拟 VT13 · SWD / OpenOCD</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/showcase-oscilloscope.jpg" alt="100 Hz 多通道实时示波器与虚拟遥控器联调" width="100%" />
      <br />
      <sub><strong>100 Hz 多通道实时示波器</strong><br />云台/电机/供电波形实时采样 · 归一化对比 · CSV 导出</sub>
    </td>
  </tr>
</table>

### 3. 视觉自瞄闭环

- 低曝光虚拟工业相机实时渲染，通过 USB/IP 暴露为标准海康 U3V 与 UVC 相机设备，支持 GenICam 曝光/增益实时联动。
- 对接 Linux / WSL2 / Docker 视觉程序，经虚拟 USB CDC 串口回传控制指令，完整验证装甲板识别、预测跟踪与弹道闭环。

<div align="center">
  <img src="docs/assets/showcase-aimbot-camera.jpg" alt="左：常规第一人称图传视角；右：低曝光虚拟工业相机直出画面" width="100%" />
  <sub><strong>常规第一人称图传（左）vs 低曝光虚拟工业相机（右）</strong> · 清晰凸显发光能量机关与目标灯条</sub>
</div>

### 4. 激光雷达自主导航

- 3D 赛场实时射线扫描输出标准 Livox MID-360 UDP 点云与 200 Hz IMU 数据流，无缝接入战队 SLAM 建图与路径规划栈。
- 通过虚拟串口向电控下发底盘控制，提前验证 2027 赛场重定位、爬坡、过洞避障与自主哨兵策略。

<div align="center">
  <img src="docs/assets/showcase-lidar-navigation.jpg" alt="左：RMUC 2027 赛场过洞哨兵实景；右：引擎实时扫描输出的 MID-360 3D 点云" width="100%" />
  <sub><strong>RMUC 2027 过洞哨兵实景（左）vs 引擎实时 MID-360 3D 点云（右）</strong> · 10 Hz 扫描与 200 Hz IMU 数据流</sub>
</div>

---

## 全赛制赛场与双渲染引擎

### 2027 全赛制 3D 赛场（7V7 / 3V3 / 1V1）

内置 **RMUC 2027 7V7**、**RMUL 2027 3V3**、**RMUL 2027 1V1** 与 **平地实验室** 四套赛场，同步官方裁判规则及能量机关、科技核心、基地、前哨站与飞镖站等动态机关道具。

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

### 实时光栅与硬件光追 · 多视角切换

支持第一人称、第三人称、导播、俯视与自由视角无缝切换。网页端与桌面端均提供 **WebGPU / WebGL2 实时光栅**；桌面端及连接独立引擎的浏览器支持热切至原生**光追渲染器**（Windows D3D12 / Linux Vulkan / Apple Silicon macOS 14+ Metal，硬件光追取决于显卡能力）。

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/showcase-fpv-raster.jpg" alt="实时光栅第一人称图传视角与官方准星 HUD" width="100%" />
      <br />
      <sub><strong>实时光栅 · 第一人称图传视角</strong> · 1:1 官方选手端准星与小地图 HUD</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/showcase-rt-power-rune.jpg" alt="硬件光线追踪动态能量机关、科技核心与基地近景" width="100%" />
      <br />
      <sub><strong>硬件光线追踪 · 动态机关与 PBR 光影</strong> · 能量机关、科技核心与基地</sub>
    </td>
  </tr>
</table>

---

## 内置战车与后续规划

### 两款高完成度内置开源战车

开箱内置两款赛场经典开源构型，完整覆盖直控对战、真单片机运行与视觉/雷达算法联调（板卡接线与出厂固件操作详见 [单片机仿真与外设桥接指南](docs/mcu-and-sensors-guide.md)）：

<div align="center">
  <img src="docs/assets/showcase-robots.jpg" alt="SimMaster 内置开源战车：左为串联轮腿步兵，右为过洞双云台哨兵" width="100%" />
  <sub><strong>左：串联轮腿步兵</strong> · <strong>右：过洞双云台哨兵</strong></sub>
</div>

<br />

- **串联轮腿步兵**：对称五连杆串联腿，支持 3 档腿长切换、跳跃与小陀螺；内置双 STM32F407 C 板独立仿真，配 17mm 发射机构、云台工业相机与顶部雷达。
- **过洞双云台哨兵**：全向底盘、4 路独立悬挂与可折叠过洞双云台；内置单 STM32H723 MC02 主控仿真，配云台工业相机与前倾 15° MID-360 激光雷达。

### 导入自研战车

把[战车 ZIP](docs/robot-package-guide.md) 拖到「单人设置」或「战车与操控」。进场后按 `P` 登录席位，开赛前在「当前战车」中选车。刷新页面后需重新导入。

直控和观战只需车体，包含模型、材质、物理文件、运动关节和传感器挂点。单片机仿真可另带 `local/` 下的电控配置和固件。联机时各端自行导入同 ID 的车体，房间不传送 ZIP 或固件。

### 后续规划

- **更多官方赛场兵种**：持续扩展英雄、工程等典型构型与主流主控板模板。
- **高保真传感与自主决策**：推进 905 nm 激光雷达反射率与工业相机物理成像标定，以及强化学习自主决策仿真支持。

---

## 快速开始

### 方式 1：浏览器直接体验（无需安装）

打开网页版即可逛 2027 赛场、试驾战车与 WebRTC 跨网联机（支持键鼠、手柄、触控与离线缓存）：

> **[立即打开 SimMaster 在线版 → `https://simmaster.app/`][web-demo]**

其他网页通道：

- 预发布版：[preview.simmaster.app](https://preview.simmaster.app/)
- 主分支实时构建：[canary.simmaster.app](https://canary.simmaster.app/)
- 备用入口：[simmaster.pages.dev](https://simmaster.pages.dev/)

### 方式 2：下载便携桌面端（解压即用）

前往 **[GitHub Releases][releases]** 下载对应平台的便携压缩包，解压后直接运行即可使用真单片机仿真、虚拟示波器、算法外设与硬件光追：

- **Windows (`x64`)**：解压 `SimMaster-Desktop-<version>-windows-x64.zip`，运行 **`SimMaster.exe`**
- **Linux (`x64`)**：解压 `SimMaster-Desktop-<version>-linux-x64.zip`，执行 **`./SimMaster`**
- **macOS（Apple Silicon）**：解压 `SimMaster-Desktop-<version>-macos-arm64.zip`，打开 **`SimMaster.app`**

**使用提示与校验说明**：

- 进场后打开右上角「战车与操控 → 单片机仿真」即可运行出厂固件，并按需开启虚拟 SWD 供外部 OpenOCD / EmberProbe 连接；USB/IP 相机与串口挂载支持 Windows（WSL2）与原生 Linux。
- 每版另提供自托管静态站点包 `SimMaster-Web-<version>.zip`，各下载页均附 `SHA256SUMS.txt` 供校验。
- 各平台共用 [QEMU 对应源码](https://github.com/njupt-robomasters/SimMaster/releases/tag/qemu-sources)，可按版本说明或 `licenses/qemu.txt` 顶部直链下载 `SimMaster-QEMU-Source-<源码指纹前8位>.zip`。

<details>
<summary><strong>进阶方式：浏览器配合独立引擎 / 从源码运行与构建</strong></summary>

#### 方式 3：浏览器配合独立引擎

1. 从 [GitHub Releases][releases] 下载 `SimMaster-Engine-<version>-<rid>.zip`，完整解压到可写目录。
2. 双击运行：
   - **Windows**：`SimMaster.Engine.exe`
   - **Linux**：`SimMaster.Engine`
   - **macOS**：`SimMaster Engine.app`
   首次运行会自动登记路径并打开[网页版][web-demo]（请保持解压目录完整）。
3. 在网页点击「连接本地引擎」；若空闲退出后被浏览器拦截唤起，手动启动后点击「重新检测引擎」。

常用终端命令：

```bash
./SimMaster.Engine serve       # Windows 用 .\SimMaster.Engine.exe serve（默认仅本机回环）
./SimMaster.Engine doctor      # 外设与环境自检（加 --menu 进入交互菜单）
```

> 端口配置、离线资产与局域网配对详见 [独立引擎命令行](docs/engine-cli.md) 和 [单片机与外设指南](docs/mcu-and-sensors-guide.md)。

#### 方式 4：从源码运行与构建

- **网页端**：需要 **Node.js 22+** 与 **`pnpm` 9+**。
- **原生引擎 / 渲染器**：另需 **C++20、CMake、Ninja**；编译 QEMU 需对应平台工具链，详见 [构建说明](docs/specs/MCU-DESKTOP.md#开发机组装)。

```bash
git clone https://github.com/njupt-robomasters/SimMaster.git
cd SimMaster
./SimMaster.sh setup web       # Windows 用 .\SimMaster.ps1（支持 web | desktop | engine | all）
./SimMaster.sh web --dev       # 启动网页热重载（桌面端用 desktop --dev，体检用 doctor）
./SimMaster.sh ci web          # 本地运行与云端同源的 CI 校验（打包用 build）
```

> 无参执行 `.\SimMaster.ps1` 或 `./SimMaster.sh` 可进入交互式开发菜单。

</details>

---

## 文档导航

### 使用指南

- **[单片机仿真与外设桥接指南](docs/mcu-and-sensors-guide.md)** — 独立引擎连接、1 kHz 固件仿真、OpenOCD / EmberProbe 调试、虚拟相机/串口与 MID-360 雷达
- **[独立引擎命令行与接入](docs/engine-cli.md)** — 命令行启停、端口与局域网配对、无界面 HTTP / WebSocket 调用
- **[WebRTC 多人联机指南](docs/multiplayer-webrtc-guide.md)** — 无账号身份、公开房间发现与跨网联机配置
- **[自研战车包制作指南](docs/robot-package-guide.md)** — 车体分层结构、物理配置与可选本地电控扩展规范
- **[CAD 离线加工管线](cad/README.md)** — 官方 2027 STEP 图纸校验、网格压制与碰撞体生成

### 架构与规范

- **[全景架构图](docs/ARCHITECTURE-MAP.md)** · **[系统拓扑](docs/ARCHITECTURE-DIAGRAMS.md)** — 全仓模块划分、数据流与 CI/发布流程
- **[工程规格与硬契约 (`docs/specs/`)](docs/specs/ARCHITECTURE-CONTRACT.md)** — 跨模块契约、2027 裁判规则核查、渲染规范、排坑手册与验收矩阵
- **[领域开发约定 (`docs/conventions/`)](docs/conventions/)** — 桌面、引擎、HUD、联机、物理与渲染六大领域维护红线

### 设计提案（RFC）

- **[远期预研与提案 (`docs/rfcs/`)](docs/rfcs/)** — 905 nm 雷达与相机成像标定、强化学习自主决策、赛事自动导播与社区插件等方案

---

## 开源许可与致谢

- **软件代码**：除另有标注外采用 [MIT License](LICENSE)；QEMU 9.2.4 主程序及 [STM32 仿真模块](backend/qemu/)中标注源码采用 **GPL-2.0-or-later**，完整组件许可见 [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md)。
- **衍生 3D 资产**：内置赛场与战车模型基于以下社区开源图纸二次适配与重建，沿用 [**CC BY-NC-SA 4.0**](https://creativecommons.org/licenses/by-nc-sa/4.0/)（署名-非商业-相同方式共享），已针对仿真与配套固件调整部分电机、机械与控制板参数。
- **授权背景音乐**：背景音乐《机甲之心》来自 **华南理工大学 · 华南虎战队 · RoboSouls**，已取得授权用于本项目非商业展示与仿真体验。

| 资产类别 | 原开源 / 授权作品 | 原作者 / 开源战队 | 来源 / 授权 |
| :--- | :--- | :--- | :--- |
| **官方场地** | `RMU 2027 场地图纸 & 可移动道具开源` | DJI / RoboMaster 组委会 | [论坛 #1970956](https://bbs.robomaster.com/article/1970956) |
| **轮腿步兵** | `【RM2026-串联腿步兵机械结构开源】` | 南京航空航天大学金城学院 · Born of Fire 战队 | [论坛 #1938192](https://bbs.robomaster.com/article/1938192) |
| **过洞哨兵** | `【RM2026-元胤哨兵机器人机械结构开源】` | 华南理工大学 · 华南虎战队 | [论坛 #1969791](https://bbs.robomaster.com/article/1969791) |
| **背景音乐** | 《机甲之心》（`robot_heart.mp3`） | 华南理工大学 · 华南虎战队 · RoboSouls | 已取得授权 |

<sub>声明：RoboMaster / RMUC / RMUL 名称与官方标识归深圳市大疆创新科技有限公司 / RoboMaster 组委会所有；SimMaster 为社区非商业开源仿真项目。</sub>

---

<div align="center">

欢迎提交 Issue、Pull Request 或分享你的备赛需求与建议！<br />
如果 SimMaster 帮助了你的战队备赛，欢迎点一颗 **Star** 支持我们。

</div>

[web-demo]: https://simmaster.app/
[releases]: https://github.com/njupt-robomasters/SimMaster/releases
