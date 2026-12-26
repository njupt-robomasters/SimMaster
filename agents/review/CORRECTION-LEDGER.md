# SimMaster 架构与工程化启发式建议单（Review Suggestions · Batch 1 · ✅ 已全部落地并归档）

> **归档状态（2026-12-27）**：本建议单中的全部工程化条目（统一 `build/` + 对称 2 目录 `release/`、`electron-builder` + 官方图标 + `resources/app/icons/` + 统一 `LICENSE`/`THIRD-PARTY-LICENSES.md`、根目录 `SimMaster.ps1`/`SimMaster.sh`/`SimSensors.py`、精简极薄后端单车 HIL、PKCS#8 PEM + 12 位 UID 惰性建档与清缓存保护、Electron 禁 EcoQoS、单路径 `IndexedDB` + `/assets/manifest.json` + 根下 `_headers`、静音无头测试纪律等）**均已采纳落地并归档**，最新有效硬规约见 [AGENTS.md](../../AGENTS.md)、[agents/shared/workflow.md](../shared/workflow.md)、[agents/shared/contract.md](../shared/contract.md) 与各领域 `notes/conventions.md` / `archive/`。本文档仅作历史决策依据留档（注：关于 mDNS 与内嵌局域网服已在 `WT-60` 取消改为纯回环，关于 `SimRender` 已在 `WT-63` 全局更名为 `render`/`Render`）。

> **定位声明（历史）**：本清单由项目负责人与独立审查侧共同梳理，**全部条目均为启发式建议，而非死板硬指令**。执行侧拥有一线代码全貌，请结合当前实现上下文自主研判：觉得合理就直接采纳；如果某项建议受限于我们视角片面、或你有更优工程方案，**请按你认为更合理的方式实现**，只需在汇报中顺带说明取舍理由即可。  
> **总原则**：本次 Web 迁移同时是一次**架构减重与开源标准化重构**——优先完成 1:1 原版对齐等紧急主线，同步精简无用旧代码、对齐开源通用规范，后端只保留前端原理上绝对做不了的能力。

---

## 一、建议纳入的工程化与架构减重方向（中/高优先级，按主线节奏穿插或合拢后落地）

### 1. 构建目录与产物分层对齐成熟开源规范（统一 `build/` + 对称 `release/`）
- **全部编译中间产物统一收口至根目录小写 `build/`（方便一键清理，源码目录零散落）**：
  ```text
  SimMaster-Web/
  ├── build/                              # [全部编译中间产物 · 普通 clean 一键只删这里，均 gitignore]
  │   ├── web/                            #   Vite 编译输出（轻量 HTML/JS/CSS，不含 70 MB 资产拷贝）
  │   ├── backend/<rid>/                  #   .NET bin / obj / publish（替代 backend/.artifacts/）
  │   ├── render/<rid>/                   #   C++ 渲染器 CMake 构建目录（去掉 sim 前缀，替代 backend/SimRender/build/）
  │   └── desktop/                        #   electron-builder 中间暂存（替代 desktop/dist、desktop/out）
  └── release/                            # [最终成品区 · 严格 1:1 对称，普通 clean 不误删]
      ├── dist/                           #   已打包 · 只保留最新一版（绝对纯净，Ctrl+A 直传 GitHub Releases）
      │   ├── SimMaster-v0.13.1-web.zip   #     无 Tag 开发版用短哈希，如 SimMaster-3da95a0-web.zip
      │   ├── SimMaster-v0.13.1-win-x64.zip
      │   ├── SimMaster-v0.13.1-linux-x64.zip
      │   └── SHA256SUMS.txt              #     GNU 标准校验表，严格只包含当前 dist/ 内的 .zip
      └── unpacked/                       #   未打包/已解压 · 与 dist 内 .zip 完全同名、不自动清空历史版本
          ├── SimMaster-1c73053-web/      #     完整可独立部署的静态网页（含 assets/，便于版本对比）
          ├── SimMaster-1c73053-win-x64/  #     完整可双击运行的历史桌面版
          ├── SimMaster-v0.13.1-web/      #     最新完整网页静态成品
          └── SimMaster-v0.13.1-win-x64/  #     最新桌面体验版
  ```
