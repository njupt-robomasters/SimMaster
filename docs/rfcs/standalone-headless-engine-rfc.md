# 独立无头引擎（Standalone Engine）、单文件分发与 MCU 瘦身提速架构 RFC

> **状态**：远期构想（v0.2 架构演进蓝图，不占用当前 v0.1 活跃 `TODO.md`；与 Renode 瘦身及 QEMU 高速核统筹推进）。  
> **目标**：将 SimMaster 演进为「**薄前端（Web） + 绿色单文件本地算力/渲染引擎**」，同时保留一体化 Electron 桌面端，原生兼容 Windows / Linux 并预留 macOS。

---

## 1. 产品形态与网页端引导

| 形态 | 定位 | 预估下载体积 | 引擎能力 |
| :--- | :--- | :---: | :--- |
| **独立无头引擎（单可执行文件）** | 绿色免安装，配合系统自带 Chrome/Edge 网页版使用；亦支持纯 CLI 无图模式（CI 回归 / 算法挂机） | 本体 **~20 MB**（原生 MuJoCo + 光追 + 外设桥）；Renode 按需扩充包 **~115 MB**（全包 **~135 MB**） | 本机唯一标准引擎实例（端口 `18740..18744` 顺延） |
| **完整桌面客户端（Desktop）** | 一体化开箱双击即用（Electron + 静态网页 + 内置唯一私有引擎） | 全包 **~289 MB**（未来按需 Renode 后可压至 **~170 MB**） | 内置网页私有通道；运行时亦可兼作本机外部网页引擎 |

- **网页端引导**：当纯网页用户点击需要本地能力的入口（单片机仿真、工业相机、USB 串口、MID-360 雷达、本地光追）且未检测到本机引擎时，弹出简洁提示，并列提供两个选项并显示实时包体大小：
  1. **下载独立引擎**（轻量单文件，适合继续在浏览器使用）；
  2. **下载完整客户端**（一体化免配置）。

---

## 2. 核心架构边界（薄前端 + 无素材纯算法引擎）

1. **引擎两大纯算力职责**：
   - **物理与单片机域**：1 kHz 进程内原生 MuJoCo + MCU 仿真器（Renode / 未来 QEMU）+ USB/IP 与 UDP 算法外设桥 + `openocd_proxy` SWD 调试桥；
   - **原生渲染域**：可选本地 C++17 Diligent 光追渲染器（`render` / `render.exe`）。
2. **业务与规则归主控端（彻底剥离比赛逻辑）**：
   - 2027 裁判规则、场地道具交互状态机（`ArenaPropController`）、大厅与联机协调留在前端/主控端，每帧仅向物理引擎和渲染器下发纯状态结果（`RenderFrameState` / `SyncProps` / `SyncRemotePoses`）；
   - 电控与算法开发可进入**零裁判规则沙箱模式**（仅加载平地/定制场地 + 单车模型 + `.elf`）。
3. **无素材动态拉取**：
   - 引擎出厂不含 3D 赛场/战车/音频素材，连接时依据 `assets/manifest.json`（每文件 SHA-256）按需拉取并缓存；自定义 `.zip` 战车包同样增量同步。
4. **网络与跨机部署演进（不依赖公网信令）**：
   - **本机模式**：回环 `127.0.0.1` 端口顺延（`18740..18744`），带 `Access-Control-Allow-Private-Network: true`，零防火墙弹窗；
   - **局域网跨机模式（远期）**：采用 **WebRTC（局域网 ICE `host` 候选直连，<1 ms 延迟）** 规避 HTTPS 网页连局域网 `ws://192.168.x.x` 触发 Mixed Content 拦截与证书配置难题；`DataChannel` 传控制与 60~120 Hz 位姿，`MediaStream`（硬编 H.264/HEVC）可把远端光追画面直接推回任意浏览器，经 `IRenderBackend` 新增 `'render-remote-webrtc'` 槽位无缝热切。

---

## 3. 内置隔离、单实例保活与版本解耦门禁

### 3.1 桌面端内置引擎物理隔离（绝不串台外部引擎）
- Electron 主进程拉起包内唯一引擎时，固定传入 **`--port 0 --session-token <随机32字节口令>`**（申请系统私有随机端口，**不占用 `18740..18744`**），经 `preload` IPC 私有注入内置网页；
- 桌面端内置网页仅直连该私有端点，**严禁扫描外部 `18740..18744`**，彻底避免同时装了桌面端与独立引擎时串台。

