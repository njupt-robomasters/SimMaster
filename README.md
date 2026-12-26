# SimMaster

RoboMaster 2027 跨平台全栈仿真平台，支持浏览器直接运行与 Windows / Linux 离线桌面客户端，提供 3D 赛场物理仿真、2027 官方裁判规则、WebRTC 与局域网多人联机、真单片机（Renode + OpenOCD）联调及算法外设桥接。

## 核心能力对比

| 能力域 | 纯网页端（浏览器即开即玩） | 桌面客户端 / 本地引擎（`SimMaster.Engine`） |
| --- | --- | --- |
| **3D 渲染与画质** | Three.js `WebGPURenderer`（自动回退 WebGL2）、PBR/Bloom、主视口与自瞄工业相机独立曝光、一键预览自瞄画面 | 完整保留网页端渲染能力，额外支持本地 `Render`（D3D12 / Vulkan 光追）共享内存热切与显卡偏好管理 |
| **物理与裁判** | Web Worker `mujoco-js` WASM 物理仿真、2027 官方 7V7 / 3V3 / 1V1 / 平地裁判与全套 HUD、慢机仅本车降速隔离 | 额外提供单车 1 kHz 进程内原生 MuJoCo HIL 锁步，支持与真单片机实时闭环 |
| **操控与自瞄** | 键鼠直控、Gamepad 手柄、移动端虚拟摇杆与可拖拽布局编辑器、网页简化自瞄与弹道预测、`.zip` 战车包拖拽导入 | 完整支持真单片机仿真（便携 Renode 1.17.1、STM32F407 / H723）、虚拟 VT13 遥控器、100 Hz 示波器与 OpenOCD 虚拟 SWD/GDB/Tcl |
| **算法外设桥接** | 浏览器工业相机独立曝光预览 | Windows → WSL2 与原生 Linux USB/IP（UVC / 海康 USB3 Vision / STM32 CDC-ACM 虚拟串口）与 Livox MID-360 UDP 点云/IMU |
| **多人联机** | 无服务器 WebRTC 4 通道 Proto3（`0.13.0`）、MQTT/Nostr 信令池、双模式 TURN、路径诊断、全网格房主迁移、无账号 PKCS#8 PEM 身份 | 额外支持无公网离线局域网 mDNS 自动发现、手动开启局域网网页共享服与 `simmaster://` 协议唤醒 |
| **诊断与缓存** | 4 阶段 SHA-256 压缩资产缓存、IndexedDB 滚动日志与 `.zip` 离线诊断包导出 | 额外提供本地引擎/Renode/`render` 合并日志导出与单一操作权租约无缝接管 |

## 系统架构

```mermaid
flowchart LR
  subgraph Client["统一前端 (web/ · React 19 + TS + Zustand)"]
    UI["HUD / 控制台 / 移动端触控"]
    SIM["SimMasterRuntime & WebLocalSession\n(MuJoCo WASM + 2027 裁判 + 自瞄)"]
    NET["UnifiedMultiplayerManager\n(Proto3 0.13.0 · WebRTC / LAN WS)"]
    REN["IRenderBackend 抽象层"]
  end

  subgraph Renderers["渲染后端"]
    THREE["Three.js\nWebGPU / WebGL2"]
    SIMR["Render\nD3D12 / Vulkan (SHM)"]
  end

  subgraph Desktop["桌面壳与本地无头引擎 (desktop/ + backend/)"]
    ELEC["Electron 35\n(simmaster:// + koffi SHM)"]
    ENG["SimMaster.Engine (.NET 8)\nWS 127.0.0.1:18740 · 单一控制租约"]
    MCU["Renode 1.17.1 + OpenOCD\n1 kHz 进程内 MuJoCo HIL"]
    SENS["SimMaster.Sensors\nUSB/IP (UVC/U3V/CDC) + MID-360 UDP"]
    LAN["mDNS 离线发现\n+ 手动局域网 Web 服"]
  end

  UI --> SIM
  SIM --> REN
  SIM --> NET
  REN --> THREE
  REN -. Electron 热切 .-> ELEC --> SIMR
  NET -. 本机 WS .-> ENG
  ENG --> MCU
  ENG --> SENS
  ENG --> LAN
  ENG --> SIMR
```

## 快速开始

### 前置工具

- **网页端与桌面壳**：Node.js 22+、`pnpm` 9+
- **本地无头引擎**：.NET 8 SDK
- **资产压缩与外设排查（按需）**：Python 3.10+

### 唯一 CLI 入口

