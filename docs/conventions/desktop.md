# 桌面壳、输入适配与打包发布域 · 用户约定与防再犯清单

> 汇总输入捕获、Electron 桌面壳、构建、打包发布、许可证布局与测试静默隔离约定。跨模块硬契约见 [ARCHITECTURE-CONTRACT.md](../specs/ARCHITECTURE-CONTRACT.md)，全站缺陷样本库见 [LIVE-BUG-DOSSIER.md](../specs/LIVE-BUG-DOSSIER.md)。

---

## 一、统一输入、指针捕获与多键路由铁律

1. **多键组合事件统一在所有指针回调顶部同步（血泪坑点）**
   - 浏览器与 WinUI/Avalonia 指针模型中，**已按住右键自瞄再按左键开火（或双键松一键）可能不触发独立 `pointerdown`/`pointerup`，而仅触发 `pointermove`**（即使 `dx == 0, dy == 0`）。
   - 必须在 `pointerdown / pointermove / pointerup / pointercancel` 的**最顶部（任何 `dx/dy` 阈值早退之前！）**统一按按键位掩码同步左/中/右键的按下与抬起边沿，确保「先右后左」「先左后右」「双键松一键」100% 不丢边沿、不卡键。
2. **鼠标捕获、失焦清键与三段式 `ESC`**
   - **未捕获态首击吸附门禁与防误射**：在 `1P / 3P` 未吸附状态下，首击（含刚退出 `ESC` 冷却期）仅用于请求指针吸附（吞掉开火与自瞄防漏发），成功吸附后再次点击才允许发射；重装 42mm 为上升沿单发半自动。
   - **松左键不丢捕获 + 失焦必清键**：切离 `1P/3P`、窗口失焦（`blur` / `Deactivated`）立刻清空全部按键状态、释放指针捕获与光标裁剪，杜绝切后台误触发或卡键。
   - **精准 `ESC` 分流**：主菜单按 `ESC` 无响应；开始/加入比赛页按 `ESC` 返回主菜单；赛场内按 `ESC` 遵循三段式——① 已捕获鼠标 → 仅释鼠恢复光标（绝不弹菜单）；② 有打开弹窗 → 关闭弹窗；③ 无弹窗 → 弹极简居中「返回主菜单」确认框（联机房主附「退出将自动移交房主」提示），再按一次 `ESC` 关闭回到赛场。
3. **官方键鼠换算与 `F` 键透传**
   - 官方灵敏度 `1–100` 默认 `36`（显示与计算同步初始化为 `36`，避开官方初始显示 36 实际用 50 的坑）；`mouseX = trunc(((axisX * 60) * S) / 100)`、`mouseY = trunc(axisY * ((60 * S) div 100))`、`mouseZ = trunc(wheel * 1000)`，X/Y `< 0.001` 归零；客户端 `33 ms`（~30 Hz）采样，VT13 设备侧 `14 ms` / `21 B`。
   - **严禁在视口捕获层吞掉 `KeyF`**：`F` 键须正常驱动 1.0s 能量机关长按触发，同时在非模态输入态双路透传 VT13 `bit 9`。
   - 任何文本/数字输入框聚焦期间必须完全屏蔽赛场快捷键（`WASD / P / O / H / Z / X / C / F / Tab`）；合并移动端触控布局存储键为 `simmaster.touchLayout`。

---

## 二、Electron 桌面壳、原生桥与官方品牌图标

1. **显式禁用 Win11 EcoQoS 与后台节流**
   - `desktop/src/main.cjs` 必须注入 `--disable-features=UseEcoQoSForBackgroundProcess`、`--disable-renderer-backgrounding`、`--disable-background-timer-throttling`、`--disable-backgrounding-occluded-windows`，防止切窗口调单片机时渲染/WebRTC/定时器卡顿。
