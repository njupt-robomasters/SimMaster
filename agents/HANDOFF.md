# SimMaster-Web 无损交接快照（HANDOFF）

> 任何新会话或接棒模型（如 GPT）只需按序阅读 `AGENTS.md`、`agents/PRODUCT-DECISIONS.md`、`agents/HANDOFF.md`、`agents/TODO.md` 与 `agents/review/AI-MAINTAINABILITY-AUDIT.md` 即可 1 分钟无损接续后续迭代。

- **当前状态**：**v0.13.1 里程碑全量代码与 275/275 自动化单测绿灯；正在封板提交、热更 `:18080`、发布首版防文件锁 `release/builds/SimMaster-v0.13.1-win-x64/SimMaster.exe` 并执行动静态胶片与 E2E 全验**
- **最后更新时间**：2026-12-26 04:15:00 +08:00
- **常驻体验 Web 服**：`http://localhost:18080` / `http://192.168.6.241:18080`（守护进程服务 `tmp/preview/web/`，支持无 HTTPS 局域网直访；已废除旧 `dist-preview/`）
- **最新本地离线桌面端**：`release/builds/SimMaster-v0.13.1-win-x64/SimMaster.exe`（最新路径记录在 `release/LATEST-WIN-X64.txt`，无锁时同步镜像 `release/win-x64/SimMaster.exe`；含完整便携 Renode 1.17.1 + `.NET 8 Engine` + MuJoCo 3.17.0 + 共享压缩资产）
- **自动化回归成绩**：**275 / 275 全部通过**（Web Vitest `36/36` 文件 `247/247` + Desktop SHM `8/8` + `.NET 8 Engine` Release `0 警告 0 错误` xUnit `20/20`，含跨端原生 MuJoCo 3.17.0 vs 前端 WASM `mujoco-js` 3.3.8 落地 `0.004 mm` / 力矩 `0.367 mm` 对拍）
- **源仓参考路径**：`E:\rm\code\potential\SimMaster`（绝对只读零修改；便携工具链位于 `E:\rm\code\potential\SimMaster\tools\`）

## 架构与核心工程现状
1. **前端统一内核 (`web/`)**：
   - 渲染：`IRenderBackend` 抽象层 + `ThreeJsRenderBackend`（WebGPU 自动回退 WebGL2，`DrawingBufferGradeNode` + `4× MSAA` + `5-tap RCAS 0.26` + 紧致 Bloom，RTX 3060 实测 `75.8 FPS`；右上角实时显示后端与真实 `30/60/120` 帧率门控）；保留 `SimRenderShmBackend` 与 `wgpu-native` 插槽。
   - 加载与缓存：`scripts/assets/build-assets.mjs` 压缩共享资产并强制保留无损 `floor-print.png` / `floor-nir905.png`；冷启动预载默认场馆与道具，F5 刷新 0ms 底部非阻塞进度条 + 全并发离屏组装原子显现 + 300ms 渐显；资产 URL 携带 `?v=<sha8>` 缓存穿透，设置页提供真实相对目录树检查器与保护私钥的「清空缓存」。
   - 物理、裁判与自瞄：前端 Web Worker `mujoco-js`（生产态禁止静默降级 `KinematicFallbackWorld`）；2027 裁判拆分为 `web/src/sim/referee/` 8 个无环模块；`WebSimpleAutoAim` 移植 `willBallisticShotHit` 1 ms 弹道前向门控与 150 ms 消隐锁保持。
   - 身份与联机：惰性创建 Ed25519 身份，标准 3 行 PKCS#8 PEM 私钥导入导出（隔离存库豁免清缓存）+ 12 位分组纯数字 UID；WebRTC + mDNS 统一多人大厅、安全加固的自动换房主与原房主回归。
   - 交互与触控：1:1 对齐 2027 裁判 HUD/计分板/小地图/5 道具 3D 联动/补给/黄牌罚屏/结算；纯硬件 VT13 仅在单片机模式底栏提供；4 指独立 `pointerId` 手游触控与 3 套预设布局编辑器。
2. **极薄本地引擎 (`backend/`)**：
   - 已净删 ~15,800 行重复与死代码（`SimMaster.GameSim`/`SimMaster.Referee`/`SimMaster.Net`/`desktop/native/` 等）；构建产物按 RID 隔离在 `backend/.artifacts/<rid>/`。
   - `SimMaster.Physics/` 仅保留 9 文件单车原生 MuJoCo 3.17.0 HIL 内核（进程内与 Renode 1 kHz 锁步，前后端 WS 60 Hz 同步姿态）；`SimMaster.Sensors/` 完全解耦 `Physics` 并接收前端 `"SMLD"` 射线包输出 Livox MID-360 UDP。
   - `SimRender/` 低优保留维护，不主动修老 bug。
3. **跨平台 Electron 35 壳 (`desktop/`) 与标准化发布 (`release/`)**：
   - 启动注入 4 个禁用 Win11 EcoQoS / 后台节流开关；`koffi` 64B v2 共享内存桥；根目录统一提供 `SimMaster.ps1`、`SimMaster.sh` 与 `SimSensors.py`。
   - `scripts/package-desktop.mjs` 输出版本化不可变目录 `release/builds/SimMaster-<ver>-<rid>/`（用户持续运行旧版 `.exe` 不阻塞后续新版本编译发布）+ `release/LATEST-WIN-X64.txt` + `release/SimMaster-<ver>-web.zip` + `release/SimMaster-<ver>-<rid>.zip` + `release/SHA256SUMS.txt`。

## 一键构建、发布与全量验证命令
```powershell
# 1. 重建共享压缩资产（保留无损 floor-print.png / floor-nir905.png）
pnpm run assets:build

# 2. 前端类型检查、全量单测（247 项）、生产构建与原子刷新 :18080
pnpm --filter @simmaster/web exec tsc --noEmit
pnpm run web:test
pnpm run web:build
pnpm run preview:publish

# 3. .NET 8 引擎 Release 构建、xUnit 单测（20 项）与按 RID 发布
node scripts/build-engine.mjs --rid win-x64 --test

# 4. Electron 桌面端构建（8 项单测）与版本化防锁离线包发布
pnpm --filter @simmaster/desktop build
node scripts/package-desktop.mjs --rid win-x64

# 5. 全自动无头实测（严格 --headless=new，零可见弹窗）
node scripts/verify-e2e.mjs
node scripts/visual-parity-audit.mjs --mode full --dist tmp/preview/web --out tmp/parity-diff-r4
node tmp/tools/verify-motion-and-referee.mjs
```

## 下一阶段精确待办（AI 可维护性重构波次）
- 详见 `agents/review/AI-MAINTAINABILITY-AUDIT.md`：按文件互不重叠原则并行拆分 7 个千行大文件（`TopScoreboardBar.tsx`、`SettingsOverlay.tsx`、`SimMasterRuntime.ts`、`InputAdapter.ts`、`PowerRuneAndSupplyOverlays.tsx`、`ArenaViewport.tsx`、`HudConsole.tsx`），并清理过度防御代码、`fallbackDictionary.ts` 中 223 个零引用词条及失联设置项。
- 远期规划（当前严禁提前写进生产代码）：`agents/review/FUTURE-ROADMAP.md`、`agents/future/notes/{overlay-mesh-routing-rfc,projectile-sync-and-tire-slip-rfc,photoreal-ruler-and-isp-pipeline,mid360-reflectivity-calibration}.md`。