Windows 使用 `.\SimMaster.ps1`，Linux / macOS 使用 `./SimMaster.sh`。无参运行进入编号交互菜单，按数字选择常用操作（启动网页版/桌面端、构建、开发模式、测试、清理、安装依赖），执行前打印等效 CLI 命令，亦可直接传入子命令运行。

| 命令 | 说明 |
| --- | --- |
| `.\SimMaster.ps1` / `./SimMaster.sh` | 打开编号交互菜单，按数字选择并执行常用操作 |
| `... install-deps` | 安装工作区依赖并从 `proto/*.proto` 生成 Proto3 描述符 |
| `... build-assets` | 运行声明式资产管线，生成压缩 3D 资产与 `assets/manifest.json` |
| `... build [web \| desktop \| all]` | 构建并打包至 `release/unpacked/` 与 `release/dist/`（支持仅构建网页端、仅构建桌面端或全量构建） |
| `... web [--dev \| --port N \| --dir PATH \| --lan \| --no-open]` | 启动最新解包网页预览服（`release/unpacked/SimMaster-*-web/`，缺失时从 `release/dist/` 自动解包或构建打包，默认 `http://localhost:8080`，端口冲突自动顺延 `8081..8089`）并打开浏览器，或 `--dev` 启动 Vite 开发服 |
| `... desktop [--dev]` | 启动 `release/unpacked/` 最新桌面客户端（缺失时从 `release/dist/` 自动解包），或 `--dev` 启动 Electron 开发模式 |
| `... test` | 运行 `web/` Vitest、`desktop/` 共享内存测试与 `backend/` xUnit 测试 |
| `... ci [--fast \| --with-render \| --only STEP,...]` | 本地预跑与 GitHub Actions 一致的 CI 校验（`tsc`、Vitest、前端构建、桌面端与脚本测试、`.NET 8` 引擎测试；`--fast` 跳过前端打包，`--with-render` 附加原生 `render` Release 编译） |
| `... package [--rid <rid> \| --web-only \| --skip-web \| --skip-zip \| --version <ver>]` | 产出 `release/dist/`（`*.zip` 与 `SHA256SUMS.txt`）与对称的 `release/unpacked/` 目录；`v*` 标签使用 `SimMaster-<tag>-*`，常规开发构建使用 `SimMaster-YYYYMMDD-HHmm-<sha>-*` |
| `... clean [--all]` | 清理 `build/`（加 `--all` 同时清理 `release/` 与 `tmp/`） |
| `python3 SimSensors.py [install-deps\|uvc\|hik\|serial\|lidar]` | Linux / WSL2 外设自检、预览与协议诊断工具（无参进入交互菜单） |

## 快捷键速查

| 分类 | 按键 | 功能 |
| --- | --- | --- |
| **底盘操控** | `W` `A` `S` `D` | 前后左右移动（自由视角下平移相机） |
| **小陀螺 / 升降** | `Shift` / `Ctrl` | 逆时针 / 顺时针小陀螺（自由视角上升 / 下降） |
| **特殊机构** | `E` / `Q` | 轮腿跳跃；过洞车折叠（`E`）/ 展开（`Q`） |
| **腿长与翻正** | `Z` / `X` / `C` · `R` | 轮腿低 / 中 / 高腿长切换 · 战车翻正 |
| **射击与视角** | `左键` / `右键` · `1`–`5` · `滚轮` · `Alt` | 吸附鼠标并发射 / 自瞄 · FPV / TPV / 导播 / 俯视 / 自由飞行 · 缩放 · 切换吸附 |
| **裁判交互** | `O` · `H` · `F` · `F1` · `Y` / `N` | 补弹/补给 · 远程兑换 · 长按触发能量机关 · 买活 · 确认 / 取消 |
| **面板与调试** | `P` · `F10` · `F11` · `Esc` | 选手 HUD 与准星设置 · VT13 遥控器 · 全屏 · 释放鼠标 / 暂停菜单 |

## 仓库目录与产物路径

- **源码目录**：`web/`（统一前端）、`desktop/`（Electron 桌面壳）、`backend/`（`.NET 8 SimMaster.Engine` 与 `render`）、`proto/`（Proto3 联机契约 `0.13.0`）、`assets/`（共享压缩资产与清单）、`functions/`（Cloudflare Pages Functions 模板）、`docs/`（专题文档）、`scripts/`（仓库工程与打包脚本）
- **中间产物**：`build/web/`、`build/backend/<rid>/publish/`、`build/render/<rid>/`、`build/desktop/`
- **便携工具缓存**：`tools/<platform>/renode/`（构建引擎时自动获取并校验 SHA-256）
- **统一发布目录**：`release/`
  - `release/dist/SimMaster-<ver>-web.zip`（纯静态网页与共享压缩资产包）
  - `release/dist/SimMaster-<ver>-win-x64.zip`（Windows 离线桌面包）
  - `release/dist/SimMaster-<ver>-linux-x64.zip`（Linux 离线桌面包）
  - `release/dist/SHA256SUMS.txt`（全部发布归档 SHA-256 校验清单）
  - `release/unpacked/`（与 `.zip` 一一对应的解包可运行目录）