2. **零拷贝原生共享内存桥、防冷启竞态与系统用户名预填**
   - `desktop/src/preload.cjs` 通过 `koffi` 直接零拷贝读取 `render` 64 B v2 双缓冲共享内存并由 `rAF` 驱动（绕开 14 MB Mojo IPC 瓶颈，1080p 预算拉满 60 FPS），读端带序列号前后核对与**显式内存屏障**（防 ARM64 撕裂读），撕裂帧直接丢弃。
   - **冷启握手防卡死（WT-57）**：`LocalEngineClient` 握手失败立即退出 `handshaking` 态并支持重连，`onEngineEndpoint` 配合 `renderer-ready` 补发不丢包，新包保留原生显卡 ID与 MCU 冷启 35s 窗口。
   - 桌面端首次建档读取系统用户名（`os.userInfo().username`）作可编辑默认昵称。
3. **官方图标、许可证布局、品牌大小写与语言包瘦身**
   - 全平台用户可见位置（PE `ProductName / FileDescription / OriginalFilename`、任务管理器、防火墙弹窗、窗口标题、任务栏、favicon）一律统一标准 **`SimMaster`**（绝不出现全小写 `simmaster.exe` 或 `SimMaster-Web`）。
   - `desktop/resources/icon.svg` 的白色闪电 S 配深灰渐变底、斜切纹理和透明圆角。导出 16/32/48/64/128/256 px `icon.ico` 和 512 px `icon.png`，用于桌面 PE 和 `BrowserWindow({ icon })`。网站独立使用黑色 `app-icon.png`。Electron 只保留简体中文、繁体中文和英语语言包。
   - **桌面包布局**由 [desktop-layout.mjs](../../scripts/desktop-layout.mjs) 定义。Windows 和 Linux 的资源目录为 `resources/`，macOS 为 `SimMaster.app/Contents/Resources/`。图标在资源目录下的 `app/icons/`，引擎整体放入 `engine/`。外设挂载和自检随引擎编译。
   - 用户数据写在桌面启动文件同级 `user_data/`。macOS 使用 .app 外部同级目录，只读时用 `~/Library/Application Support/SimMaster/<发布版本>/`。更新与回滚均保留该目录。
   - **许可证** `LICENSE` 和 `THIRD-PARTY-LICENSES.md` 放在包根，macOS 桌面包放在上述资源目录。桌面包在同一位置保留 `licenses/electron-LICENSE.txt` 和 `licenses/chromium.html`。
   - **Magpie 风格 GitHub Releases 自动更新**：强制校验 `SHA256SUMS.txt`、备份中断安全回滚不误删、支持 Win32 带空格路径安全重启。
   - [桌面打包](../../scripts/package-desktop.mjs) 与 [独立引擎](../../scripts/package-engine.mjs) 共用同一份 `engine/` 主体，独立构建的 `openocd_proxy/` 各自按需注入包根（桌面端放在桌面包根、`resources/engine/` 内不放；独立引擎放在引擎包根）。`runtime/` 展平存放 `render`、`qemu`、MuJoCo 动态库与 `manifests/`，macOS 保留同层 `SimMaster Engine.app`，供 Finder 启动和系统协议注册使用。

---

## 三、统一 `build/`、发布目录、打包三大硬红线与测试静默纪律

1. **目录与脚本边界**
   - 编译产物按操作系统归入 `build/<rid>/{engine,openocd_proxy,render,qemu,desktop}/`，Web 产物归入 `build/web/`。普通 `clean` 仅清 `build/`，`clean --all` 会同时清空 `release/` 和 `tmp/`。
   - 仓库根目录的 `scripts/` 禁止进入应用包或被运行时调用。临时验证脚本放在 `tmp/<任务>/`。根入口 `SimMaster.ps1` 和 `SimMaster.sh` 共用 1–12 号菜单，按 `0` 退出。启动 Web 或桌面成品时优先选取 `release/unpacked/` 下匹配的最新目录，缺失时从 `release/dist/` 解压对应 ZIP。