- **顺手砍掉冗余的 `preview/` 镜像层与零散目录**：
  - 废除 `tmp/preview/` 与 `scripts/publish-preview.mjs`：本地 `8080` 静态服（`scripts/preview-server.mjs`）直接服务 **`build/web/`**（开发态热更，继续保留 `/assets/*` 回退读仓库根目录 `assets/`），当 `build/web/` 不存在或用户显式体验已打包版本时直接服务 `release/unpacked/` 下最新/指定的 `SimMaster-*-web/`（天然冻结快照、不与编译互锁）；
  - 取消原先单列的 `release/web/`，统一归并进 `release/unpacked/SimMaster-<ver>-web/`；
  - 清理旧的 `web/dist/`、`backend/.artifacts/`、`backend/SimRender/build/`、`desktop/dist/`、`desktop/out/`、`dist-preview/`、`tmp/preview/`；
  - 将放图标源码的 `desktop/build/` 改名为 `desktop/resources/`（并在 `electron-builder` 配置 `directories.buildResources: "resources"`），避免“源码目录也叫 `build`”的歧义；`.gitignore` 使用 `/build/` 精确忽略根目录；
  - `SimMaster.ps1` / `SimMaster.sh` 的 `clean` 建议分两档：默认 `clean` 只清 `build/`（安全重编，保住 `release/unpacked/` 历史版本与 `release/dist/`）；`clean --all` 才连 `release/` 与 `tmp/` 一并清空；
  - 渲染器构建目录统一叫 `build/render/<rid>/`（去掉 `sim` 前缀）；`backend/SimRender/` 源码目录与可执行名是否一并精简由执行侧视改动风险自主权衡，不强求破坏现有 CMake/IPC 兼容。
- **解压落盘与真 ZIP 规则**：
  - 每次打包先更新纯净的 `release/dist/`（自动清理旧批次 `.zip` 并重写 `SHA256SUMS.txt`）；
  - 同步将最新网页成品与桌面成品以**与 `.zip` 完全同名（去掉 `.zip` 后缀）**写入 `release/unpacked/SimMaster-<ver>-web/` 与 `release/unpacked/SimMaster-<ver>-<rid>/`（若同一次 commit 正在运行被锁，顺延加 `-2` / `-3`…；未锁则原地替换并刷新目录 `mtime`），**不自动删除 `release/unpacked/` 里的历史版本**；
  - 根目录 `SimMaster.ps1` / `SimMaster.sh` 无参启动时按修改时间自动挑 `release/unpacked/` 下最新的对应平台桌面目录启动（无桌面版则自动起 `8080` 预览最新 `web`）；
  - 全平台统一真 DEFLATE `.zip`（校验 `50 4B 03 04` 魔数，Linux 包保留 POSIX `0o100755` 可执行权限位，不维护 `.tar` / `.tar.gz`）。

### 2. 跨平台桌面打包升级为标准 `electron-builder` + 替换官方 Logo 与包体瘦身
- 目前 `scripts/package-desktop.mjs` 为手写 Win-x64 专用脚本，后续扩展 Linux / macOS 维护成本高。
- 建议迁移到开源标准 **`electron-builder`**（一套配置覆盖 Windows + Linux，预留 macOS，标准管理 `extraResources` 与 `simmaster://` 协议注册）。
- **替换 Electron 默认 Logo 为 SimMaster 官方图标**：
  - 复用原仓 `E:\rm\code\potential\SimMaster\src\SimMaster.Shell\Assets\SimMaster.ico` 及高清 PNG（或由 `assets/images/brand/emblem.png` 生成 256×256/512×512），放入 `desktop/resources/`（`icon.ico` / `icon.png`，避免与根目录编译目录 `build/` 撞名，并在 `electron-builder` 配置 `directories.buildResources: "resources"`）；
  - 通过 `electron-builder`（或 `rcedit`）真正替换 `SimMaster.exe` 的 PE 图标与产品元数据（不要只重命名 `electron.exe`）；同时在 `desktop/src/main.cjs` 的 `BrowserWindow({ icon })` 和 `web/index.html` 的 `<link rel="icon">` 同步挂上官方图标，让资源管理器、任务栏、窗口标题栏与浏览器标签页全统一。
