# SimMaster 协作入口

新会话依次读本页、[全景架构图](docs/ARCHITECTURE-MAP.md)、[架构硬契约](docs/specs/ARCHITECTURE-CONTRACT.md) 与目标目录 `MODULE.md`，按需查 [排坑手册](docs/specs/LIVE-BUG-DOSSIER.md) / [验收矩阵](docs/specs/E2E-VERIFICATION-MATRIX.md)。上限 5 KB。

## 最高交付铁律

- **真机实测与看图交付**：功能改动须对**实际构建产物**端到端真测并目检截图（含悬停/浮层态，零黑屏/错位/报错）；如实报告未验与异常。
- **静默与清场**：自测须静音（`--mute-audio`）、无头（`--headless=new`；实窗用 `--windowed --no-activate` 置底不抢焦/不动鼠标），仅绑 **`127.0.0.1:0` + 隔离 `tmp/`** 零弹窗；压测先清场，异常/超时必收子进程。
- **对齐**：UI/交互/2027 裁判 1:1 对齐原版与官方端（[REA 规格](docs/specs/OFFICIAL-CLIENT-REA-SPEC.md)）。微调限配色样式，位置/形态/流程差异先确认。
- **极简去 AI 味**：面向玩家文案客观简练，禁堆副标题与啰嗦空态，无功能直隐；禁暴露开发历史、内部代号或否定式纠偏词。
- **举一反三**：容错理解语音。修一处必提炼模式入 [排坑手册](docs/specs/LIVE-BUG-DOSSIER.md) 横扫全仓，合流与发版前按 [验收矩阵](docs/specs/E2E-VERIFICATION-MATRIX.md) 单独复查。
- **工具链按需安装**：按开发职责安装工具链，禁盲目全装；先跑 `setup web`/`doctor`（Web 仅需 Node 22+ 与 pnpm 9+，免下 Electron 与 .NET/C++/Renode/Python），优先仓内 `tools/` 或用户目录隔离，禁污染系统。
- **打包、命名与 Git 红线**：① **完整保留未裁剪便携 Renode**；② **禁压缩 `assets/audio/`**；③ **`ZIP_DEFLATED level 6`**（验 `PK\x03\x04` 与中文空格路径冷启）；④ 渲染器全小写 **`render`/`render.exe`**（语言规范大写 `Render`，UI「光追渲染器」），品牌 `SimMaster`；⑤ **禁 `git add -A`，仅暂存职责内路径；可本地 `git commit`，非 `master` 功能分支完工自测后可自主 `git push` 并跟进确保 GitHub CI 通过；是否建 PR 听用户指令；直推 `master`、合并 PR、打 Tag 及发布一律须经用户明确同意**。

## 工程边界

- `web/`：Vite 6/React 19/TS 5/Zustand 5/Tailwind v4，Three.js WebGPU/WebGL2、Worker `mujoco-js`、2027 裁判、MQTT/Nostr + WebRTC、IndexedDB、触控，产物 `build/web/`。
- `desktop/`：Electron 壳（Win/Linux，预留 macOS），`simmaster://`、禁 EcoQoS、`koffi` 零拷贝 SHM；包内含 `resources/app/icons/`、外设脚本 `resources/runtime/scripts/usbip_attach.py`、`LICENSE` 与 `THIRD-PARTY-LICENSES.md`。
- `backend/`：无头 `.NET 8 SimMaster.Engine`（仅 `127.0.0.1`，**无 mDNS/内嵌局域网 Web 服**；1 kHz MuJoCo HIL + Renode 1.17.1 + OpenOCD + WSL 外设桥），产物 `build/backend/<rid>/`；C++17 光追在 `backend/render/`（`build/render/<rid>/`）。
- `proto/`：唯一 Proto3 契约（握手强校验 `0.13.0`，C#/TS 同源）。右手 Z-up，米，2027 实体 ID。
- `assets/`：共享压缩资产（Meshopt + WebP，无损 `floor-print.png`，音频不压缩，单文件 `≤ 25 MiB`）与 `manifest.json`（SHA-256）。生产源码禁引 `refs/` 或 `experiments/`。
- 根入口 `SimMaster.ps1`/`SimMaster.sh`（`setup`/`doctor`/`build`/`test`/`ci`/`web`/`desktop`/`package`/`clean`）与 `SimSensors.py`；`scripts/` 禁入发布包或被运行时调用。

## 五条维护门禁

1. **禁硬编码业务分支**：由 `EngineCapabilities` 与清单驱动，禁按车型 ID、板型名或 `if (isWeb)` 分叉。
2. **渲染严格抽象**：仅经 `IRenderBackend` 传纯数据 `RenderFrameState`（预留 `wgpu`），禁漏底层对象。
3. **本机降速隔离**：联机时钟以房主为准，本机慢仅降速本车，禁拖慢全场。
4. **单源同更与视图解耦**：`proto/`、WS 与清单双端同更附契约测试；视图仅显示与输入，核心无头可测。
5. **AI 卫生与零历史包袱**：单文件宜 ≤500 行，禁过度防御与静默兜底，随手清死代码；除非特殊说明，绝不考虑历史版本兼容；`MODULE.md <= 40` 行。

## 交付与协作

- **讨论与工单**：讨论期仅分析方案，待用户要求再出工单与提示词。任务与验收以 GitHub Issue/PR Checkbox 为真源（临时进度写 `tmp/session-plan.md` 防压缩遗忘）；PR 打回在原分支追加提交修复；架构变动同步更新 [全景架构图](docs/ARCHITECTURE-MAP.md)，长期反馈入本页。
- **CI 与预览**：本地与云端共用 `scripts/ci-check.mjs`（如 `ci web`）；同仓 PR 改 Web 自动推 CF Pages 短哈希快照并在 PR 评论原地刷新。
- 产物入 `build/`，发布入 `release/dist/`（仅 ZIP+`SHA256SUMS.txt`）与 `release/unpacked/`（保历史，遇锁顺延 `-2`）；`web` 默认 `:8080`（顺延至 8089）。非 Tag 构建名 `SimMaster-YYYYMMDD-HHmm-<sha>-*`，正式 `v*` Tag 直用标签。