### 3.2 独立单文件引擎：唯一实例 + 保活退出 + 版本门禁
- **跨平台唯一实例锁**：
  - Windows：`Local\SimMaster.Engine.Standalone.v1` 命名互斥锁；
  - Linux / macOS：临时目录/运行时目录原子文件锁（`flock`）。
  - 已在运行时再次启动不会多开多个进程。
- **浏览器保活与自动退出**：
  - 由浏览器协议唤起时默认启用空闲自动退出（例如无任何活跃 WS 连接超过 `30s` 自动干净卸载外设并退出）；
  - 命令行挂机或 CI 自动化运行时，传 `--headless --keep-alive` 常驻运行。
- **解耦式最低版本门禁（无复杂覆盖/注册表拦截）**：
  - 引擎独立维护 `engineVersion` 与 `engineApiVersion`，不随网页版高频发版；
  - 网页端只要求 `engineVersion >= minEngineVersion` 且主协议兼容，以上版本均可通用；
  - 若用户误开了自己早先下载的旧单文件导致版本低于最低要求，网页端直接明确提示**“当前引擎版本过旧（vX.Y < 需 vA.B），请重新下载最新版引擎”**，把决定权清爽交给用户，不搞后台偷换/复杂用户目录状态机。

---

## 4. 三平台（Windows / Linux / macOS）单文件唤醒与后台运行设计

> **核心原则**：不写厚重桌面安装器、不做系统服务（避开 Windows Session 0 无 GPU 与找不到用户 WSL2），也不强制堆叠跨平台原生 GUI 框架；**网页本身就是它的 UI**，引擎自身只需在内置 HTTP 端口 `GET /` 提供一个 ~3 KB 极简状态兜底页即可。

### 4.1 启动后的视觉与后台行为（按触发来源分流）
1. **浏览器通过协议唤醒（`simmaster-engine://wake`）**：
   - **纯后台静默运行，零弹窗、零黑框、不抢焦**；网页端直接显示「已连接本地引擎（vX.Y）」，所有控制都在网页内完成，关掉网页后按保活超时自动退出。
2. **用户手动双击单文件（避免“点完没反应以为闪退”）**：
   - 后台静默启动服务后，顺手调用系统默认浏览器打开 SimMaster 网页端（离线时打开内置 `http://127.0.0.1:<port>/` 极简状态页，展示版本号、端口、连接状态与「退出引擎」按钮）；
   - 若引擎已在运行中又被双击一次，单实例锁拦截重复进程，直接唤起/打开网页端告知「引擎已在运行」。
3. **终端 / SSH 无显示器启动（`--headless` 或无图形环境）**：
   - 自动退化为纯 CLI 模式，不打开浏览器、不请求托盘/桌面环境，日志直出 stdout/stderr。

### 4.2 三大平台如何实现单文件注册唤醒与后台无窗运行

> **跨平台前置事实**：绿色单文件首次下载后，操作系统尚未得知它在硬盘的哪个路径，因此**首次使用需手动运行一次**；启动时引擎顺手把**当前自身绝对路径**登记为当前用户级 `simmaster-engine://` 协议处理器（免管理员权限；以后换路径或下新版运行一次自动更新指向），之后网页即可一键唤醒。

| 平台 | 分发单文件形态 | 免管理员协议唤醒注册 | 后台无窗 / 反馈实现 |
| :--- | :--- | :--- | :--- |
| **Windows** | 单文件 `SimMasterEngine.exe`（`WinExe` 子系统，**天然无黑框**） | 首次运行自动写入 `HKCU\Software\Classes\simmaster-engine\shell\open\command` 指向自身绝对路径（无 UAC 弹窗） | 浏览器唤醒时可 **100% 后台静默无界面**（可选原生 `Shell_NotifyIcon` 极简托盘图标显示状态与退出）；手动双击时顺手 `ShellExecute` 打开默认浏览器进入网页端 |
| **Linux** | 单文件 `SimMasterEngine.AppImage`（或单 ELF 二进制，`.AppImage` 解决主流文件管理器双击无扩展名 ELF 不执行问题） | 首次运行自动写入 `~/.local/share/applications/simmaster-engine.desktop`（`MimeType=x-scheme-handler/simmaster-engine;`）并执行 `xdg-mime default`（免 `sudo`） | 桌面环境双击时 `xdg-open` 拉起默认浏览器（可选 `notify-send` 轻气泡，不强依赖碎片化的各发行版托盘协议）；浏览器唤醒时纯后台静默运行；无 `DISPLAY`/`WAYLAND_DISPLAY` 自动进入纯 CLI 无头模式 |
| **macOS（预留）** | 单 `SimMasterEngine.app` 捆绑包（Finder 中即单文件体验，可装 `.dmg` 拖拽） | 通过 `.app/Contents/Info.plist` 声明 `CFBundleURLTypes` (`simmaster-engine`)；首次打开即由系统 LaunchServices 自动登记（注：裸 Mach-O 二进制无法被 macOS 浏览器 URI 唤醒，必须用 `.app` 壳，且发版需考虑签名/公证避开 Gatekeeper 拦截） | `Info.plist` 设置 `LSUIElement = true`（**不占 Dock 栏、无窗口纯后台**；可选顶部菜单栏极简 `NSStatusBar` 图标）；手动双击时自动 `open` 默认浏览器进入网页端 |

