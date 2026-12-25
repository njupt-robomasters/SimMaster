# SimMaster-Web 迁移与架构重构总工单（Master Work Order · v2.0 最高纲领修订版）

> **最高要求（Full-Replacement Mandate）**：本工单**不是临时任务或初期 Demo**，而是 **1:1 完整取代原项目 `SimMaster`** 的永久替代工程（原项目此后停止维护）。
> 1. **1:1 零偏差对齐原版**：首页旋转赛场、全部页面导航、2027 官方裁判系统 HUD（顶部计分板/血条/左下角战车灯条与 11 项模块状态/受击/补给/远程兑换/黄红牌/开赛/结算）、五大场地道具交互、RFID 增益识别、操控视角与跨端全关节协议必须与原版桌面端逐像素、逐交互 1:1 对齐；
> 2. **高于原版的渲染与体验**：硬件光追能力由本地 `SimRender` 承载，网页端 `Three.js` 须在完整还原原版暗棚光影、地面标线与金属/碳纤质感基础上，根治原版条纹与边缘闪烁并呈现更优的实时观感；同时补齐浏览器刷新免开屏状态续播、WebRTC 全员连通自动换房主与原房主私钥验权回归交权、网页端轻量自瞄仿真等新一代能力；
> 3. **主监工持续逐图审校闭环**：主监工 AI 必须持续审阅各阶段 `[原版 SimMaster.exe | SimMaster-Web]` 实拍对比图，主动发现并定向修复每一处视觉/物理/交互缺陷，严禁“过了编译就交差”。
>
> **目标仓库**：`E:\rm\code\potential\SimMaster-Web`（独立新建 Git 仓库，不破坏旧仓 `E:\rm\code\potential\SimMaster`）  
> **参考源仓**：`E:\rm\code\potential\SimMaster`（21 张原版实机基准图已归档于 `tmp/native-ref/`）  
> **交付宗旨**：渐进式持续可体验——开发期间维护**常驻体验 Web 服 (`:18080`)**与**持续更新的桌面 EXE 产物 (`dist-preview/`)**；每波次原子提交并滚动更新 `agents/HANDOFF.md`。

---

## 1. 不可妥协的核心红线与产品定案

1. **现有功能一项都不能少**：
   - 全套 RMUC/RMUL 2027 官方规则（7V7 / 3V3 / 1V1 / 平地实验场）、经济/增益/能量机关/过洞/补弹/判罚/结算；
   - **真单片机仿真**（Renode 1.17.1 1.00× 锁步 + OpenOCD 虚拟 SWD/GDB + 多板状态 + 示波器 + VT13 + 2027 自定义 UI）；
   - **WSL / Linux 算法外设桥**（USB/IP 工业相机 UVC / 海康 U3V + STM32 CDC 串口 + MID-360 UDP 雷达 + 发行版探测与挂载工具）；
   - **联机与跨端互通**：网页端 ↔ 网页端 ↔ 桌面端同场联机，受房间「允许游戏直控」规则门禁约束（禁直控房纯网页锁定参战、允许观战并引导连接本地引擎或下载桌面版）。
2. **前端优先（Frontend-First）与优雅委托后端**：
   - 凡浏览器可满帧率完成的能力（UI、HUD、3D 渲染、音频、输入、全套 WebRTC 信令与 DataChannel、直控物理与 2027 裁判、日志持久化），全端统一放在 `web/`；
   - 仅浏览器物理受限的能力（Renode/OpenOCD、WSL 算法桥、离线 mDNS、手动开启的局域网 Web Server、可选切回本地 `SimRender`）通过 `ISimulationSession` 与 `EngineCapabilities` 能力表优雅委托给本地 `.NET 8 SimMaster.Engine`；UI 严禁散落 `if (isWeb)` 硬编码。
