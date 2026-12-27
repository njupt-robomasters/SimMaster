# SimMaster 活跃待办清单（TODO）

> **导航**：全局铁律与发版红线已下沉至 [AGENTS.md](../AGENTS.md) 与 [协作与验证铁律](shared/workflow.md)；技术契约见 [contract.md](shared/contract.md)；领域约定见各域 `notes/conventions.md`；已完成历史全部归档至各领域 `archive/` 与 [REPORT.md](REPORT.md)。  
> **本清单仅保留当前真正未闭环事项**（三态：`🔄 进行中` ｜ `❓ 待确认` ｜ `⏳ 待完成`）。

---

## 一、当前版本基线

- **版本基线**：`0.1.0` 主线（预发布 `v0.1.0-alpha.4`、`v0.1.0-alpha.5` 均已全绿通过云端 CI + GitHub Pre-release + Cloudflare Pages `https://preview.simmaster.pages.dev/`；当前预发布 `v0.1.0-alpha.6`，本地验收包 `8bfe733`；CI 与 Release 已拆分为 `.github/workflows/ci.yml` 和 `.github/workflows/release.yml`）。
- **已完成归档**：Wave 1–7D、`WT-1..WT-92` 及 `pvision` `PV-W1..W5`（RTX 3060 CUDA 加速 + 5 路清理重构）均见 [REPORT.md](REPORT.md) 与下方各领域档案。

---

## 二、待实测与待确认项

- [🔄 进行中] **SEAT-VEHICLE**：P 面板、运行命令、单机与联机、恢复登录读取目标席位车型，主动换车才写入该席位，复核过洞、轮腿、自定义 ZIP 与输入能力。
- [🔄 进行中] **SEAT-AERIAL**：6/106 计分卡保留，禁登录、恢复、强制上线，按赛场统一校验，复核房主与成员。
- [🔄 进行中] **COMBAT-SINGLE-SHOT**：17 mm 去掉尾随补发，复测短按、亚帧、长按、高弹频、右键自瞄与 42 mm 半自动。

- [🔄 进行中] **光追并发复核**：蓝 3 复验同时跑 CUDA 推理测得视口 46.53、相机 30 FPS，核查默认视角、频率和负载。

- [🔄 进行中] **MP-7 双 NAT3 跨网**：模拟双 NAT3 仅 srflx、回环 TURN-TCP 与三进程 Chrome 24 通道已验。预览站 `/api/turn-credentials` 返回 HTTP 503 `TURN_NOT_CONFIGURED`。待配置预览站 TURN 后，以两台不同运营商网络的机器互换房主，分别记录直连和强制中继的候选对、首发与恢复结果。
- [⏳ 待完成] **外设出厂路径**：解压包引擎经隔离回环接入 WSL vhci 复挂已验。待用随包反向挂载脚本完成默认启动路径复测。
- **范围约定**：移动端适配另期处理，`4542c80` 已回到 `95eddcd` 的触控基线。
- [⏳ 待完成] **外部 `pvision` 仓库（`E:\rm\code\potential\pvision`）工作区提交**：
  - 本轮已完成 `PV-W1 ~ PV-W5`（RTX 3060 ONNX Runtime 1.32 CUDA EP + 深大 `szu_v8n.onnx` + 保留 OpenVINO 回落 + 全部 C++/Web Bug 修复与清理，`ctest 8/8 PASS`），当前改动留在工作区待用户实测确认后提交。

---

## 三、正式 `v0.1.0` 发布就绪检查清单（⏳ 待完成 / 待实测）

- [⏳ 待完成] **双机真实公网跨网联机验收**：使用 `https://preview.simmaster.pages.dev/` 验证跨网直连/TURN、3 端开火权威与无双发弹丸、断线重连与房主迁移。
- [⏳ 待完成] **Livox Viewer 2 官方上位机实测**：本机未安装 Livox Viewer 2（协议与 `SimSensors.py lidar check` + `0x0000` 广播发现已通过，零防火墙弹窗），待在装有官方上位机的电脑实测 `SIM360_0001` 点云显示。
- [⏳ 待完成] **Linux (`linux-x64`) 实机端到端验收**：验证 `SimMaster-*-linux-x64.zip` 权限位（`0o100755`）、Vulkan `render` 光追、Renode 1.17.1 与原生 Linux USB/IP。
- [⏳ 待完成] **正式版 `v0.1.0` Tag 发布授权**：待上述全部验收无回归后，经用户明确授权再打正式 `v0.1.0` Tag（自动推送生产分支 `simmaster.org` 与正式 Release）。

