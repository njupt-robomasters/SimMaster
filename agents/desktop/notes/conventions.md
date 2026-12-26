# 桌面壳、输入适配与打包发布域 · 用户约定与防再犯清单

> 汇总原 `SimMaster` 与 `SimMaster-Web` 输入捕获、Electron 桌面壳、构建目录、标准化 `release/` 发布与测试静默隔离的全部约定。

---

## 一、统一输入、指针捕获与多键路由铁律

1. **多键组合事件统一在所有指针回调顶部同步（血泪坑点）**
   - 浏览器与 WinUI/Avalonia 指针模型中，**已按住右键自瞄再按左键开火（或双键松一键）可能不触发独立 `pointerdown`/`pointerup`，而仅触发 `pointermove`**（即使 `dx == 0, dy == 0`）。
   - 必须在 `pointerdown / pointermove / pointerup / pointercancel` 的**最顶部（任何 `dx/dy` 阈值早退之前！）**统一按按键位掩码同步左/中/右键的按下与抬起边沿，确保「先右后左」「先左后右」「双键松一键」100% 不丢边沿、不卡键。
2. **鼠标捕获、失焦清键与三段式 `ESC`**
   - **未捕获态直按右键进入自瞄**：已登录玩家在 `1P / 3P` 未捕获态直接右键点击视口也进入捕获并立即锁敌（**不吞随后的左键开火**）；仅左键初始点击进入捕获时吞掉当次点击防误射。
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
2. **原生共享内存桥与系统用户名预填**
   - `koffi` 64 B v2 双缓冲共享内存读端须带序列号前后核对与**显式内存屏障**（防 ARM64 撕裂读），撕裂帧直接丢弃。
   - 桌面端首次建档读取系统用户名（`os.userInfo().username`）作可编辑默认昵称。
3. **官方图标、品牌大小写与语言包瘦身**
   - 全平台用户可见位置（PE `ProductName / FileDescription / OriginalFilename`、任务管理器、防火墙弹窗、窗口标题、任务栏、favicon）一律统一标准 **`SimMaster`**（绝不出现全小写 `simmaster.exe`）。
   - 用官方 `SimMaster.ico` / `icon.png` 替换 Electron 默认图标（写入 PE 资源 + `BrowserWindow({ icon })` + `web/index.html` favicon）；打包裁剪 Electron `locales/` **仅留 `zh-CN.pak`、`zh-TW.pak`、`en-US.pak`**。
   - 跨平台打包向标准 **`electron-builder`** 收口（一套配置覆盖 Windows / Linux，预留 macOS，标准管理 `extraResources` 与 `simmaster://` 协议注册）。

---

## 三、目录规范、标准化 `release/`、真 `.zip` 与测试静默纪律

1. **目录与脚本边界**
   - 废除 `dist-preview/`、嵌套 `release/builds/`、顶层 `release/<rid>/`、`release/dist/<rid>/` 与 `LATEST-*.txt`；中间产物归 `web/dist/`、`backend/.artifacts/<rid>/`、`tmp/preview/web/`。
   - **`scripts/` 严禁进入发布包或被运行时调用**；临时测试/验证/抓图脚本放 `tmp/`；根目录只放简洁可读的人类入口：`SimMaster.ps1`、`SimMaster.sh`（无参启动按目录 `mtime` 自动挑 `release/unpacked/` 最新对应平台成品直启，不搞运行期隐式编译）、`SimSensors.py`（不套多余 `.sh` 壳）。
2. **标准化三目录 `release/` 与真 DEFLATE `.zip`（纯净发版 + 防锁顺延）**
   - `release/` 顶层严格仅留 3 个目录：
     - `release/dist/`：**100% 纯净上传区**（严禁嵌套任何解压目录或 `LATEST-*.txt`），仅含当次最新批次的真 DEFLATE `.zip`（如 `SimMaster-<ver>-web.zip`、`SimMaster-<ver>-<rid>.zip`）与严格一一对应的 `SHA256SUMS.txt`；每次打包自动清理旧版本/旧哈希 `.zip` 及残留目录，可全选直传 GitHub Releases。
     - `release/unpacked/`：**与 `dist/*.zip` 同名 1:1 对应的桌面解压体验区**，每次打包落盘至 `release/unpacked/SimMaster-<ver>-<rid>/` 并刷新目录 `mtime`；**绝不自动删除 `release/unpacked/` 内的历史版本**（供并排对比，仅由用户手动删或执行 `clean` 时再清）。
     - `release/web/`：最新静态网页成品（供直接预览或部署 Cloudflare Pages）。
   - **边玩边编防锁后缀机制**：先在 `tmp/` 组装并打好 `release/dist/*.zip`，再落盘至 `release/unpacked/SimMaster-<ver>-<rid>/`；若同名目录未锁则原地替换并刷新 `mtime`，仅当正被运行中的 `SimMaster.exe` 锁定（`EBUSY/EPERM/EACCES/ENOTEMPTY`）时自动顺延至 `-2/`、`-3/`…，不强杀运行中的程序、不中断打包。
   - **全平台统一真 DEFLATE `.zip` + 魔数强校验**：**必须强校验开头魔数 `50 4B 03 04` (`PK\x03\x04`)**（绝不再犯 Windows `bsdtar -a` 见 `.tmp` 后缀退化成未压缩 POSIX TAR 致 725 MB 且打不开的事故！）；Linux 包显式写入 POSIX `0o100755` 可执行权限位。
   - **纯净发布白名单 + 版本号 + 中文空格路径冷启**：严禁将 `settings.json`、`logs/`、`cache/`、`*.pdb`、`refs/` 或 `scripts/` 打入发布包；研发阶段不打预发布 Git Tag，版本号与压缩包名直接用当前 7 位短哈希（脏树 `-dirty`），有正式 Tag 时直用 Tag；压缩包须经**含中文与空格路径**解压冷启验证首帧。
3. **测试静默、常驻预览服与发布前实图门禁**
   - 常驻本地体验 Web 服默认监听 `http://0.0.0.0:8080`（被占顺延 `8081..8089`，支持 `--port`，服务 `tmp/preview/web/`）。
   - 开发服、Vite 与所有自动化测试/E2E/抓图/基准一律走 **随机端口 `0`、`--headless=new` / `--no-activate` 静默后台、`--loopback-only --mute` 与独立 `tmp/` 目录**，严禁前台弹窗抢焦点或触发防火墙；绝不覆盖用户 `settings.json` 与身份私钥。
   - 任何版本推送到 `:8080` 或 `release/` 前，必须对实际构建产物跑无头 Chrome 原生 DOM 键鼠截关键页并目检（零黑屏、零错位、零报错）。

---

## 四、绝不再犯（高频踩坑清单）

- **绝不再犯 1**：只在 `pointerdown`/`pointerup` 更新左右键，导致按住右键自瞄再按左键开不了火。
- **绝不再犯 2**：用 `bsdtar -a -f xxx.zip.tmp` 打包退化成未压缩 TAR 冒充 `.zip`。
- **绝不再犯 3**：漏写 PE 版本元数据与官方图标导致弹窗出现小写 `simmaster.exe` 或 Electron 默认图标，或忘裁剪 50+ 种无用 `locales/`。
- **绝不再犯 4**：自动化测试弹前台窗口抢焦点、绑 `0.0.0.0` 弹防火墙、或在运行中 `SimMaster.exe` 锁文件时强杀/中止打包。
- **绝不再犯 5**：Electron 漏关 Win11 EcoQoS 导致后台切窗口渲染/WebRTC 掉帧，或窗口失焦未清键造成后台卡键。