3. **本机降速隔离（绝不拖慢全场）**：
   - 联机世界时钟严格以房主实时时钟为准；若本机算力或仿真（含单机/网页 WASM/本地单片机）掉速，**只允许本机自己的机器人响应与步进变慢**，绝不阻塞或拖慢房主及全场其他机器人的仿真与倒计时。
4. **单套共享压缩资产 + 完整离线 Renode**：
   - Web 与桌面尽可能共享同一套 **Meshopt + WebP** 压缩资产（全站约 55–75 MB，**每个单文件严格 `< 25 MiB`** 满足后续免费 Cloudflare Pages 上限，且零变形保护装甲板与圆弧）；
   - 桌面离线包**完整打包便携 Renode**（不做单片机按需下载），目标 Win ZIP 约 280–305 MB；
   - 同步尝试为迁入的 `SimRender` 接入 `meshoptimizer` 解码实现真正单套资产；若 6 小时内 C++ 重编耗时过长，先以现成可用 `SimRender` 二进制保主线交付，再补共享解码。
5. **面向用户产物洁净规范**：
   - 所有 UI 文案、CLI/脚本输出、`docs/` 与 `README.md` 只客观陈述当前功能与用法，严禁写入开发过程、历史讨论或“已移除 X / 绝不做 Y”等内部纠偏痕迹；内部约束只记在 `AGENTS.md` 与 `agents/` 中。

---

## 2. 确定技术栈与新仓目录架构

### 2.1 技术选型（不重装宿主全局工具，依赖全装在新仓内部）
- **统一前端 `web/`**：`Vite 6` + `TypeScript 5` + `React 19` + `Zustand 5` + `Tailwind CSS v4` + 原生 `Canvas2D`（示波器/自定义 UI/小地图/准星）+ **`Three.js`（`WebGPURenderer` 自动回退 `WebGL2`）** + `mujoco-js` (WASM) + `Trystero`（MQTT WSS + Nostr）+ `protobuf`（由唯一 `proto/*.proto` 生成）+ `WebAudio` + `IndexedDB/CacheStorage`。
- **跨平台桌面壳 `desktop/`**：**Electron**（支持 Windows / Linux / 预留 macOS）+ 极薄 N-API 共享内存桥（用于热切本地 `SimRender`）+ `simmaster://` 协议唤醒注册 + 全局 `F11 / ESC / Ctrl+W` 接管 + 显卡偏好控制。
- **本地无头引擎 `backend/SimMaster.Engine/`**：重构精简后的 **`.NET 8`**（剥离旧仓 Avalonia 壳与历史屎山，精选迁移重构 `Core / Physics / GameSim / Referee / Mcu / Net / Sensors / OpenOcd / RenodePlugins`），复用旧仓已验收的便携 `tools/{windows,linux}/{dotnet,mujoco,renode}`（不重新下载）。
- **备用/工业相机渲染器 `backend/SimRender/`**：完整保留旧仓 C++17/Diligent `SimRender` 源码与构建配置，供桌面端随时切回对比与无损工业相机使用。
- **未来 Cloudflare Pages 部署目录 `functions/`**：预先写好 CF Pages Functions（Turnstile + `draft-uberti-behave-turn-rest` 离线签发 `coturn` 临时凭证）与 `_headers` / `coturn` 配置模板（本次先专注本地离线包与局域网调试，CF 线上账号绑定延后由用户操作）。

### 2.2 新仓 `E:\rm\code\potential\SimMaster-Web` 目录规划
```text
SimMaster-Web/
├── AGENTS.md                   # 从旧仓迁移并适配 Web+Electron 新架构的协作入口
├── agents/                     # 协作树：README.md / TODO.md(中文进度看板) / HANDOFF.md / REPORT.md / shared/ / 各域 BRIEF & plans
├── proto/                      # 唯一 Proto3 联机契约（C# 与 TS 同源生成）
├── assets/                     # 运行资产源（含自动压缩脚本产出共享资产 + asset-manifest.json）
├── web/                        # 唯一前端源码（产出 dist-web/）
├── desktop/                    # Electron 跨平台壳 + N-API shm-bridge + 打包脚本
├── backend/                    # 重构精简后的 .NET 8 SimMaster.Engine + RenodePlugins + OpenOcd + SimRender
├── functions/                  # Cloudflare Pages Functions (TURN 模式一签发)
├── scripts/                    # 工程构建/资产压缩/常驻预览发布脚本（严禁打入发布包）
├── dist-preview/               # 持续更新给用户随时体验的常驻 Web 静态目录 + 最新桌面可执行包
└── tmp/                        # 开发与自动化测试临时目录（随机端口、独立配置与日志）
```