- **桌面包体顺手瘦身**：修好真 DEFLATE ZIP（预计立刻从 725 MB 降到 ~310–330 MB），并在打包时裁剪 `locales/` 中未使用的 50+ 种语言包（仅保留 `zh-CN.pak`、`zh-TW.pak`、`en-US.pak`，解压再立省 ~40 MB）。
- 跨平台构建以 **Windows 编译为核心交付，同时支持 Linux 编译**（前端、`dotnet publish -r <rid>` 与基于 `koffi` 的 Electron 壳均支持按 RID 隔离产出；若涉及 Linux 原生 C++ `SimRender` 可通过本机 WSL2 调度）；后续可补 `.github/workflows/release.yml` 矩阵构建自动发 GitHub Release。

### 3. `scripts/` 目录瘦身与根目录人类操作入口
- **严控 `scripts/` 膨胀**：
  - 临时测试、验证、抓图脚本（如 `capture-native-ref*.py` 等）建议迁入 `tmp/`（或独立测试目录），不长期留在 `scripts/`；
  - 有明确归属资产目录的生成/转换脚本，优先归位到对应资产目录；`scripts/` 仅保留仓库级、长期维护的构建编排脚本并定期清理。
- **根目录补齐人类友好入口（保持简洁可读，人机皆可直接调用，切忌过长）**：
  - 根目录提供 `SimMaster.ps1`（Windows）与 `SimMaster.sh`（Linux/macOS），封装常用动作（直启体验、安装依赖、构建、测试、打包、清理）；
  - 本地 Web 预览服默认端口统一调整为 **`8080`**（替代 `18080`），同时支持被占用时自动顺延 `8081..8089` 并保留 `--port` 参数，同步更新 `scripts/preview-server.mjs`、`SimMaster.ps1` / `SimMaster.sh` 与相关说明；
  - 从原仓迁移 Linux 外设挂载检测脚本 `SimSensors.py` 至根目录，并顺手清理过时内容。

### 4. 后端大减重（“前端能做的不放后端，无用旧代码能删就删”）
- **清理死代码与重复逻辑**：
  - 删除 `backend/SimMaster.GameSim`（当前零引用死代码，纯前端逻辑）；
  - 建议移除后端重复维护的 `backend/SimMaster.Referee`：由前端作为全端唯一 2027 裁判真源，真单片机需要裁判串口帧时，由前端将轻量裁判状态发给后端封装进 Renode UART，避免前后端双裁判脑裂；
  - 精简 `backend/SimMaster.Core` 中原 Avalonia 桌面遗留类（相机控制、键位、音频输出、旧 UI 设置等），以及 `desktop/native/` 中被 `koffi` 替代后的废弃原生源码。
- **解耦雷达与物理、补齐真实接线**：
  - `SimMaster.Sensors` 只保留前端原理无法实现的外设桥（USB/IP 虚拟相机/串口、MID-360 **UDP 发包**、WSL 探测）；
  - MID-360 点云射线建议由前端（WASM 或 WebGPU）计算后经 10 Hz 二进制 WS 推给后端封包发 UDP，切断 `SimMaster.Sensors` 对 `SimMaster.Physics` 的依赖，并替换当前写死的假 `200_000` 点/秒占位。

---

### 5. 用户身份密钥规范、精简 UID 与“一键清缓存保护密钥”
- **首页末位“一键清空全部缓存”按钮（红字悬停警告 + 强制保护用户密钥/UID）**：
  - 按钮放在**首页（主菜单）最后一个位置**，鼠标悬停呈明显红色警示（点击二次确认）；
  - 清空范围覆盖全部网页缓存（`CacheStorage`、资产/日志 `IndexedDB`、临时 UI/房间 `localStorage` 与 Service Worker 缓存）并干净刷新，防新版不兼容；**必须硬性豁免保护用户身份私钥与 UID**（单独库/白名单跳过，避免忘备份直接丢号；仅在身份页带二次确认的“删除本机身份”才允许清除）。
