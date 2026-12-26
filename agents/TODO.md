# SimMaster 活跃待办清单（TODO）

> **导航**：全局铁律与发版红线已下沉至 [AGENTS.md](../AGENTS.md) 与 [协作与验证铁律](shared/workflow.md)；技术契约见 [contract.md](shared/contract.md)；领域约定见各域 `notes/conventions.md`；已完成历史全部归档至各领域 `archive/` 与 [REPORT.md](REPORT.md)。  
> **本清单仅保留当前真正未闭环事项**（五态：`🔄 进行中` ｜ `❓ 待确认` ｜ `⏳ 待完成`）。

---

## 一、当前版本基线

- **版本基线**：`0.1.0` 主线（最新清洁提交见 `git log -1`，已通过预发布标签 `v0.1.0-alpha.3` 校验云端双端 CI、GitHub Release 与 Cloudflare Pages 流水线）。
- **已完成归档**：Wave 1–7D 及 `WT-1..WT-65`（含直连 MQTT Trickle-ICE、移除 mDNS/内嵌局域网服、`render`/`Render` 全局更名、完整便携 Renode 保留、桌面资源/许可证规范、本地 `SimMaster ci`）已全部合入并归档至下方第五节各领域档案。

---

## 二、待用户拍板（❓ 待确认）

- [❓ 待确认] **左下角「系统」日志盒非比赛阶段时间前缀与 2027 播报话术**：是否统一在非比赛阶段显示 `00:00` 前缀，并按官方风格扩展 2027 新规则播报话术（确认后即落地）。

---

## 三、正式 `v0.1.0` 发布就绪检查清单（⏳ 待完成 / 待实测）

> 发版前须严格履行 [协作与验证铁律](shared/workflow.md)（全流程静音、无头静默、`127.0.0.1` 回环零防火墙弹窗、实际构建产物真机实测与逐图目检；**未经用户明确指令严禁执行 `git tag` 或 `git push`**）。

- [⏳ 待完成] **Windows (`win-x64`) + Web 正式版全链路真机端到端复验与看图**：
  - 本地运行 `.\SimMaster.ps1 ci --with-render` 零警告全绿并产出清洁 `release/unpacked/` 与 `release/dist/*.zip`（`ZIP_DEFLATED level 6`、完整未裁剪 Renode、`assets/audio/` 未压缩、`resources/app/icons/`、`resources/runtime/scripts/usbip_attach.py`、根 `LICENSE` + `THIRD-PARTY-LICENSES.md`）；
  - 按 [E2E-VERIFICATION-MATRIX.md](review/E2E-VERIFICATION-MATRIX.md) 跑通关键改动面：禁用 `BroadcastChannel` 跨进程真公网 Direct-MQTT Trickle-ICE 双端联机、免安装桌面端首次冷启与 `render.exe` 60 FPS 光追热切/选卡/取消、完整 Renode 1.17.1 + VT13 + `0x0301` 自定义 UI、WSL2 USB/IP（UVC/U3V/CDC）+ MID-360 UDP 保活与零残留卸载、中文空格路径冷启、全程零 Windows 防火墙弹窗。
- [⏳ 待完成] **Linux (`linux-x64`) 实机端到端验收**：
  - 在原生 Linux 实测 `SimMaster-*-linux-x64.zip` 解压权限位（`0o100755`）、桌面端冷启、Vulkan `render` 光追渲染出图、Renode 1.17.1 稳态倍率与原生 Linux USB/IP + `SimSensors.py` 挂载卸载链路。
- [⏳ 待完成] **网页端线上交付与下载外链收口**：
  - 确认 Cloudflare Pages 生产环境（`simmaster.org`）与 `functions/api/turn-credentials.ts` 临时 TURN 凭证接口可用，验证根目录 `_headers` 缓存策略生效；
  - 将网页端「下载桌面端」入口指向正式 GitHub Releases 下载页（替代占位提示），并校验桌面端 Magpie 自动更新针对真实 Release `SHA256SUMS.txt` 的端到端升级。
- [⏳ 待完成] **发版前独立审查官全量复查与正式打 Tag 授权**：
  - 派独立审查子智能体结合 [LIVE-BUG-DOSSIER.md](review/LIVE-BUG-DOSSIER.md) 与实机截图逐条复查无回归后，由用户明确指令触发正式 `v0.1.0` Tag 发布。

---

## 四、远期演进索引（不占活跃待办，见 [agents/future/BRIEF.md](future/BRIEF.md)）

| 远期方向 | 说明 | 文档 |
|---|---|---|
| **合成视觉数据集采集管线** | 基于 `render` RPC 采集工业相机无损帧 + 装甲板 2D/3D/深度/分割自动真值 + YOLO/COCO 导出 | [synthetic-cv-dataset-pipeline.md](future/notes/synthetic-cv-dataset-pipeline.md) |
| **去中心化多跳覆盖网二期合入** | 动态扩容内环骨干 + 外环只读观众分发树 + 三段式断链降级（独立预研原型 15/15 单测已绿） | [overlay-mesh-routing-rfc.md](future/notes/overlay-mesh-routing-rfc.md) |
| **弹丸万弹同步与地面交互** | 按需全量快照、平滑滚动收敛、车轮碾压踢弹与踩弹动态降摩擦打滑 | [projectile-sync-and-tire-slip-rfc.md](future/notes/projectile-sync-and-tire-slip-rfc.md) |
| **实拍画质尺子与实时 ISP** | 真实赛场照片量化尺子、图传/海康低曝光 ISP 后期与盲测闭环 | [photoreal-ruler-and-isp-pipeline.md](future/notes/photoreal-ruler-and-isp-pipeline.md) |
| **MID-360 905 nm 实测校准** | 物理近红外反射模型、真机实测点云标定与 GPU 射线演进 | [mid360-reflectivity-calibration.md](future/notes/mid360-reflectivity-calibration.md) |
| **移动端 PWA & Capacitor APP** | 标准 `/manifest.webmanifest` PWA、移动端低内存画质档与 Capacitor 打包 | [mobile-pwa-and-app-packaging.md](future/notes/mobile-pwa-and-app-packaging.md) |
| **MCU `__WFI()` 提速与 QEMU 备选** | `rmpp` 休眠提速 + 真板 Timer 时基防踩坑；未来高并发 QEMU 备选核 | [rmpp-wfi-speedup.md](future/notes/rmpp-wfi-speedup.md) |
| **赛事转播与仪式体验** | 赛后自动高光、AI 导播/数字人解说与实时颁奖典礼（独立扩展端） | [broadcast-ceremony.md](future/notes/broadcast-ceremony.md) |
| **开放生态与发布签名** | 多体育馆包、macOS 适配、飞镖/无人机、车包 JS 沙箱、GitHub Releases Cosign/GPG `.sig` 签名 | [roadmap.md](future/notes/roadmap.md) |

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