---

## 3. 九大核心模块详细设计契约

### 模块 1：可插拔 3D 渲染后端（`IRenderBackend`）
- **严格纯数据驱动抽象**：统一输入 `RenderFrameState`（赛场/场馆 ID、主相机姿态、工业副相机姿态、机器人位姿与关节矩阵、2027 `LI01` 十态灯条枚举、血量/复活进度、装甲贴纸号、场地道具变换、弹丸列表、画质配置与曝光参数），**架构上无缝预留未来 `WgpuRenderBackend` 插槽**。
- **后端 A：`ThreeJsRenderBackend`（默认首试）**：
  - 使用 `Three.js WebGPURenderer`（自动透明回退 `WebGL2`），右上角状态胶囊实时显示当前激活后端（如 `Three.js · WebGPU` / `Three.js · WebGL2` / `SimRender · D3D12`）；
  - 确定性光栅 + MSAA + PMREM 环境光 + Specular AA（法线粗糙度防次像素闪点）+ 级联软阴影 + 场地平面反射 + AgX + 选择性 LED Bloom，规避 1-spp 光追残噪；
  - 完整还原 4 赛场（含 `lab_flat` 无限抗锯齿网格）、`props.xml` 道具联动、双车模型与 `LI01` 尾灯、装甲板数字贴纸、3D 头顶血条、1–5 号视角（含无缝切 5 号自由飞行）。
- **后端 B：`SimRenderShmBackend`（本地桌面一键热切回退）**：
  - Electron 主进程通过 N-API 原生模块零拷贝读取 `SimRender` v2 双缓冲共享内存并直贴同一 `<canvas>`，设置页下拉切换即可同机位对比、不满意秒切回。
- **核显 / 独显选择**：
  - 浏览器侧提供 `高性能(独显) / 节能(核显)` 偏好设置（`powerPreference`）；
  - Electron 桌面侧枚举本机真实 GPU 列表，支持选定目标显卡后通过平台 GPU 偏好参数/环境变量自动热重启锁定；切 `SimRender` 时支持原生精确选卡。
- **主画面与自瞄工业相机共用底座 + 独立预设 + 预览**：
  - 基础场景、模型与光影/光追档位共用；末端拆分「主视角成像」与「自瞄工业相机成像」预设，**两边均支持独立调曝光**；
  - 画质设置与算法外设卡片提供 **「预览自瞄画面（海康视角）」** 开关，一键切主视口预览低曝光效果；
  - 抽象 `IIndustrialCameraSource`：选 `Three.js` 时由独立副相机经 `WebCodecs` 硬编（或低曝光轻量 MJPEG，带宽仅 ~3–15 MB/s）推给本地 `SimMaster.Sensors`（UVC 透传 MJPEG，海康 U3V 解码转 BayerRG8/RGB8 喂 WSL）；选 `SimRender` 时自动走原有共享内存零拷贝。

### 模块 2：分阶段资源加载、加载动画、哈希缓存刷新与可复现资产构建脚本
- **声明式可复现资产构建脚本（`scripts/assets/`，为后续实拍与雷达实测校准留好底座）**：
  - 严禁手工一次性改死二进制资产；所有场地、道具、战车的 Meshopt 几何压缩、WebP 贴图转化、材质参数注入、`materials.json` 校验与 `asset-manifest.json` 哈希生成全部由声明式脚本一键构建；
  - `materials.json` 提前预留可选的 `nir905`（905 nm 近红外反射率参数 `{ rhoD, ks, sigmaS, alpha, gRetro, tGlass }`）与场地可选 `floor-nir905.png` 俯视查表位（未填时零影响向后兼容），便于后续实拍场地照片与真机 MID-360 实测数据到位后，**改完参数/贴图一键重编、自动变哈希、线上玩家浏览器自动增量更新**。