- **改用开源标准 PEM 私钥备份（支持文件下载/拖入 + 文本复制粘贴）**：
  - 建议用标准 **PKCS#8 PEM** 格式（`-----BEGIN PRIVATE KEY----- ... -----END PRIVATE KEY-----`，Ed25519 仅 3 行极简洁，全生态通用）替代目前冗长的私有 JSON 包装 `SMID-1-...`，支持下载 `.pem` 文件备份和一键复制/粘贴恢复（同时注意提示用户备份的是**私钥**而非仅公钥）。
- **精简公开用户 ID（去无用前缀 `sm1_`）**：
  - 底层鉴权与排行榜主键始终认完整 Ed25519 公钥（零碰撞）；
  - 对外展示 ID 去掉无用前缀 `sm1_`，建议改为由公钥 SHA-256 确定性派生的 **12 位纯数字 UID**（UI 分组显示如 `4829-1034-7261`，在 $10^4$ 用户规模下碰撞率仅 `0.005%`，且底层完整公钥兜底保证绝不串号）。
- **延后建档时机 + 默认系统用户名预填**：
  - 点“加入比赛”进入多人大厅浏览房间列表时**不再立刻弹窗逼人建密钥**（移除 `useAppStore.ts` 中 `enterMultiplayer` 入口的硬拦截）；让用户先自由逛大厅、挑好房间，**直到真正点击“确认加入房间”或“确认创建房间”那一刻**若本地无身份再弹出极简建档弹窗，确认后自动继续进房/建房；
  - 在 Electron 桌面端（或连接本地引擎时），可通过 Node `os.userInfo().username` / `.NET Environment.UserName` 读取当前电脑用户名作为首次建档昵称的**可编辑预填默认值**（纯网页因浏览器沙箱无法读取系统用户名，保持简洁默认占位即可）；密钥仍统一用 `IndexedDB` + `.pem` 备份，不强绑 Windows 凭据管理器以保持跨平台一致性。

### 6. Electron 桌面端防后台节流与物理对拍护栏
- **Electron 显式禁用后台节流与 Win11 EcoQoS**：在 `desktop/src/main.cjs` 启动参数中补充 `--disable-features=UseEcoQoSForBackgroundProcess`、`--disable-renderer-backgrounding`、`--disable-background-timer-throttling`、`--disable-backgrounding-occluded-windows`，避免桌面端切窗口后渲染/WebRTC 卡顿。
- **严禁前端物理静默退化掩盖问题**：`PhysicsBridge.ts` 中的 `KinematicFallbackWorld` 不应在正常模式下悄悄兜底掩盖 `mujoco-js` 加载失败，应显式提示/报错，并在前后端间建立自动化“同资产落地稳态 + 固定扭矩测试”对拍单测（核对前端 `mujoco-js` 与后端原生 `mujoco 3.17.0` 行为误差 `< 2 mm`）。

### 7. 资产管线、极简统一存储与 ESC 树状资产清单（Batch 2）
- **ESC 离线资产缓存列表升级为“多级可折叠树状目录图”**：
  - 顶部直显当前资产根 URL（Origin）、清单路径与存储引擎；
  - 树状结构按真实目录层级逐级折叠/展开（如 `arenas/` → `rmuc2027_7v7/` → `props/` → `base.glb`），每个目录节点汇总显示已缓存大小 / 总大小与文件数，叶子文件显示压缩格式、精确大小、短 SHA-256、缓存状态及复制完整 URL，方便开源社区直接定位来源与 Debug。
