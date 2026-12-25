# SimMaster-Web 里程碑完工汇报日志（REPORT）

> 每次波次/模块通过实测验收后在此追加一条结构化记录（含时间、Commit、实测项、截图/日志路径与已知约束）。

---

### 2026-12-26 01:34 · Wave 0 完工（建仓、契约冻结、资产压缩与常驻体验服）
- **Commit**：`e680fea` ｜ **耗时**：12 分钟
- **实测结果**：
  - `pnpm run proto:gen` 由 5 份 Proto3 生成 `web/src/contracts/proto-descriptor.json`；
  - `scripts/assets/build-assets.mjs` 将 104 项资产压至 `66.60 MB (-72.1%)`，最大单文件 `14.32 MiB < 25 MiB`，生成 `assets/asset-manifest.json`（SHA-256）；
  - 启动常驻体验服 `http://0.0.0.0:18080`（PID 10952）。

### 2026-12-26 01:51 · Wave 1 全部 8 条高并发研发线完工
- **Commits**：`99f4dc1` (M5) · `80660e6` (M6) · `de8b8f4` (M7) · `1cbf023` (M8) · `4167e7f` (M4) · `a1b9a86` (M2) · `8381e7c` (M1) · `ce88a1c` (M3)
- **耗时**：18 分钟（8 线高并发推进，累计产出 120+ 源文件、128 项全通过单元测试）

### 2026-12-26 02:02 · Wave 2 全栈集成、双端发布与端到端实测验收完工
- **总耗时**：40 分钟（上限 6 小时）
- **自动化测试闭环（128 / 128 全部通过）**：
  - Web Vitest：`20/20` 文件、`110/110` 测试通过，`tsc --noEmit && vite build` 零错误；
  - `.NET 8 SimMaster.Engine`：10 个工程 Release 构建 `0 警告 / 0 错误`，xUnit `10/10` 通过；
  - Electron Desktop + `koffi` 64B v2 SHM Bridge：`8/8` 通过（含真实 Win32 `CreateFileMappingW/OpenFileMappingW` 回环与 Electron 35 V8 内存笼兼容验证）。
- **端到端实测与视觉巡检（`node scripts/verify-e2e.mjs`，截图留证于 `tmp/verify/`）**：
  - `01-main-menu.png`：主菜单零异常、单机启动零强迫身份建档、单入口「多人联机」、`WebGPU` 徽章与 `simmaster://` 唤醒按钮就绪；
  - `02-arena-lab-flat.png` & `03-arena-7v7.png`：真实 RTX 3060 `Three.js · WebGPU` 75 FPS 渲染 `lab_flat` 无限网格 + `wheel_leg` 与 `rmuc2027_7v7` 全场馆/道具 + `tunnel_sentry`，完整 2027 HUD/小地图/键位条/鼠标条；
  - `04-aimbot-preview.png`：一键切换海康工业相机低曝光预览（`-3.2 EV`）+ 慢机隔离告警条（`本机降速 0.21× · 世界时钟 1.00×`）；
  - `05-settings.png` & `06-vt13-oscilloscope.png`：4 页签设置、VT13 SVG 与 Canvas2D 实时多通道示波器；
  - `07-mobile-touch-editor.png`：`844×390` 手机横屏视口可拖拽缩放调透明度「触控布局编辑器」；
  - `08-unified-lobby.png`：惰性创建并复制导入 `SMID-1-...` 身份码还原一致 `sm1_...` 公开 ID + 统一 WebRTC/mDNS 多人联机大厅；
  - 实时 `.NET 8 SimMaster.Engine`（随机端口 `0`）：`GET /health` + `Access-Control-Allow-Private-Network: true`、双端（browser + electron）单一操作权无缝接管（`leaseEpoch: 2`）、32B 二进制 SMIC 帧接收、默认关闭手动局域网 Web Server 开关实测、合并日志导出 `.zip` 全通；
  - 完整桌面离线包发布至 `dist-preview/desktop-win-x64/`（含 Electron 35 + `.NET 8 Engine` + `SimRender` + 便携 Renode 1.17.1 + MuJoCo + 共享资产，预估 ZIP `336.22 MiB`，零工程脚本混入），`SimMaster.exe --headless-check` 退出码 `0`。
  - 视觉巡检热修记录：修复桌面端触控误显、隐藏本车头顶血条、调整 7V7 出生点避开红方基地近距遮挡、左上快捷栏避让红方基地血条并完成二轮全量回归验证。