- 根目录生成 `assets/asset-manifest.json`（HTTP 响应 `Cache-Control: no-cache`），按分包记录二级路径、精确字节数、依赖关系与 **SHA-256**。
- **Stage 0（首屏启动动画，~2–4 MB）**：打开网页 0.1 秒即现战术加载动画，实时显示：**当前阶段、正在下载的文件名、已下载 X.XX MB / 总计 Y.YY MB（百分比）、实时网速 X.X MB/s、缓存命中项数**，极速进入主菜单。
- **Stage 1（按地图与车型按需加载）**：进实验平地仅下 40 KB 场地 + 所选车；进 1V1/3V3 下 0.3–0.5 MB 场壳 + 共享贴图；进 7V7 并行流式拉取场壳与 5 道具；连本地引擎时不拉 `mujoco-js`。
- **Stage 2（局中切换资源零卡死）**：切未缓存地图弹出非阻塞进度遮罩（同口径展示 MB/文件名/网速/取消）；Worker 异步解码不卡 UI；队友切换本地未缓存车型时先用轻量线框占位模型，下完无缝替换。
- **Stage 3（后台静默与云端更新刷新）**：3 首 MP3（12.7 MB）进场后异步缓冲；所有资产存入 `CacheStorage / IndexedDB` 并核对 `asset-manifest.json` 哈希——哈希一致 0 KB 瞬读，**云端任意文件更新则哈希变化，自动仅重下变更文件**；设置页提供已缓存分包查看与一键清理。

### 模块 3：前端物理与 2027 裁判（纯 Web 优先）
- Web Worker 内运行 `mujoco-js`（WASM）直接加载共享 `assets/**/physics/{arena,props,robot}.xml + *.stl`（总计仅 1.05 MB）；
- 1:1 迁移对拍旧仓 `SimMaster.Referee`（2027 规则）与 `SimMaster.GameSim`（直控、1 ms 弹道扫掠、散布、自瞄预测）为干净 TypeScript 模块，并通过与 C# 同口径单元测试校验；
- 7V7 满编不强制本地接管（网页客户端仅模拟本车，网页房主默认放行并在掉速 `< 0.9×` 时提示负载）；**严格贯彻“本机算力慢只降速自己机器人，绝不拖慢全场世界时钟”**。

### 模块 4：重构精简的本地无头引擎（`.NET 8 SimMaster.Engine`）
- 剥离旧仓 Avalonia 与视图历史耦合，按清晰分层重构为轻量无头服务：
  - 本机回环控制/遥测 WebSocket（固定首选端口 `18740` + 顺延，带 Token 校验与 `Access-Control-Allow-Private-Network: true`）；
  - **单一操作权租约（`ActiveControllerClientId`）**：支持普通浏览器与 Electron 桌面端互通，后连入者提示可「无缝接管控制权」原子切换并同步全部现场，**切换期间单片机、WSL 外设与联机零中断**；
  - 复用并整理精选现网核心：`SimMaster.Mcu` + 便携 `Renode 1.17.1` + `SimMaster.OpenOcd` + `SimMaster.Sensors`（USB/IP UVC/海康 U3V/CDC + MID-360 UDP + WSL 发行版选择 + 兼容前端压缩工业相机帧解码桥）；
  - 仅在开启真单片机 1 kHz 锁步（或用户显式选用本地物理承载）时由本地 MuJoCo 跑 1 kHz 闭环。