- **修复 Cloudflare Pages `/assets/*` 永久强缓存撞车隐患 + 统一清单命名**：
  - 当前 Vite 代码（`web/dist/assets/*.js`）与游戏业务资产（`/assets/...`）混在同一前缀，且 `functions/_headers` 对 `/assets/*` 设为 `max-age=31536000, immutable`，而不带哈希的游戏文件（如 `field.glb`）更新后极易被 CDN 边缘缓存死一年；
  - 建议：拉取游戏资产 URL 自动附带清单短哈希查询参数（如 `?v=<sha8>`），并调整 `_headers`（不对无哈希游戏路径盲目 `immutable`）；清单命名建议简化对齐为 `/assets/manifest.json`（与 `arenas/manifest.json` 风格一致，避免 `assets/asset-manifest.json` 重复用词，未来 PWA 根目录清单使用标准 `/manifest.webmanifest` 绝不冲突）。
  - **【Cloudflare Pages 部署关键修复】**：Cloudflare Pages 强制要求 `_headers` 位于**静态发布目录根下**（与 `index.html` 平级），当前放在 `functions/_headers` 会被 Cloudflare Pages 彻底忽略，导致缓存头全部失效！建议将源码 `_headers` 移出 `functions/`（如放 `web/_headers`），并在网页打包时复制到 `release/unpacked/SimMaster-<ver>-web/_headers` 与 `SimMaster-<ver>-web.zip` 根下（同时校验单文件 ≤ 25 MiB）；完整的“打 `v*` Tag 自动编译发 GitHub Releases + 自动同步更新 Cloudflare Pages（且严禁 AI 未经明确指令私自打 Tag）”实施方案见 [TAG-RELEASE-CF-PAGES-PLAN.md](TAG-RELEASE-CF-PAGES-PLAN.md)。
- **修复 `AssetModelLoader.ts` 残留正则小 Bug**：`KNOWN_WEBP_CONVERTED_TEXTURE_RE` 仍匹配 `floor-print.png`，但管线已保留无损 `floor-print.png`，需移除该正则分支避免多余的 `.webp` 404 回退请求。
- **本地存储极简化与单路径统一（消灭开发/线上环境差异）**：
  - **资产缓存取消 `CacheStorage` 双轨分支，全端统一只用 `IndexedDB`**：无论是 HTTPS 线上、localhost、无 HTTPS 局域网还是 Electron，全走唯一 `IndexedDB` 路径，元数据与二进制 Blob 在同一事务内原子读写，彻底杜绝“本地能跑、线上走另一套代码出坑”的排查困难；
  - **去掉多余的 `-v1` / `.v1` / `_V2` 命名后缀**：统一为简洁无版本号名（如 `simmaster-assets`、`simmaster-logs`、`simmaster-identity`），轻量首屏同步配置收口到 `localStorage`（如统一 `simmaster.settings`，合并重复的两套触控布局键 `simmaster.touchLayouts.v1` 与 `simmaster.mobileTouchLayout.v2`）；改用内部 `schemaVersion` 字段，一旦检测到版本或校验不一致**程序自动静默清空重建**（严禁触碰身份私钥/UID，尽量不麻烦用户手动清理），也不必额外申请 `navigator.storage.persist()`；
  - **缓存损坏自动自愈**：若从本地缓存读取某 `.glb`/贴图/XML 解码报错，自动删掉该损坏条目并回源重下一次（并可按需开启下载后 SHA-256 校验）。
- **资产 Git 策略确认**：小团队不用 Git LFS（避开流量与下载限制），继续保留 `assets/` 由 Git 追踪；未来大改资产时由人工直接清理重写 Git 历史即可，执行侧无需迁往 LFS。

### 8. 渲染抽象与双引擎对比原则（Three.js vs 本地 `SimRender`）
- 保持渲染层严格抽象（`IRenderBackend`），同时接入 Three.js 与本地 `SimRender` 供负责人实机对比体验，再决定长期主维护路线；
- Three.js 渲染侧在尽量对齐原版观感的基础上，**首要杜绝原版存在的表面闪烁（高光/次像素闪烁）和条纹（阴影痤疮/z-fighting）问题**；
- 原版 `SimRender` 暂不改内部源码与历史小 Bug，保持原样可用接入即可（并明确 `SimRender` 当前未接入 `meshopt + webp` 解码，切 `SimRender` 时需注意其资产源兼容）。

- **自动化测试静默无弹窗纪律**：所有自动化测试、E2E、截图与基准脚本均须使用无头模式（如 `--headless=new`）或后台静默模式，严禁在前台弹出/激活可见窗口抢焦点。