## 分发与部署

### Tag 驱动自动发版与 Cloudflare Pages 部署

常规分支提交与 PR 仅运行构建与单元测试；推送 `v*` Git 标签（如 `v0.14.0`）时，GitHub Actions 自动构建并打包 Web、Windows (`win-x64`) 与 Linux (`linux-x64`) 三个 `.zip` 归档及统一 `SHA256SUMS.txt`，发布 GitHub Release（含 `-` 后缀的预发布标签自动标记为 Prerelease），随后将同一份 Web 成品连同根目录 `functions/` 部署至 Cloudflare Pages（正式标签部署至 `main` 生产分支，预发布标签部署至 `preview` 预览分支）。

首次启用需完成以下维护者配置：

1. **创建 Cloudflare Pages Direct Upload 项目**：在 Cloudflare 控制台选择 Direct Upload 模式创建项目（独立于 Git 仓库连接，默认项目名 `simmaster`，或执行 `npx wrangler pages project create simmaster --production-branch=main`），并按需绑定自定义域名。如需使用自定义项目名，在 GitHub 仓库 **Settings → Secrets and variables → Actions → Variables** 中新增 `CF_PAGES_PROJECT`。
2. **创建最小权限 Cloudflare API Token**：在 Cloudflare **My Profile → API Tokens → Create Token → Custom token** 中创建仅包含 `Account → Cloudflare Pages → Edit` 权限的 Token，记录该 Token 与 `Account ID`。
3. **配置 GitHub Actions Secrets 并推送标签发版**：在 GitHub 仓库 **Settings → Secrets and variables → Actions → Secrets** 中新增 `CLOUDFLARE_API_TOKEN` 与 `CLOUDFLARE_ACCOUNT_ID`，完成后推送 `v*` 标签（例如 `git tag v0.14.0 && git push origin v0.14.0`）即可触发全链路发版与线上部署。

### Cloudflare Pages 手动部署与缓存策略

1. 执行 `pnpm install && pnpm run proto:gen && pnpm run web:build` 构建 `build/web/`（构建会自动将 [`web/_headers`](web/_headers) 输出到站点根目录），或执行 `node scripts/package-desktop.mjs --web-only` 生成 `release/dist/SimMaster-<ver>-web.zip`（打包阶段自动校验单文件 `<= 25 MiB` 且根目录包含 `_headers` 与 `index.html`）。
2. 站点根目录 `_headers`（源码位于 [`web/_headers`](web/_headers)）确保 `/`、`index.html`、`assets/manifest.json`、`assets/arenas/manifest.json` 与 `assets/images/brand/*` 实时校验更新，其余哈希分块享受长效缓存。
3. 如需托管临时 TURN 中继凭证签发，保留仓库根目录 [`functions/api/turn-credentials.ts`](functions/api/turn-credentials.ts) 并在 Cloudflare Pages 配置环境变量（详见联机部署指南）。

### GitHub Releases（桌面离线包）

在 Releases 页面下载对应平台压缩包并核对 `SHA256SUMS.txt`：

- **Windows**：解压 `SimMaster-<ver>-win-x64.zip`，直接运行 `SimMaster.exe`。
- **Linux**：解压 `SimMaster-<ver>-linux-x64.zip`，执行 `./SimMaster`。

离线桌面包内嵌前端静态包、共享压缩资产、`.NET 8 SimMaster.Engine`、原生 `Render`（Windows D3D12 / Linux Vulkan）及对应平台便携运行时，无需互联网即可进行单人物理/单片机仿真、原生渲染热切与局域网联机。

## 专题文档

- [机器人包制作、校验与导入指南](docs/robot-package-guide.md)
- [WebRTC 与局域网多人联机部署指南](docs/multiplayer-webrtc-guide.md)
- [单片机仿真、SWD 调试与算法外设桥接指南](docs/mcu-and-sensors-guide.md)

## 许可协议与版权声明

- **源代码与原创文档**：采用 [MIT License](LICENSE)。
- **3D 赛场、道具与标准战车衍生资产**（`assets/arenas/`、`assets/robots/`）：源自 RoboMaster 官方图纸及高校战队开源机械结构，统一沿用 **CC BY-NC-SA 4.0**（非商业性使用-相同方式共享），完整署名、官方来源链接、第三方依赖许可与商标声明见 [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md)。