### 模块 5：统一多人联机（WebRTC + mDNS + 可选局域网 Web Server）
- **UI 合并为唯一「多人联机」大厅**，不再拆分公网/局域网标签；自动聚合 WebRTC 大厅房间与本地 mDNS 扫出的离线房间（按 `roomId` 去重）；
- **成员连接状态可视化**：基于 `RTCPeerConnection.getStats()` 在房间成员列表直接标注每人的实际传输路径与 RTT（`局域网直连 2ms` / `IPv6直连` / `IPv4打洞` / `TURN中继` / `离线LAN`）；
- **公网/校园网全端互通**：
  - 唯一 `proto/*.proto`（TS 与 C# 同步生成），4 条 DataChannel 精确对应 Ch0（位姿不可靠无序）、Ch1（裁判不可靠无序）、Ch2（开火命中可靠无序）、Ch3（房管控制可靠有序）；
  - 桌面端直接复用前端 Electron/Chromium WebRTC，经本机 WS 桥接入后端权威房主 `CompositeRoomTransport`（零 C# WebRTC 坑）；
  - 信令基于 `Trystero`（MQTT WSS + Nostr 公益池 + 大厅自定义中继配置页与绿红灯延迟探测 + 一键分享码）；
  - 预置国内友好 STUN + 标准 `turn-rest`/`coturn` 双模式（模式一 CF Functions + Turnstile 源码就绪；模式二房主本地密钥 WebCrypto 现场离线签发 1 小时凭证）。
- **离线局域网支持（去伪需求）**：
  - 完整保留全桌面端断外网 **mDNS + LiteNetLib UDP** 直连；
  - 桌面端提供 **默认关闭、手动开启的「局域网网页共享」Web Server 开关**（内置静态 `dist-web/` + 二维码 + 同端口局域网 WS 网关），**全面兼容无 HTTPS 局域网 IP 访问**（自动回退 `WebGL2`、安全跳过仅 HTTPS API）。

### 模块 6：免打扰玩家身份与私钥身份码（为排行榜铺路）
- **单机零打扰**：首次打开浏览器直接单机游玩，不弹窗强迫创建身份；
- **联机惰性建档**：首次进入多人联机（或在设置手动创建）时，仅填一次显示昵称 → 前端用 WebCrypto（`Ed25519` 优先，自动回退 `ECDSA P-256`）生成唯一私钥，编码为可复制的 **身份码（如 `SMID-1-...`）**，并由公钥 SHA-256 派生不可伪造的 **公开玩家 ID（如 `sm1_xxxxxxxxxxxx`）**；
- 支持一键复制身份码与在新浏览器/Electron 导入恢复完全相同的公开玩家 ID；联机入房用私钥对房主 `nonce` 签名验真防冒名；刷新/断线凭本地持久化会话信息自动找回原席位。

### 模块 7：高保真 UI/HUD 复刻 + 手游触控与键位布局器
- 视觉规范、配色与交互逻辑 1:1 贴近现仓 `SimMaster.Shell` 与 `SimMaster.DesignSystem`（官方 2027 HUD、血条/金币/阵地进度、能量/超电/5 秒断电红条、模块状态灯条、F 长按 1 秒开符、O/H/F1 经济补弹、左下三组键位与双竖线、鼠标触发条含中键、顶栏胶囊收起、两段式结算、机器人多板遥测面板、内嵌算法外设卡片、VT13 基于 `vt13.svg`、Canvas2D 多通道示波器、1,416 键中英双语实时切换），并善用 Web 动效、毛玻璃、响应布局与拖放车包增强手感；
- **手游前瞻体系**：统一 `InputAdapter`（键鼠 / 手柄 / 触屏）+ 横屏安全区自适应 + 移动端双虚拟摇杆与核心动作键 + **内置「触控布局编辑器」**（支持手拖移动每个按钮位置、缩放大小、调透明度、重置默认与多套布局持久化）。

