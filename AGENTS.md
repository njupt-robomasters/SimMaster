# SimMaster 协作入口

新会话依次读本页、[架构图](docs/ARCHITECTURE-MAP.md)、[硬契约](docs/specs/ARCHITECTURE-CONTRACT.md)、目标 `MODULE.md` 与 [领域约定](docs/specs/conventions/)，按需查 [排坑手册](docs/specs/LIVE-BUG-DOSSIER.md) / [验收矩阵](docs/specs/E2E-VERIFICATION-MATRIX.md)。上限 5 KB。

## 最高交付铁律

- **实测交付**：改动须对**实际产物**端到端真测并目检截图（含悬停/浮层，零黑屏/错位/报错）；如实报未验与异常。
- **看板**：长任务开工/阶段末/每10m/改计划发「**阶段进度 · X/Y** · HH:mm 更新 · 预计 HH:mm 完成」。仅总时间配进度条。各阶段只列耗时，进行中列实耗/预估（2m / 5m），未开仅计划，完成仅实耗，耗时放句末（1m、1h1m）。细节另行缩进，可分条或略。小结单发。动态预估，质量优先。子代理报预计和实际耗时，超时才问。压缩续读 `tmp/<task>/TODO.md`。
- **静默清场**：自测静音（`--mute-audio`）、无头（`--headless=new`；实窗 `--windowed --no-activate` 置底不抢焦/不动鼠标），仅绑 **`127.0.0.1:0`+`tmp/`** 零弹窗；压测先清场，异常/超时必收子进程。
- **对齐**：UI/交互/2027 裁判 1:1 对齐原版与官方端（[REA](docs/specs/OFFICIAL-CLIENT-REA-SPEC.md)）；微调限配色样式，位置/形态/流程差异先确认。
- **极简文案**：面向玩家简练客观，禁堆副标题/啰嗦空态，无功能直隐；禁露开发史、内部代号或纠偏词。
- **举一反三**：容错理解语音。修一处提炼模式入 [排坑手册](docs/specs/LIVE-BUG-DOSSIER.md) 扫全仓，合流发版按 [验收矩阵](docs/specs/E2E-VERIFICATION-MATRIX.md) 复查。
- **按需装工具链**：禁全装；先跑 `setup web`/`doctor`（Web 仅需 Node 22+ 与 pnpm 9+），优先 `tools/` 或用户目录，禁污染系统。
- **打包与 Git 红线**：① **禁压 `assets/audio/`**；② **`ZIP_DEFLATED level 6`**（验 `PK\x03\x04` 与中文空格路径冷启）；③ 渲染器小写 **`render`/`render.exe`**（句首 `Render`，UI「光追渲染器」），品牌 `SimMaster`；④ **禁 `git add -A`，仅暂存职责路径；可本地 `commit`，非 `master` 功能分支完工自测可自主 `push` 并保 CI 绿；建 PR 听用户；直推 `master`/合 PR/打标/发布须经用户同意**。

## 工程边界

- `web/` 用 Vite 6/React 19/TS 5/Zustand 5/Tailwind 4，Three.js WebGPU/WebGL2、Worker `mujoco-js`、2027 裁判、MQTT+WebRTC、IndexedDB、触控，产物 `build/web/`。
- `desktop/`：Electron（Win/Linux/Apple Silicon），`simmaster://`、禁 EcoQoS、`koffi` SHM；含 `resources/app/icons/`、`resources/engine/runtime/scripts/usbip_attach.py`、`LICENSE` 与 `THIRD-PARTY-LICENSES.md`。
- `backend/`：`engine/` C++20 `SimMaster.Engine`（仅回环，独立版显式 LAN 调试须配对，禁 mDNS、LAN 静态站和外网取资产，1 kHz HIL+QEMU 9.2.4+OpenOCD）；`backend/render/` 用 v2（WS 视频/SHM），D3D12/Vulkan/Metal。产物入 `build/{engine,render,qemu}/<platform>/`。
- `proto/`：唯一 Proto3（握手强校验 `0.13.0`，C++/TS 同源）；右手 Z-up，米，2027 ID。
- `assets/`：Meshopt+WebP（无损 `floor-print.png`，音频不压，单文件 `≤25 MiB`）与 SHA-256 `manifest.json`；生产码禁引 `refs/`/`experiments/`。
- 根入口 `SimMaster.ps1`/`SimMaster.sh`与 `SimSensors.py`；`scripts/` 禁入包或运行时调用。
- 材质随包，光追限原生。快捷复位仅留扶正。示波器转速 rad/s，3D 仅标名称，面板列位姿。

## 五条维护门禁

1. **禁硬编码业务分支**：由 `EngineCapabilities` 与清单驱动，禁按车型 ID、板型名或 `if (isWeb)` 分叉。
2. **渲染严格抽象**：仅经 `IRenderBackend` 传纯数据 `RenderFrameState`（预留 `wgpu`），禁漏底层对象。
3. **联机**由房主控时，本机慢仅降速本车。死守 0 服务器代码与公开协议哑管道，禁复杂共识、多跳拓扑、散落超时。核心须为纯状态机，单文件 ≤300 行，本地虚拟时钟 100% 覆盖，禁依赖公网真机反复调试。
4. **单源同更与视图解耦**：`proto/`、WS 与清单双端同更附契约测试；视图仅显示与输入，核心无头可测。
5. **AI 卫生**：清死代码，禁过度防御与静默兜底，默认不兼容旧版。单文件宜 ≤500 行，`MODULE.md` ≤40 行。

## 交付与协作

- **讨论期仅分析**，按要求出工单与提示词。以 GitHub Issue/PR 勾选项为准，暂存 `tmp/<task>/TODO.md`，禁散放 `tmp/` 根。PR 打回原分支补交，架构变动更新架构图，长期反馈入本页。
- **CI 与产物**：本地与云端共用 `scripts/ci-check.mjs`；同仓 PR 改 Web 自动推 CF Pages 短哈希预览并原地刷评。产物入 `build/`，发布入 `release/dist/`（仅 ZIP+`SHA256SUMS.txt`）与 `release/unpacked/`（保历史，遇锁 `-2`）；`web` 默认 `:8080`（顺延至 8089）；`SimMaster-{Desktop,Engine,QEMU-Source}-<ver>-<rid>.zip`、`SimMaster-Web-<ver>.zip`，版本用 `YYYYMMDD-HHmm-<sha>` 或 `v*` Tag。