2. **发布目录与打包三大硬红线**
   - `release/dist/` 仅放 ZIP 和覆盖全部 ZIP 的 `SHA256SUMS.txt`。本地可按包类型和平台分别更新。正式发版由 [verify-packages.py](../../scripts/ci/verify-packages.py) 核对同一标签的产品包与配套源码，按发布位置分别生成校验清单。
     - Web 共一份 `SimMaster-Web-<ver>.zip`。
     - `windows-x64`、`linux-x64`、`macos-arm64` 各平台分别发布桌面包 `SimMaster-Desktop-<ver>-<rid>.zip` 和独立引擎包 `SimMaster-Engine-<ver>-<rid>.zip`。各平台共用 `qemu-sources` 的 `SimMaster-QEMU-Source-<sourceHash8>.zip`。两种应用的 QEMU 声明须与配套源码摘要一致。
   - `release/unpacked/` 存放 Web、桌面和独立引擎成品，目录名取 ZIP 文件名去掉 `.zip`。保留历史版本，遇同名目录或文件锁即顺延 `-2/`、`-3/`…，刷新新目录的 `mtime`。QEMU 源码包只写入 `dist/`。
   - **三大打包硬红线**
     1. 独立引擎主体与桌面内嵌 `resources/engine/` 须逐文件相同；桌面包根与独立包根的 `openocd_proxy/` 须逐文件相同。
     2. **严禁压缩 `assets/audio/`**，音频文件用 `ZIP_STORED` 原样存储。
     3. 各平台统一使用 **`ZIP_DEFLATED level 6`** 并核对魔数 `50 4B 03 04`（`PK\x03\x04`）。Linux 和 macOS 写入 POSIX 可执行权限 `0o100755`，相对符号链接用 `ZIP_STORED` 保存。
   - 开发构建的 `<ver>` 默认取短提交哈希 `<sha>`，工作区有改动时追加 `-dirty`。正式发版直接用 `v*` 标签。**未经用户明确指令严禁执行 `git tag`、推送 Tag 或触发 GitHub Release / Cloudflare Pages 生产部署**。
   - 应用包禁带 `settings.json`、`logs/`、`cache/`、`*.pdb` 或仓库的 `refs/`。Web 根下须有 `_headers`，单文件 `≤ 25 MiB`。成品须经含中文与空格路径解压冷启验证。独立引擎由 [verify-engine-package.mjs](../../scripts/verify-engine-package.mjs) 从实际 ZIP 解压启动，检查 `GET /`、`GET /health`、运行时发现与空闲退出，确认用户目录未写入。
3. **测试静默、静音、预览服与本地预跑 CI**
   - `SimMaster web` 默认预览端口 `http://localhost:8080`（被占顺延 `8081..8089`，支持 `--port` / `--lan`）。
   - 开发服、Vite 与所有自动化测试/E2E/抓图/基准一律走 **随机端口 `0`、`--headless=new` / `--no-activate` 静默后台、`--mute-audio` / `--mute` 静音、`127.0.0.1` 回环与独立 `tmp/` 目录**，严禁前台弹窗抢焦点或触发 Windows 防火墙弹窗；绝不覆盖用户 `settings.json` 与身份私钥。
   - 推送前可运行 `.\SimMaster.ps1 ci` 或 `./SimMaster.sh ci`（按需 `--with-render`）复查本机测试。普通分支推送不自动构建。面向 `master` 或 `refactor/**` 基线的 PR 由 `CI Gate` 汇总所选任务。按路径和打包依赖选中后，Web 只构建一次，引擎和渲染器按平台各构建一次，预览与打包复用已验产物。合入的 Git 树与同仓 PR 一致且验收记录有效时跳过重复打包。详见[构建与发布流程](../ARCHITECTURE-MAP.md)。

---

## 四、绝不再犯（高频踩坑清单）

- **绝不再犯 1**：只在 `pointerdown`/`pointerup` 更新左右键，导致按住右键自瞄再按左键开不了火。
- **绝不再犯 2**：用 `bsdtar -a -f xxx.zip.tmp` 打包退化成未压缩 TAR 冒充 `.zip`。
- **绝不再犯 3**：漏写 PE 版本元数据与官方图标导致弹窗出现小写 `simmaster.exe` 或 Electron 默认图标，或忘裁剪 50+ 种无用 `locales/`。
- **绝不再犯 4**：自动化测试弹前台窗口抢焦点、开着扬声器出声、绑 `0.0.0.0` 弹防火墙、或在运行中 `SimMaster.exe` 锁文件时强杀/中止打包。
- **绝不再犯 5**：Electron 漏关 Win11 EcoQoS 导致后台切窗口渲染/WebRTC 掉帧，或窗口失焦未清键造成后台卡键，或压缩 `assets/audio/` / 未经授权打 `git tag`。