### 模块 8：Web 离线日志与一体化诊断导出
- 前端基于 `IndexedDB` 实现异步环形滚动日志（`Error / Warn / Info / Debug`，默认 `Info`，致命 `[FATAL]`，10 MB 分片、默认 50 MB / 7 天滚动，遇错立即刷盘，崩溃刷新后仍可导出）；
- 自动首行记录版本、OS/浏览器、GPU、激活渲染后端、模式、WebRTC 路径与已缓存清单，自动拦截全局异常、Worker 崩溃与 GPU 上下文丢失；
- 设置页与异常弹窗提供 **「导出诊断日志」** 按钮：纯网页端零服务器直下本地 `.log/.zip`；连接本地引擎/Electron 时自动合并打包前端日志 + 本地后端/Renode/SimRender 日志为单一文件下载。

### 模块 9：跨平台 Electron 壳、`simmaster://` 唤醒与持续预览交付
- 支持 Windows / Linux / 预留 macOS；首次运行免管理员注册用户级 `simmaster://` 协议，实现纯浏览器一键静默唤醒已安装的本地引擎；
- **持续常驻体验环境（开发全程必保）**：
  - **常驻预览 Web Server**：固定监听 `http://0.0.0.0:18080`（输出本机与局域网 IP 供电脑/手机随时刷新体验，支持无 HTTPS 兼容）；每完成一个可运行里程碑，原子更新其发布的 `dist-web/`；
  - **持续产出最新桌面包**：每完成桌面里程碑，原子更新至 `E:\rm\code\potential\SimMaster-Web\dist-preview\desktop-win-x64\`，随时可双击运行；
  - **开发与自动化测试隔离**：AI 内部 dev server、Playwright 与回环测试全部使用**端口 `0`（随机端口）与独立 `tmp/` 目录**，绝不干扰常驻体验服。

---

## 4. 协作治理、中文进度看板、配额熔断与 GPT 无损交接机制

1. **新仓协作树**：建仓第一步迁移并优化 `AGENTS.md` 与 `agents/`（含 `README.md`、`TODO.md`、`HANDOFF.md`、`REPORT.md`、`shared/` 契约与按模块拆分职责）。
2. **实时中文进度看板（写入 `agents/TODO.md` 并在每波次向用户汇报）**：
   - 顶栏强制维护可视化中文总进度条、各模块完成比例、当前并行子智能体清单与状态、**已耗时 / 预计剩余耗时**、以及本阶段工具调用与产出体量统计：
     ```text
     总进度：[█████░░░░░] 52%（13/25）｜已耗时：1h 24m｜预计剩余：1h 15m
     并行中：[Agent-Render (WebGPU)] [Agent-HUD (2027)] [Agent-Engine (.NET8)]
     ```
3. **配额安全与 10% 熔断配合**：
   - 因运行环境无法直接读取账户后台周剩余额度百分比，**每完成一个并行波次必须主动提醒用户核对客户端剩余额度**；
   - 建议采用分级模型加速兼控耗（架构契约/3D 渲染/本地引擎/联调验收用主力强模型，批量 UI 组件/样式/单测/脚手架混搭高效模型）；
   - 一旦用户发出熔断信号（或接近 6 小时上限前 15 分钟），立即停止新派发任务，2 分钟内完成当前可编译收口提交与交接文档更新。
4. **随时无损交接 GPT 保障**：
   - **每通过一个独立子模块/波次立刻做干净的本地 `git commit`**；
   - 同步刷新 **`agents/HANDOFF.md`**（含最新 Commit SHA、常驻体验服地址与 PID、已完成验收项清单、进行中/未完成项精确文件路径与接口签名、一键构建与验证命令），确保 GPT 或新会话读完 3 份文件即可 1 分钟无损续跑。

---

## 5. 推荐并行执行波次与验收里程碑（目标 2.5 ~ 5 小时，上限 6 小时）

- **Wave 0 · 建仓、契约冻结与资产压缩（~20 分钟）**
  - 初始化 `E:\rm\code\potential\SimMaster-Web` 与 Git、迁移搭建 `AGENTS.md` / `agents/` 协作树与中文 `TODO.md` / `HANDOFF.md`；
  - 冻结全部跨端契约（`proto/` TS+C# 生成、`IRenderBackend`、`ISimulationSession`、`LocalEngineWS`、`AssetManifest`）；
  - 执行 Meshopt + WebP 资产压缩管线，校验全部单文件 `< 25 MiB` 并生成 `asset-manifest.json`；
  - 启动常驻体验服骨架（`0.0.0.0:18080`）并提交首版 Commit。
- **Wave 1 · 8 线高并发子智能体核心实现（~1.5 ~ 2.5 小时）**
  1. `Engine (.NET 8)`：重构无头 `SimMaster.Engine`（本地 WS + 控制权租约 + 复用 Mcu/Renode/OpenOcd/Sensors/Physics/Referee/Net + mDNS + 手动开关局域网 Web Server + 前端工业相机压缩流解码桥）
  2. `Render (Three.js + 抽象层)`：`IRenderBackend` + `ThreeJsRenderBackend`（`WebGPURenderer` 自动回退 `WebGL2`、4 赛场+道具+双车+LI01+贴纸+3D血条+AgX/Bloom/平面反射/Specular AA、主画面与自瞄独立曝光及一键预览、副相机 `WebCodecs` 推流、GPU 偏好、右上角后端显示）
  3. `WebSim (WASM 物理与裁判)`：Web Worker `mujoco-js` 加载 MJCF/STL + 1:1 TS 2027 裁判与直控弹道自瞄 + 慢机仅降速本车时钟隔离 + 拖拽车包预览
  4. `Net & Identity`：`Trystero` 多路信令与自定义中继配置页 + 4 通道 WebRTC DataChannel + 成员真实连接路径显示（LAN/IPv6/打洞/TURN/离线LAN）+ 双模式 TURN（含 CF Functions 源码）+ 局域网 WS 客户端 + 惰性私钥身份码与公开 ID 派生
  5. `Asset & Log & Audio`：4 阶段按需加载引擎 + 首屏加载动画与切图进度条（总 MB/已下 MB/文件名/网速 MB/s）+ `CacheStorage/IndexedDB` 哈希校验与云端更新刷新 + `IndexedDB` 滚动离线日志与前后端合并导出 + WebAudio
  6. `HUD (2027 赛场)`：1:1 复刻官方赛场 HUD、血条/金币/能量超电/5s断电/模块灯/F开符/O-H-F1/左下三组键位/鼠标条/准星/小地图公平性/Canvas2D 自定义 UI/两段式结算
  7. `Panels & Tools`：主菜单、统一多人联机大厅、房规与跟随、设置（含渲染后端热切与 GPU 选择、自瞄画质与预览、日志导出、缓存管理）、机器人多板遥测面板、内嵌 WSL 算法外设卡片、VT13（`vt13.svg`）、Canvas2D 多通道示波器、1,416 键中英 i18n、`EngineCapabilities` 锁定引导与 `simmaster://` 唤醒
  8. `Mobile & Desktop`：`InputAdapter` + 移动端双虚拟摇杆与可拖拽改位/缩放/调透明度的「手游按键布局编辑器」+ Electron 跨平台壳 + N-API `SimRender` 共享内存桥 + `simmaster://` 注册 + 打包脚本