## 二、明确保留与待基准拍板项（请先知悉边界，勿盲目大改）

### 1. C++17 `SimRender`：继续保留，但低优先级维护
- 现阶段**保留 `backend/SimRender`**（对齐原版标准可用即可），**暂不投入精力修其历史小 Bug**；待未来 Three.js 光线追踪与画面表现全面超越后再考虑移除。

### 2. 真单片机（Renode）1 kHz 物理归属：实测基准已定案（建议采用“极薄后端单车 HIL 内核”）
- **实测结论**（完整数据与复现细节见同目录 [BENCHMARK-WS-1KHZ.md](BENCHMARK-WS-1KHZ.md)）：
  - 虽然本地 `.NET 8 Kestrel ↔ Chrome Worker` 二进制 WS 平均速度很快（稳态 p50 = `0.130 ms`、1 步流水线 `3.41×`），但**长尾尖峰与系统后台节流不满足 1 kHz 轮腿 HIL 稳定性要求**：
    1. 30 秒常规负载持续运行即产生 **62 次 `>5 ms`、24 次 `>10 ms`、最高 `38.285 ms`** 冻结；
    2. 重度竞争下尖峰达 **`49.895 ms`**（961 次 stall）；
    3. **最致命的真实场景**：用户在最小化浏览器/切去 VS Code·CLion 调试单片机并伴随外部负载时，Windows 11 EcoQoS 节流会让浏览器端直接掉速至 **`0.70×`、最大冻结 `394.9 ms`**（而同期 `.NET 8` 后端处理耗时 `< 0.34 ms`、GC `0/0/0`）；
    4. 浏览器 JS 侧缺少廉价 1 kHz 定时器（`setTimeout` 钳制 200 Hz，自旋烧满单核或触发 GC 风暴）。
- **落地建议（兼顾“极致瘦后端”与“真单片机不炸不卡”）**：
  - **普通直控 / 纯网页 / 裁判 / 弹道 / 雷达射线**：**100% 跑在前端 `web/`**；
  - **真单片机（Renode）1 kHz 闭环**：在后端**保留一个极薄的单车 MCU HIL 原生 MuJoCo 步进内核**（直接进程内与 Renode 1 kHz 锁步，不受浏览器后台节流与纯浏览器无法关 EcoQoS 影响），前后端 WS 只传 **60–120 Hz** 位姿/关节/遥测快照；同时**彻底删掉 `backend/SimMaster.Physics` 里的直控、弹道、靶几何、生命周期、雷达射线等一切非 HIL 冗余代码**，并补齐 `EngineSessionHost` 对 `McuSimulation` 的真实接线；
  - **防前后端物理不一致的三条护栏**：前后端本质共用同一份 MuJoCo 求解器源码（WASM vs Native）与同一份共享 `arena.xml / props.xml / robot.xml + stl` 资产，真正需对齐的只有三点：① 对齐前端 `mujoco-js` 与后端原生 `mujoco` 的主版本；② 对同一套 XML 建一条极简“落地静止稳态对拍单测”（确认高度/关节角偏差 `< 1 mm`）；③ MCU HIL 模式下由前端低频（10–30 Hz）同步场地动态道具关节与远端车位姿到后端单车 MuJoCo 世界，防撞空气墙；
  - 若宿主机算力不足导致 Renode 本身 `< 1.00×`，依然只降慢本机这台 MCU 机器人的推进速度，前端世界时钟（其他车辆、裁判、弹丸）严格保持 `1.00×`。

---

## 三、远期规划归档（主线优先 · 可按需自主权衡提前预研）

- 弹丸交互增强（碾压踢弹、踩弹动态降摩擦打滑、全量按需同步、平滑滚动收敛）、类 EasyTier 去中心化多跳覆盖网与链路拓扑诊断图、默认信任极简房主模型、原版理想自瞄表扬记录等，已独立归档至 [FUTURE-ROADMAP.md](FUTURE-ROADMAP.md)。主线 1:1 对齐永远第一优先；若额度/算力有富余，执行侧可自行权衡是否派子智能体提前预研（同时注意控制过早写代码带来的后期合并负担）。
