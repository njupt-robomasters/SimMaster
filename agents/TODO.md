# SimMaster-Web 总进度看板（持续自动推进 · 按验收优先级排期）

> **更新于**：2026-12-26 04:15 CST ｜ **常驻体验服**：`http://localhost:18080`（局域网 `http://192.168.6.241:18080`，服务 `tmp/preview/web/`）
> **本地离线桌面端**：`release/builds/SimMaster-<ver>-win-x64/SimMaster.exe`（每版独立目录防文件锁，最新路径写入 `release/LATEST-WIN-X64.txt`）
> **验收推进顺序**（对齐体验顺序，一环验完立刻推进下一环不停顿）：
> **① Web 渲染/启动加载/1:1 UI** → **② 机器人运动/网页自瞄实测** → **③ 2027 裁判与 5 道具全交互** → **④ 后端减重/单车 HIL/桌面端 `release/` 交付** → **⑤ 代码可维护性大重构（拆分超大文件、清理过度防御与死代码）**

## 总进度总览

```text
总体持续推进进度  [███████████████████░]  96%  （R1-R4 / L1 / U1-U2 / E1-E4 / REF-AUDIT / NET-QA / MOBILE-QA 全部落盘，275/275 单测绿灯！）
├─ ① Web 渲染锐度、无损地贴、5道具标定与 1:1 UI   [████████████████████] 100%  ✅ 4x MSAA + 5-tap RCAS (75.8 FPS) + 无损 floor-print.png + 零闪烁待机能量机关 + 全高右上弹窗 + 真实 30/60/120 帧率锁
├─ ② 机器人全运动 & 网页自瞄实测                  [████████████████████] 100%  ✅ 20/20 无头实测全通 + 1ms 弹道前向预测火控门控 + 车型能力自适应（轮腿跳/哨兵折叠）
├─ ③ 2027 裁判系统拆分与 5 道具全交互             [████████████████████] 100%  ✅ 3226 行单文件拆为 8 模块 + 48/48 对抗单测 + WebRTC 换房主安全加固 (53/53) + 手游 4 指触控 (11/11)
├─ ④ 后端大减重、单车 HIL 对拍与 release/ 打包     [███████████████████░]  95%  🔄 已减重 15,800 行 & 跨端对拍误差 0.004mm / 0.367mm；正在提交 v0.13.1、热更 :18080、打包首版 SimMaster.exe 并做动静全验
└─ ⑤ AI 可维护性拆分与去防御膨胀波次              [██░░░░░░░░░░░░░░░░░░]  10%  ⏳ 待 v0.13.1 上线与动静态胶片验收后立刻并行拆分 7 个千行大文件与清理 223 个零引用词条
```

## 当前批次流水线

| 阶段 | 状态 | 内容 |
|---|---|---|
| **Milestone Commit & Tag (`v0.13.1`)** | 🔄 进行中 | 汇总 284 文件改动做干净本地提交与标签，消除 `-dirty` 后缀 |
| **Web 热更 (`:18080`)** | ⏳ 紧随其后 | `pnpm run web:build` + `node scripts/publish-preview.mjs` 原子更新 `tmp/preview/web/` |
| **桌面端防锁发布 (`release/builds/`)** | ⏳ 紧随其后 | `node scripts/package-desktop.mjs --rid win-x64` 输出版本化 `SimMaster.exe` + 双 ZIP + `SHA256SUMS.txt` |
| **动静态全量实测 (`--headless=new`)** | ⏳ 紧随其后 | `verify-e2e.mjs` + 21 视图静态图 + 5 组动态时间轴胶片（冷启动/F5进度条/切图/30FPS限帧/运动） |
| **AI 可维护性大拆分波次** | ⏳ 验收后自动启动 | 按 `agents/review/AI-MAINTAINABILITY-AUDIT.md` 并行拆分 `TopScoreboardBar` / `SettingsOverlay` / `SimMasterRuntime` / `ArenaViewport` / `InputAdapter` / `HudConsole` / `PowerRuneAndSupplyOverlays` |

## 近期已完成关键里程碑摘要
- **渲染与加载 (`R3 + R4 + L1`)**：修掉 Three.js `0.175.0` `SMAANode/RTTNode` 分辨率锁死模糊缺陷，实装 `DrawingBufferGradeNode` + `4× MSAA` + `5-tap RCAS (0.26)` + 紧致 Bloom（75.8 FPS）；保留无损 `floor-print.png` 消除 205,276 像素红斑；全并发离屏装配后同帧原子显现 + F5 0ms 非阻塞底部进度条与 300ms 渐显；待机能量机关与科技核心 100% 灭灯。
- **UI 极致精简与 1:1 对齐 (`U1 + U2`)**：接入 Git Tag/Hash(`-dirty`) 构建版本；一键展开系统设置、精简 ESC 菜单、纯硬件外观 VT13 遥控器并仅在单片机模式底栏提供；右上画质/仿真浮层动态撑满视口至底栏上方、真实 `30/60/120` 帧率门控生效、显卡偏好收纳至「画质细节」；主菜单尾部「清空缓存」二次确认并硬性隔离保护用户私钥与 12 位数字 UID；资产检查器升级为真实相对目录树。
- **身份与物理防静默 (`E4`)**：标准 3 行 PKCS#8 PEM 私钥备份与导入（兼容旧 `SMID-1` 静默迁移）、12 位分组纯数字 UID；生产态 `mujoco-js` WASM 失败显式报错不静默降级。
- **后端大减重与 1 kHz HIL 实测定案 (`E2 + E3`)**：净删 ~15,800 行非 HIL 死代码（删 `GameSim`/`Referee`/`Net`/`desktop/native/` 等）；保留单车原生 MuJoCo 3.17.0 进程内 HIL 与 Renode 1 kHz 锁步，跨端物理对拍稳态误差 `0.004 mm` / 固定力矩脉冲误差 `0.367 mm`；`SimMaster.Sensors` 完全解耦 `Physics`；Electron 注入禁用 Win11 EcoQoS 开关；桌面发布升级为版本化防文件锁目录 `release/builds/`。
- **裁判/联机/触控对抗加固 (`REF-AUDIT + NET-QA + MOBILE-QA`)**：裁判 3,226 行拆 8 模块并补齐 `willBallisticShotHit` 火控门控；WebRTC 换房主补齐签名预言机/伪造宣称/同代脑裂/乱序回滚防护；手游 4 指 `pointerId` 隔离与 3 套预设布局编辑器全通。
- **规范、文档与远期预研 (`D1 + A-REV + PRE-RES`)**：24/24 `MODULE.md`（≤20 行）、`README.md`、3 篇指南、`agents/PRODUCT-DECISIONS.md`、`AGENTS.md` 门禁 5、`agents/review/AI-MAINTAINABILITY-AUDIT.md` 及 2 份零侵入远期 RFC 落盘。
