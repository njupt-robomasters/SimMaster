# SimMaster 领域路由与并行协作指南

新会话先读 [AGENTS.md](../AGENTS.md)、[活跃待办 TODO.md](TODO.md)、[协作与验证铁律](shared/workflow.md) 与 [技术契约](shared/contract.md)，再查对应领域 `BRIEF.md` 与 `notes/conventions.md`（用户约定与防再犯清单）。阶段完工记录见 [REPORT.md](REPORT.md)。

## 领域目录（按源码低耦合边界拆分）

| 领域目录 | 领域约定笔记 | 历史归档 | 核心职责 | 主要管辖源码 / 资产 |
|---|---|---|---|---|
| [render/](render/BRIEF.md) | [conventions.md](render/notes/conventions.md) | [archive/](render/archive/2026-12-migration-and-rt-polish.md) | `IRenderBackend` 抽象、Three.js WebGPU/WebGL2、自瞄副相机推流与本地 `render` 光追热切 | `web/src/render/`、`backend/render/`、`scripts/assets/` |
| [physics/](physics/BRIEF.md) | [conventions.md](physics/notes/conventions.md) | [archive/](physics/archive/2026-12-sim-referee-and-audio-parity.md) | Web Worker `mujoco-js` 物理、1:1 TS 2027 裁判与直控/自瞄/弹道、慢机隔离、资产加载/日志/官方音频 | `web/src/sim/`、`web/src/assets/`、`web/src/logging/`、`web/src/audio/` |
| [hud/](hud/BRIEF.md) | [conventions.md](hud/notes/conventions.md) | [archive/](hud/archive/2026-12-hud-parity-and-ui-polish.md) | 2027 官方赛场 HUD、小地图/大地图、自定义 UI、两段式结算、全套菜单/面板/VT13/示波器、双语 i18n | `web/src/ui/`、`web/src/store/`、`assets/i18n/` |
| [net/](net/BRIEF.md) | [conventions.md](net/notes/conventions.md) | [archive/](net/archive/2026-12-multiplayer-webrtc-and-identity.md) | 统一多人联机、直连 MQTT Trickle-ICE 信令、4 通道 WebRTC、覆盖网路由与混沌回归、双模式 TURN、PKCS#8 PEM 身份 | `web/src/net/`、`web/src/identity/`、`proto/`、`functions/` |
| [engine/](engine/BRIEF.md) | [conventions.md](engine/notes/conventions.md) | [archive/](engine/archive/2026-12-engine-mcu-and-sensors.md) | 无头回环 `.NET 8 SimMaster.Engine`、控制权租约、单车 1 kHz HIL、完整便携 Renode/OpenOCD、WSL2/Linux 算法桥 | `backend/SimMaster.Engine/`、`backend/SimMaster.*`、`SimSensors.py` |
| [desktop/](desktop/BRIEF.md) | [conventions.md](desktop/notes/conventions.md) | [archive/](desktop/archive/2026-12-desktop-packaging-and-ci.md) | `InputAdapter`、手游触控与布局编辑、Electron 壳、`koffi` 零拷贝 SHM 桥、`simmaster://`、打包发布与 CI 流水线 | `web/src/input/`、`desktop/`、`scripts/`、`.github/workflows/` |

## 审查基线与远期孵化

- **质量与缺陷样本库**：[LIVE-BUG-DOSSIER.md](review/LIVE-BUG-DOSSIER.md)（举一反三必查模式）与 [E2E-VERIFICATION-MATRIX.md](review/E2E-VERIFICATION-MATRIX.md)（五模块实机验收总表）。
- **历史纲领与专题评审**：`agents/plans/` 与 `agents/review/` 保留历史设计基线、REA 规范与专项审计报告。
- **远期规划孵化库**：[future/BRIEF.md](future/BRIEF.md) 与 [future/notes/roadmap.md](future/notes/roadmap.md)（主线稳定性永远第一优先；算力富余时可做文档预研或零耦合独立原型，严禁过早侵入主线）。
