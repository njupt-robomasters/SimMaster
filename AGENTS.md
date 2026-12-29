# SimMaster 协作入口

新会话依次读本页、[架构图](docs/ARCHITECTURE-MAP.md)、[硬契约](docs/specs/ARCHITECTURE-CONTRACT.md)、目标 `MODULE.md` 与 [领域约定](docs/specs/conventions/)，按需查 [排坑手册](docs/specs/LIVE-BUG-DOSSIER.md) / [验收矩阵](docs/specs/E2E-VERIFICATION-MATRIX.md)。上限 5 KB。

## 最高交付铁律

- **实测交付**：改动须对**实际产物**端到端真测并目检截图（含悬停/浮层，零黑屏/错位/报错）；如实报未验与异常。
- **看板**：长任务开工/阶段末/每10m/改计划发「**阶段进度 · X/Y** · HH:mm 更新 · 预计 HH:mm 完成」。仅总时间、总 Token 分行配条。每步列 Token、耗时，实耗/预估（0.1M / 0.2M · 2m / 5m），未开仅计划，完成仅实耗。Token 取 0.1M，耗时句末（1m、1h1m）。细节另行缩进，可分条或略。小结单发。动态预估，质量优先。子代理报预估/实耗，超时才问。压缩续读 `tmp/<task>/TODO.md`。
- **静默清场**：自测静音（`--mute-audio`）、无头（`--headless=new`；实窗 `--windowed --no-activate` 置底不抢焦/不动鼠标），仅绑 **`127.0.0.1:0`+`tmp/`** 零弹窗；压测先清场，异常/超时必收子进程。
- **对齐**：UI/交互/2027 裁判 1:1 对齐原版与官方端（[REA](docs/specs/OFFICIAL-CLIENT-REA-SPEC.md)）；微调限配色样式，位置/形态/流程差异先确认。
- **极简文案**：面向玩家简练客观，禁堆副标题/啰嗦空态，无功能直隐；禁露开发史、内部代号或纠偏词。
- **举一反三**：容错理解语音。修一处提炼模式入 [排坑手册](docs/specs/LIVE-BUG-DOSSIER.md) 扫全仓，合流发版按 [验收矩阵](docs/specs/E2E-VERIFICATION-MATRIX.md) 复查。
- **按需装工具链**：按职责装工具链，禁全装；先跑 `setup web`/`doctor`（Web 仅需 Node 22+ 与 pnpm 9+，免 Electron/.NET/C++/Renode/Python），优先 `tools/` 或用户目录，禁污染系统。
- **打包与 Git 红线**：① **保留完整便携 Renode**；② **禁压 `assets/audio/`**；③ **`ZIP_DEFLATED level 6`**（验 `PK\x03\x04` 与中文空格路径冷启）；④ 渲染器小写 **`render`/`render.exe`**（句首 `Render`，UI「光追渲染器」），品牌 `SimMaster`；⑤ **禁 `git add -A`，仅暂存职责路径；可本地 `commit`，非 `master` 功能分支完工自测可自主 `push` 并保 CI 绿；建 PR 听用户；直推 `master`/合 PR/打标/发布须经用户同意**。

## 工程边界

- `web/`：Vite 6/React 19/TS 5/Zustand 5/Tailwind v4，Three.js WebGPU/WebGL2、Worker `mujoco-js`、2027 裁判、MQTT/Nostr+WebRTC、IndexedDB、触控，产物 `build/web/`。
- `desktop/`：Electron（Win/Linux，预留 macOS），`simmaster://`、禁 EcoQoS、`koffi` SHM；含 `resources/app/icons/`、`resources/runtime/scripts/usbip_attach.py`、`LICENSE` 与 `THIRD-PARTY-LICENSES.md`。
- `backend/`：无头 `.NET 8 SimMaster.Engine`（默认仅 `127.0.0.1`；独立版仅显式 LAN 调试可跨机，须配对，禁 mDNS 与局域网静态站；1 kHz MuJoCo HIL+Renode 1.17.1+OpenOCD+WSL 桥），产物 `build/backend/<rid>/`；C++17 光追 `backend/render/`（`build/render/<rid>/`）。
- `proto/`：唯一 Proto3（握手强校验 `0.13.0`，C#/TS 同源）；右手 Z-up，米，2027 ID。
- `assets/`：Meshopt+WebP（无损 `floor-print.png`，音频不压，单文件 `≤25 MiB`）与 SHA-256 `manifest.json`；生产码禁引 `refs/`/`experiments/`。
- 根入口 `SimMaster.ps1`/`SimMaster.sh`（`setup`/`doctor`/`build`/`test`/`ci`/`web`/`desktop`/`package`/`clean`）与 `SimSensors.py`；`scripts/` 禁入包或运行时调用。

## 五条维护门禁

1. **禁硬编码业务分支**：由 `EngineCapabilities` 与清单驱动，禁按车型 ID、板型名或 `if (isWeb)` 分叉。
2. **渲染严格抽象**：仅经 `IRenderBackend` 传纯数据 `RenderFrameState`（预留 `wgpu`），禁漏底层对象。
3. **本机降速隔离**：联机时钟以房主为准，本机慢仅降速本车，禁拖慢全场。
4. **单源同更与视图解耦**：`proto/`、WS 与清单双端同更附契约测试；视图仅显示与输入，核心无头可测。
5. **AI 卫生与零历史包袱**：单文件宜 ≤500 行，禁过度防御与静默兜底，随手清死代码；除非特殊说明，绝不考虑历史版本兼容；`MODULE.md <= 40` 行。

## 交付与协作

- **讨论与工单**：讨论期仅分析，待要求再出工单与提示词。任务以 GitHub Issue/PR Checkbox 为真源（会话暂存 `tmp/<task>/TODO.md`，禁散放 `tmp/` 根）；PR 打回原分支补交；架构变动更新 [架构图](docs/ARCHITECTURE-MAP.md)，长期反馈入本页。
- **CI 与产物**：本地与云端共用 `scripts/ci-check.mjs`（如 `ci web`）；同仓 PR 改 Web 自动推 CF Pages 短哈希预览并原地刷评。产物入 `build/`，发布入 `release/dist/`（仅 ZIP+`SHA256SUMS.txt`）与 `release/unpacked/`（保历史，遇锁 `-2`）；`web` 默认 `:8080`（顺延至 8089）；非 Tag 名 `SimMaster-YYYYMMDD-HHmm-<sha>-*`，`v*` Tag 直用。
