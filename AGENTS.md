# SimMaster 协作入口

读本页、[架构](docs/ARCHITECTURE-MAP.md)、[契约](docs/specs/ARCHITECTURE-CONTRACT.md)、`MODULE.md`、[约定](docs/conventions/)，按需查[排坑](docs/specs/LIVE-BUG-DOSSIER.md)/[验收](docs/specs/E2E-VERIFICATION-MATRIX.md)。≤5 KB。

## 交付铁律

- **性能/安全**：性能/帧率/占用第一；安全循开源常规，**伤性能/增占用/大改须先征同意**。
- **实测/跨平台**：端到端真测并目检悬停/浮层，零黑屏/错位/报错，如实报未验；**硬件驱动（Metal 光追/VA-API）无真机禁盲写**，先回退建 Issue。
- **看板**：开工/阶段末/每10m/改计划发「**阶段进度 · X/Y** · HH:mm 更新 · 预计 HH:mm 完成」（总时间条）；阶段末列耗时（计划→2m/5m→实耗），小结单发；按余量调估禁凑时；子代理报估/实耗，超时才问。
- **静默清场**：`--mute-audio`、`--headless=new`（实窗 `--windowed --no-activate` 不抢焦），仅绑 `127.0.0.1:0`+`tmp/` 零弹窗；压测先清场，异常/超时收子进程。
- **对齐/音频/i18n**：UI/交互/2027 裁判对齐 2026 官方端（[REA](docs/specs/OFFICIAL-CLIENT-REA-SPEC.md)），微调限配色样式，位置/形态/流程先确认；唯一开关「辅助信息增强」（默认开，观众常开，入座含房主严守）；除机甲之心禁增官方外音效；全端 `zh-CN`/`en-US`。
- **文案/排坑/工具**：简练客观，禁副标题/空态/开发史/代号/纠偏词，无功能直隐；容错语音，修复入排坑扫全仓，发版按验收复查；禁全装，先 `setup web`/`doctor`（Node 22+/pnpm 9+），优先 `tools/`。
- **打包/Git**：①禁压 `assets/audio/`；②`ZIP_DEFLATED level 6`（验 `PK\x03\x04` 及中文空格冷启）；③渲染器 `render`/`render.exe`（句首 `Render`，UI 光追渲染器），品牌 `SimMaster`；④**禁 `git add -A`，仅暂存职责路径；可本地 `commit`，非 `master` 自测可 `push`；建 PR 听用户；直推 `master`/合 PR/打标/发布须同意**。

## 工程边界

- `web/`：Vite 6/React 19/TS 5/Zustand 5/Tailwind 4，WebGPU/WebGL2/`mujoco-js`/2027 裁判/MQTT+WebRTC/IndexedDB/触控→`build/web/`。
- `desktop/`：Electron（Win/Linux/macOS arm64）、`simmaster://`、禁 EcoQoS、`koffi` SHM，含图标许可。
- `backend/`：`engine/` C++20 `SimMaster.Engine`（默认回环，LAN 须配对，禁 mDNS/静态站/外网取资产，1 kHz HIL+QEMU 9.2.4，解耦 `openocd_proxy`）；`render/` v2（WS/SHM）D3D12/Vulkan/Metal；`qemu/` 编 `qemu(.exe)`→`build/<rid>/{engine,openocd_proxy,render,qemu}/`。
- `proto/`：唯一 Proto3（握手验版，C++/TS 同源）；右手 Z-up，米，2027 ID。
- `assets/`：Meshopt+WebP（无损 `floor-print.png`，音频不压，`≤25 MiB`）+SHA-256 `manifest.json`；**未进原型放 `experiments/` 并在 `docs/rfcs/` 追踪，禁留生产树与默认清单/材质**，生产禁引 `refs/`/`experiments/`；海康占位与 `EmberProbe` 隔离保留并兼容通用工具。
- 入口 `SimMaster.{ps1,sh}`；`SimMaster.Engine doctor`；禁带/调 Python 与 `scripts/`；全向/麦轮留滚子接触（64 颗）；材质随包，光追限原生；复位仅扶正；示波器 rad/s，3D 仅标名。
- **时间域**：仅 MCU/QEMU 本车物理与串口可慢放（按 RTF 降频），雷达/IMU/相机实时；跨域仅最新快照/双槽，禁队列/漂移/积压/撕裂。

## 维护门禁

1. **清单驱动**：用 `EngineCapabilities` 与清单，禁车型/板型/`if (isWeb)` 分叉。
2. **渲染抽象**：经 `IRenderBackend` 传 `RenderFrameState`（留 `wgpu`），禁漏底层对象。
3. **联机**：房主控时，本机慢仅降本车；0 服务端+哑管道，禁共识/多跳/散落超时；状态机≤300 行、虚拟时钟全覆盖，禁公网调试。
4. **单源解耦**：`proto/`/WS/清单双端同更附契约测试；视图仅显/输、核心无头可测；车体独立，`local/` 可选，联机禁传扩展/ZIP。
5. **零兼容/卫生**：**零向后兼容**（禁旧 schema/别名/双轨），更新清唯一 Ed25519 身份库外本地数据（护同版多标签 `onblocked`）；清死代码、禁静默兜底；单文件宜≤500 行、`MODULE.md`≤40 行，**禁拼行或切碎造环**。

## 交付协作

- **讨论期仅分析**，按需出工单/提示词。新任务必建 `tmp/<task>/`，用其中的 `TODO.md` 按 Issue/PR 或需求列待办。变更、阶段末、压缩前更新，恢复先读。临时文件同目录。PR 打回原分支补交，架构变动更架构图，长期反馈入本页。
- **CI/产物**：`scripts/ci-check.mjs`，PR 改 Web 推 CF Pages 预览刷评；`build/`、`release/{dist,unpacked}/`（dist 仅 ZIP+`SHA256SUMS.txt`，unpacked 遇锁 `-2`）；`web` `:8080..8089`；`SimMaster-{Desktop,Engine}-<ver>-<rid>.zip`、`SimMaster-QEMU-Source-<hash8>.zip`、`SimMaster-Web-<ver>.zip`，`<sha>[-dirty]`/`v*`。