---

## 5. MCU 引擎瘦身与提速双里程碑（与无头引擎迁移统筹实施）

### 5.1 里程碑 A：Renode 1.17.1 瘦身与按需扩展（短期最低成本红利）
当前实测便携 Renode 1.17.1 占 **308.5 MB 解压（~115 MB ZIP）**，其中绝大部分并未被 SimMaster 使用：
- WPF / WinForms / GTK / WinSDK 桌面界面库：**93.8 MB**（我们全程 `--disable-xwt --console` 零使用）；
- 独立自带 `.NET` 运行时 & BCL：**91.9 MB**（与 `SimMaster.Engine` `.NET 8` 运行时重复）；
- `platform-lib/` 全架构 CPU 翻译库：**76.0 MB**（STM32 Cortex-M 实际仅需 `translate-arm-m-le.so` **2.0 MB**，其余 74 MB 为 LLVM 反汇编器 / Xtensa / RISC-V / PowerPC / ARM64 / `renode-ui.exe`）；
- Roslyn + IronPython：**13.0 MB**；Renode 核心与外设：**33.8 MB**。

**演进路径（严禁手工盲删 DLL 破坏反射加载）**：
1. **第一步（零风险按需拆分）**：引擎单文件本体保持 **~20 MB** 极速下载，便携 Renode 拆为首次启用单片机模式时按需下载一次的扩展包；
2. **第二步（自动化源码裁剪构建）**：通过 CI 从 Renode 源码构建「无 XWT/WPF/GTK GUI + 仅 Cortex-M 翻译核 + 共用 `.NET 8` 运行时」的无头精简版，并跑满全部 F407/H723 HIL 与 EmberProbe 回归测试，将 Renode 压至 **~50–70 MB 解压（~20–25 MB ZIP）**。

### 5.2 里程碑 B：精简 QEMU 高速 MCU 第二核（彻底突破 Renode 速度上限）
- **痛点**：Renode 在双板全负载下经常贴着 `1.0×` 实时倍率边缘运行，缺少速度余量且依赖 `.NET` 运行时。
- **可行性实据**：当前 `backend/SimMaster.RenodePlugins/`（含 `f407.repl` / `h723.repl`）全部自研 STM32F407 + H723 外设插件仅 **~3,700 行 C#**（USB OTG DWC2 567 行、DMA 248 行、CAN/FDCAN 529 行、UART 183 行、SPI+BMI088 281 行、Flash/W25Q64/DWT/PWM 452 行、锁步/Tcl 桥 ~1,100 行）；外加极简 `RCC` 假就绪桩（仿真时钟不随真 PLL，~100 行）与 `GPIO/DMAMUX/EXTI/PWR/CRC`（~350 行），**已有完整寄存器级最小闭环蓝图，无需重新啃芯片手册**。
- **实施估算**：
  - 仅编译 `arm-softmmu` + 自定义 `rm-f407` / `rm-h723` 板型，约 **4,500–6,500 行 C 代码**，产物仅 **~10–15 MB 原生二进制（零 `.NET` 依赖）**，天然自带 GDB Server；
  - 核心攻关点：`-icount` 确定性 **1 kHz 双板与 MuJoCo 锁步**时间片粒度调优 + Win/Linux 双平台精简构建 CI；
  - 预期收益：仿真吞吐提升 **3–5×**（轻松跑出 `2×~5×` 实时倍率余量），且使完整无头单文件引擎总下载体积压入 **~35 MB** 以内。
