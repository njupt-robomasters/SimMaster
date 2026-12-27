# SimMaster 协作入口

新会话按序读本页、[领域路由](agents/README.md)、[TODO.md](agents/TODO.md)、[协作铁律](agents/shared/workflow.md) 与 [技术契约](agents/shared/contract.md)，再查对应领域 `BRIEF.md` 与 `notes/conventions.md`。入口上限 5 KB。

## 最高交付铁律

- **真机实测与看图交付（最高红线）**：凡功能/UI/渲染/物理/联机/桌面/MCU/外设改动，交付前须对**实际构建产物**端到端真测并目检截图（含悬停/浮层态，零黑屏/错位/报错）；禁凭编译/单测绿宣告可用或谎报未测/异常模块正常。
- **预算与看板**：默认单会话，用户要求加速才评估子智能体。工单先估时长、调用数与平均输入；阶段进度下置顶总时间和总 Token，进行项末附本项用量；两处均列时间与 Token 实耗/预算双进度条（M 保留一位小数）。每 10 分钟及阶段末核算，80% 复核。上下文达 0.10M、阶段结束或审图后落字压缩。先断言再拼图，疑点查原图。反馈入本页。
- **静默、清场与零弹窗**：自动化测试须静音（`--mute-audio`）、无头（`--headless=new`；必用实窗时 `--windowed --no-activate` 置底不抢焦、不动鼠标），仅监听 **`127.0.0.1:0` + 隔离 `tmp/`**，零防火墙弹窗；性能测试先清场，异常/超时必回收子进程。
- **1:1 对齐原版，边界先确认**：永久取代旧版；UI/交互/2027 裁判先 1:1 对齐原版与官方端；“可微调”仅限轻微配色样式，改位置/形态/流程先确认；REA 差异先拍板。
- **极简去 AI 味**：面向玩家文案客观简练，禁堆副标题与啰嗦空态，无功能直隐；禁暴露开发历史、内部代号或否定式纠偏词。
- **举一反三**：容错理解语音。修一处必提炼模式入 `LIVE-BUG-DOSSIER.md` 横扫全仓，合流与发版前按 `E2E-VERIFICATION-MATRIX.md` 单独复查。
- **打包、命名与 Git 红线**：① **完整保留未裁剪便携 Renode**；② **禁压缩 `assets/audio/`**；③ 包用 **`ZIP_DEFLATED level 6`**（验 `PK\x03\x04` 与中文空格路径冷启）；④ 渲染器默认全小写 **`render` / `render.exe`**（仅语言规范大写用 `Render`，UI 称「光追渲染器」），品牌 `SimMaster`；⑤ **禁 `git add -A`，仅暂存职责内路径；允许自主本地 `git commit`，但 `git push`、`git tag`、推送 Tag 及发布必须经用户同意**。

## 工程边界

- `web/`：统一前端（Vite 6 + React 19 + TS 5 + Zustand 5 + Tailwind v4 + Three.js WebGPU/WebGL2 + Worker `mujoco-js` + 2027 裁判 + 直连 MQTT Trickle-ICE WebRTC + IndexedDB + 手游触控），产物 `build/web/`。
- `desktop/`：Electron 壳（Win/Linux，预留 macOS），`simmaster://`、禁用 EcoQoS、`koffi` 零拷贝 SHM；包内图标 `resources/app/icons/`、外设脚本 `resources/runtime/scripts/usbip_attach.py`、根目录 `LICENSE` + `THIRD-PARTY-LICENSES.md`。
- `backend/`：极薄无头 `.NET 8 SimMaster.Engine`（仅 `127.0.0.1` 回环，**无 mDNS / 无内嵌局域网 Web 服**；单车 1 kHz MuJoCo HIL + 完整 Renode 1.17.1 + OpenOCD + WSL 算法桥），产物 `build/backend/<rid>/`；C++17 光追渲染器在 `backend/render/`（`build/render/<rid>/`）。
- `proto/`：唯一 Proto3 契约（握手强校验 `0.13.0`，C#/TS 同源）。右手 Z-up，米，2027 实体 ID。
- `assets/`：共享压缩资产（Meshopt + WebP，无损 `floor-print.png`，音频不压缩，单文件 `≤ 25 MiB`）与 `manifest.json`（SHA-256）。生产源码禁引 `refs/` 或 `experiments/`。
- 根目录 `SimMaster.ps1` / `SimMaster.sh`（无参编号菜单，编排 `build`/`web`/`desktop`/`test`/`ci`/`package`/`clean`）与 `SimSensors.py`。`scripts/` 禁入发布包或被运行时调用。

## 五条维护门禁

1. **禁硬编码业务分支**：由 `EngineCapabilities` 与清单驱动，禁按车型 ID、板型名或 `if (isWeb)` 分叉。
2. **渲染严格抽象**：仅经 `IRenderBackend` 传纯数据 `RenderFrameState`（预留 `wgpu`），禁漏底层对象。
3. **本机降速隔离**：联机时钟以房主为准，本机慢仅降速本车，禁拖慢全场。
4. **单源同更与视图解耦**：`proto/`、WS 与清单双端同更附契约测试；视图仅显示与输入，核心无头可测。
5. **AI 卫生与反过度防御**：单文件宜 ≤500 行，禁过度防御与静默兜底，随手清死代码；`MODULE.md <= 40` 行。

## 交付与协作

- 活清单：[agents/TODO.md](agents/TODO.md)；归档见 [REPORT.md](agents/REPORT.md) 与各领域 `archive/`；远期规划见 [future/BRIEF.md](agents/future/BRIEF.md)。
- 产物统一 `build/`；发布区对称 2 目录：`release/dist/`（纯净 `*.zip` + `SHA256SUMS.txt`）与 `release/unpacked/`（`SimMaster-<ver>-{web,<rid>}/` 保历史、遇锁顺延 `-2`）。`SimMaster web` 默认 `:8080`（顺延 `8081..8089`）。
- 非 Tag 构建名 `SimMaster-YYYYMMDD-HHmm-<sha>-*`，正式 `v*` Tag 直用标签；本地按里程碑提交，推送与打 Tag 须授权。