---

### 2026-12-26 04:15 · 里程碑 `v0.13.1` 全栈精修、后端大减重、对抗加固与防锁桌面发布
- **自动化回归全绿（275 / 275）**：
  - Web `tsc --noEmit` 0 错误；Vitest `36/36` 文件、`247/247` 测试通过；
  - Desktop `pnpm --filter @simmaster/desktop build` + `koffi` SHM `8/8` 测试通过；
  - `.NET 8 SimMaster.Engine` Release `0 警告 / 0 错误`，xUnit `20/20` 测试通过（含跨端原生 MuJoCo 3.17.0 vs 前端 WASM `mujoco-js` 3.3.8 自由落体稳态误差 `0.004 mm` / 固定力矩脉冲误差 `0.367 mm` 对拍）；
  - `SimMaster.ps1` AST 0 错误、`scripts/package-desktop.mjs` 语法校验 0 错误。
- **核心落地成果**：
  - **渲染与加载 (`R3 + R4 + L1`)**：解决 Three.js `0.175.0` `SMAANode/RTTNode` 模糊问题，实装 `DrawingBufferGradeNode` + `4× MSAA` + `5-tap RCAS (0.26)` + 紧致 Bloom（RTX 3060 实测 `75.8 FPS`）；无损 `floor-print.png` 彻底根除红斑与锯齿；5 大道具按 `refs/图片/` 精调且待机能量机关/核心 100% 灭灯；全并发离屏装配原子显现 + F5 0ms 非阻塞进度条 + 300ms 渐显 + `?v=<sha8>` 缓存穿透。
  - **UI 与体验对齐 (`U1 + U2 + E4`)**：Git Tag/Hash(`-dirty`) 构建版本号；1 次点击直接展开设置页、精简 ESC 菜单、纯硬件 VT13 仅单片机模式底栏提供；全高右上角画质/仿真浮层（动态撑满至底栏上方）+ 真实 `30/60/120` 帧率门控 + 显卡偏好归入「画质细节」；真实目录树资产检查器与硬性保护私钥的「清空缓存」；PKCS#8 PEM 私钥导入导出 + 12 位分组纯数字 UID；禁止生产态 WASM 静默降级。
  - **后端大减重与 HIL (`E2 + E3`)**：净删 ~15,800 行无用旧代码（`GameSim`/`Referee`/`Net`/`desktop/native/` 等）；保留极薄单车原生 MuJoCo 3.17.0 HIL 内核与 Renode 1 kHz 锁步（`wheel_leg` 双 ELF 实测 `0.109 ms/step`）；`SimMaster.Sensors` 完全解耦 `Physics`；Electron 注入禁用 Win11 EcoQoS 开关；`release/builds/` 防文件锁版本化发布目录。
  - **对抗验收与文档 (`REF-AUDIT + NET-QA + MOBILE-QA + D1 + A-REV + PRE-RES`)**：3,226 行裁判拆为 8 模块并补齐 `willBallisticShotHit` 火控门控（48/48）；WebRTC 换房主补齐安全与脑裂防护（53/53）；手游 4 指触控与布局编辑器加固（11/11）；补齐 24/24 `MODULE.md`、3 篇指南、`AGENTS.md` 门禁 5、`agents/PRODUCT-DECISIONS.md`、`AI-MAINTAINABILITY-AUDIT.md` 及 2 份零侵入远期预研 RFC。
