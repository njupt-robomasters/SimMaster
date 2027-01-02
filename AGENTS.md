# SimMaster 协作入口

依次读本页、[架构图](docs/ARCHITECTURE-MAP.md)、[硬契约](docs/specs/ARCHITECTURE-CONTRACT.md)、目标 `MODULE.md`、[领域约定](docs/conventions/)，按需查[排坑](docs/specs/LIVE-BUG-DOSSIER.md)/[验收](docs/specs/E2E-VERIFICATION-MATRIX.md)。上限 5 KB。

## 最高交付铁律

- **实测**：成品端到端真测，目检含悬停/浮层截图，零黑屏/错位/报错，如实报未验与异常。
- **看板**：开工/阶段末/每10m/改计划发「**阶段进度 · X/Y** · HH:mm 更新 · 预计 HH:mm 完成」，仅总时间配进度条；阶段末列耗时（计划→2m/5m→实耗，1m/1h1m），可简述，小结单发；按余量调估，禁凑时；子代理报估/实耗，超时才问，压缩续读 `tmp/<task>/TODO.md`。
- **静默清场**：自测静音 `--mute-audio`、无头 `--headless=new`（实窗 `--windowed --no-activate` 置底不抢焦/鼠标），仅绑 **`127.0.0.1:0`+`tmp/`** 零弹窗；压测先清场，异常/超时必收子进程。
- **对齐**：UI/交互/2027 裁判 1:1 对齐原版与官方端（[REA](docs/specs/OFFICIAL-CLIENT-REA-SPEC.md)）；微调限配色样式，位置/形态/流程差异先确认。
- **文案**：简练客观，禁堆副标题/啰嗦空态，无功能直隐，禁露开发史/内部代号/纠偏词。
- **举一反三**：容错理解语音，修复模式入排坑手册并扫全仓，合流发版按验收矩阵复查。
- **工具链**：禁全装，先跑 `setup web`/`doctor`（Web 仅需 Node 22+/pnpm 9+），优先 `tools/` 或用户目录，禁污染系统。
- **打包与 Git**：① **禁压 `assets/audio/`**；② **`ZIP_DEFLATED level 6`**（验 `PK\x03\x04` 及中文空格路径冷启）；③ 渲染器小写 **`render`/`render.exe`**（句首 `Render`，UI「光追渲染器」），品牌 `SimMaster`；④ **禁 `git add -A`，仅暂存职责路径；可本地 `commit`，非 `master` 功能分支自测后可 `push` 保 CI 绿；建 PR 听用户；直推 `master`/合 PR/打标/发布须经用户同意**。

## 工程边界

- `web/`：Vite 6/React 19/TS 5/Zustand 5/Tailwind 4，Three.js WebGPU/WebGL2、Worker `mujoco-js`、2027 裁判、MQTT+WebRTC、IndexedDB、触控，产物 `build/web/`。
- `desktop/`：Electron（Win/Linux/Apple Silicon）、`simmaster://`、禁 EcoQoS、`koffi` SHM，含 `resources/app/icons/`、`LICENSE`、`THIRD-PARTY-LICENSES.md`。
- `backend/`：`engine/` C++20 `SimMaster.Engine`（默认回环，独立版显式 LAN 须配对，禁 mDNS/LAN 静态站/外网取资产，1 kHz HIL+QEMU 9.2.4，解耦外部 `openocd_proxy`）；`render/` v2（WS 视频/SHM）用 D3D12/Vulkan/Metal；`qemu/` 编 `qemu(.exe)`；产物 `build/<platform>/{engine,openocd_proxy,render,qemu}/`。
- `proto/`：唯一 Proto3（握手强校验构建版本，C++/TS 同源）；右手 Z-up，米，2027 ID。
- `assets/`：Meshopt+WebP（无损 `floor-print.png`，音频不压，单文件 `≤25 MiB`）与 SHA-256 `manifest.json`；生产码禁引 `refs/`/`experiments/`。
- 根入口 `SimMaster.ps1`/`SimMaster.sh`；外设自检 `SimMaster.Engine doctor`；应用禁带/调 Python 与仓库 `scripts/`。
- 全向轮/麦轮保留独立滚子刚体、铰链和接触（过洞车 64 颗），禁用各向异性摩擦柱轮替代。
- 材质随包，光追限原生；快捷复位仅扶正；示波器转速 rad/s，3D 仅标名，面板列位姿。
- **时间域**：仅 MCU/QEMU 本车物理与串口可慢放（串口按 RTF 降频），雷达/IMU/相机等须实时；跨域仅最新快照/双槽覆写，禁队列、漂移、积压与撕裂。

## 五条维护门禁

1. **清单驱动**：用 `EngineCapabilities` 与清单，禁按车型 ID/板型名/`if (isWeb)` 分叉。
2. **渲染抽象**：仅经 `IRenderBackend` 传纯数据 `RenderFrameState`（预留 `wgpu`），禁漏底层对象。
3. **联机**：房主控时，本机慢仅降速本车；0 服务端代码+公开协议哑管道，禁复杂共识/多跳/散落超时；核心纯状态机≤300 行、本地虚拟时钟 100% 覆盖，禁靠公网真机调试。
4. **单源与解耦**：`proto/`/WS/清单双端同更附契约测试；视图仅显与输入、核心无头可测；车体独立，`robots/<id>/local/` 可选，联机禁传扩展/ZIP。
5. **AI 卫生**：清死代码，禁过度防御/静默兜底，默认不兼容旧版；单文件宜≤500 行，`MODULE.md`≤40 行。

## 交付与协作

- **讨论期仅分析**，按需出工单/提示词；按 Issue/PR 勾选暂存 `tmp/<task>/TODO.md`，禁散放 `tmp/` 根；PR 打回原分支补交，架构变动更架构图，长期反馈入本页。
- **CI/产物**：共用 `scripts/ci-check.mjs`，同仓 PR 改 Web 推 CF Pages 预览并刷评；`build/` 构建，`release/dist/` 仅 ZIP+`SHA256SUMS.txt`，`release/unpacked/` 保历史、遇锁 `-2`；`web` `:8080..8089`；`SimMaster-{Desktop,Engine}-<ver>-<rid>.zip`、`SimMaster-QEMU-Source-<sourceHash8>.zip`（独立 `qemu-sources`）、`SimMaster-Web-<ver>.zip`，版本 `<sha>[-dirty]`/`v*`。