- **Wave 2 · 集成联调、常驻部署更新与端到端实测验收（~1 ~ 1.5 小时）**
  - 发布完整 `dist-web/` 到常驻体验服 `http://0.0.0.0:18080`（输出局域网访问地址）并验证无 HTTPS 局域网访问；
  - 构建并发布完整桌面离线包到 `dist-preview/`（含便携 Renode、本地引擎、Electron 与 `SimRender`）；
  - 实测闭环清单（留日志与截图证据于 `tmp/verify/`）：
    - [ ] 纯 Web 首屏加载动画、分阶段下载进度条、二次打开缓存命中、哈希变更刷新；
    - [ ] 纯 Web 单机实验场/3V3/7V7 跑通 + 右上角 `WebGPU/WebGL2` 提示 + 移动端视口与触控按键拖拽编辑器；
    - [ ] 惰性身份创建、身份码复制导入恢复同一公开 ID、联机验签；
    - [ ] Web ↔ Electron WebRTC 联机 + 成员路径标签显示 + 禁直控观战门禁 + 慢客户端不拖慢全场时钟单测；
    - [ ] 桌面端 `Three.js ↔ SimRender` 实时热切同机位对比截图 + 自瞄低曝光一键预览 + WSL 外设面板与工业相机桥测通 + 真单片机 HIL 不退化 + 浏览器与桌面控制权无缝接管；
    - [ ] 离线局域网 mDNS 发现 + 手动开关局域网 Web Server 实测；
    - [ ] 前端离线日志与前后端合并诊断日志一键下载验证；
    - [ ] 更新最终 `agents/TODO.md`、`agents/HANDOFF.md` 与 `agents/REPORT.md` 并完成最终本地提交。