---

## 四、远期演进索引（不占活跃待办，见 [agents/future/BRIEF.md](future/BRIEF.md)）

| 远期方向 | 说明 | 文档 |
|---|---|---|
| **架构演进路线（审查官 #9 备忘）** | 单一权威 `ISimulationRuntime`、统一 `proto/` 代码生成、声明式 `PeripheralRegistry`、版本锁 MuJoCo + `<site name="muzzle"/>`、`latest.json` 增量更新 | 见本轮审查摘要与后续 RFC |
| **合成视觉数据集采集管线** | 基于 `render` RPC 采集工业相机无损帧 + 装甲板 2D/3D/深度/分割自动真值 + YOLO/COCO 导出 | [synthetic-cv-dataset-pipeline.md](future/notes/synthetic-cv-dataset-pipeline.md) |
| **去中心化多跳覆盖网二期合入** | 动态扩容内环骨干 + 外环只读观众分发树 + 三段式断链降级 | [overlay-mesh-routing-rfc.md](future/notes/overlay-mesh-routing-rfc.md) |
| **弹丸万弹同步与地面交互** | 按需全量快照、平滑滚动收敛、车轮碾压踢弹与踩弹动态降摩擦打滑 | [projectile-sync-and-tire-slip-rfc.md](future/notes/projectile-sync-and-tire-slip-rfc.md) |
| **实拍画质尺子与实时 ISP** | 真实赛场照片量化尺子、图传/海康低曝光 ISP 后期与盲测闭环 | [photoreal-ruler-and-isp-pipeline.md](future/notes/photoreal-ruler-and-isp-pipeline.md) |
| **MID-360 905 nm 实测校准** | 物理近红外反射模型、真机实测点云标定与 GPU 射线演进 | [mid360-reflectivity-calibration.md](future/notes/mid360-reflectivity-calibration.md) |
| **移动端 PWA & Capacitor APP** | 标准 `/manifest.webmanifest` PWA、移动端低内存画质档与 Capacitor 打包 | [mobile-pwa-and-app-packaging.md](future/notes/mobile-pwa-and-app-packaging.md) |
| **MCU `__WFI()` 提速与 QEMU 备选** | `rmpp` 休眠提速 + 真板 Timer 时基防踩坑；未来高并发 QEMU 备选核 | [rmpp-wfi-speedup.md](future/notes/rmpp-wfi-speedup.md) |
| **赛事转播与仪式体验** | 赛后自动高光、AI 导播/数字人解说与实时颁奖典礼 | [broadcast-ceremony.md](future/notes/broadcast-ceremony.md) |
| **开放生态扩展** | 多体育馆包、macOS 适配、飞镖/无人机、车包 JS 沙箱 | [roadmap.md](future/notes/roadmap.md) |

---

## 五、历史归档索引

| 领域 | 领域约定真源 | 已完工历史归档 |
|---|---|---|
| **渲染（render）** | [render/notes/conventions.md](render/notes/conventions.md) | [2026-12-migration-and-rt-polish.md](render/archive/2026-12-migration-and-rt-polish.md) |
| **物理 / 裁判 / 资产音频** | [physics/notes/conventions.md](physics/notes/conventions.md) | [2026-12-sim-referee-and-audio-parity.md](physics/archive/2026-12-sim-referee-and-audio-parity.md) |
| **HUD 与界面** | [hud/notes/conventions.md](hud/notes/conventions.md) | [2026-12-hud-parity-and-ui-polish.md](hud/archive/2026-12-hud-parity-and-ui-polish.md) |
| **联机与身份** | [net/notes/conventions.md](net/notes/conventions.md) | [2026-12-multiplayer-webrtc-and-identity.md](net/archive/2026-12-multiplayer-webrtc-and-identity.md) |
| **本地引擎 / MCU / 外设** | [engine/notes/conventions.md](engine/notes/conventions.md) | [2026-12-engine-mcu-and-sensors.md](engine/archive/2026-12-engine-mcu-and-sensors.md) |
| **桌面壳 / 打包 / CI** | [desktop/notes/conventions.md](desktop/notes/conventions.md) | [2026-12-desktop-packaging-and-ci.md](desktop/archive/2026-12-desktop-packaging-and-ci.md) |

- 阶段性全链路验收与交付总日志：[agents/REPORT.md](REPORT.md) · [E2E-VERIFICATION-MATRIX.md](review/E2E-VERIFICATION-MATRIX.md) · [LIVE-BUG-DOSSIER.md](review/LIVE-BUG-DOSSIER.md)