---

## 6. 后期远期规划归档（本轮 6 小时不阻塞主线，但建仓时落盘至 `agents/future/` 并留好接口位）

以下两项待用户后续采集齐真实赛场照片与真机 MID-360 实测点云后立项落地；本轮建仓时自动将详细方案落盘到新仓 `agents/future/notes/`，并在资产构建脚本与材质/射线数据结构中预留扩展位：

1. **实拍照片量化尺子与实时相机 ISP 后期**（迁移自旧仓 `agents/future/notes/photoreal-ruler-and-isp-pipeline.md`）：
   - 按实拍图定量标定顶灯与阴影 EV 差、黑碳板反照率、图传与海康 ISP 后处理链（畸变/散粒与读出噪声/眩光/黑位）及独立盲测迭代闭环。
2. **Livox MID-360 905 nm 近红外反射率（Reflectivity）高逼真模拟与实测校准**（建仓时落盘至 `agents/future/notes/mid360-reflectivity-calibration.md`）：
   - **目标**：取代当前固定硬编码反射率 `100`，按 Livox 905 nm `uint8` 语义分区建模（`0–150` 朗伯漫反射 `0–100%`，`151–255` 逆反射材料），注意视觉 RGB 亮度 ≠ 905 nm 近红外反射率；
   - **物理前向模型**：每材质配 `nir905` 参数 $(\rho_d, k_s, \sigma_s, \alpha, g_{\text{retro}}, t_{\text{glass}})$，结合命中法线 $\mathbf{n}$、入射角 $\cos\theta$ 与距离 $R$ 计算改良朗伯漫反射项 + 金属镜面高光项 + 逆反射项，并叠加近距饱和（$<0.6\text{–}1.0\text{ m}$）、远距/黑材质/大掠射角低信噪比掉点与高斯噪声、亚克力围栏菲涅尔弱回波/穿透多回波；
   - **双架构演进路线**：
     - 路线 A（CPU 物理引擎射线）：`LidarScene` 启用 `mj_rayMesh` / `mju_rayGeom` 命中法线与 `geom → materialId` 查表 + 可选 2D 场地反射率俯视图补齐地面标线像素级反差；
     - 路线 B（GPU 射线 / 未来 `wgpu` 或 `SimRender` RT 侧）：单次 GPU Dispatch `< 0.1 ms` 精确追踪 20,000 条射线，原生读取完整 PBR/UV/`nir_albedo`/`retro_mask` 贴图、支持亚克力穿透与 5 µs 逐点运动畸变；
   - **实测标定闭环**：用真机 MID-360 在真实 RMUC 场地对地面、红蓝白标线、亚克力护栏、黑碳板、银色 CNC、反光贴做 $0^\circ/30^\circ/60^\circ$ 采样拟合参数表，写入 `materials.json` 后经 `scripts/assets/` 一键重构建生效。
