# SimMaster-Web 领域路由与并行协作指南

新会话先读 [AGENTS.md](../AGENTS.md) 与 [全局中文进度看板](TODO.md)，再读对应领域 `BRIEF.md` 与 `notes/conventions.md`（用户约定与防再犯清单）。

## 领域目录（按源码低耦合边界拆分）

| 领域目录 | 领域约定笔记 | 核心职责 | 主要管辖源码 / 资产 |
|---|---|---|---|
| [render/](render/BRIEF.md) | [conventions.md](render/notes/conventions.md) | `IRenderBackend` 抽象、Three.js WebGPU/WebGL2 后端、自瞄副相机推流与 `SimRender` 热切 | `web/src/render/`、`backend/SimRender/`、`scripts/assets/` |
| [physics/](physics/BRIEF.md) | [conventions.md](physics/notes/conventions.md) | Web Worker `mujoco-js` 物理、1:1 TS 2027 裁判与直控、慢机隔离、资产加载/日志/音频 | `web/src/sim/`、`web/src/assets/`、`web/src/logging/`、`web/src/audio/` |
| [engine/](engine/BRIEF.md) | [conventions.md](engine/notes/conventions.md) | 无头 `.NET 8 SimMaster.Engine`、控制权租约、Renode/OpenOCD、WSL 算法桥、离线 mDNS 与局域网 Web Server | `backend/SimMaster.Engine/`、`backend/SimMaster.*` |
| [net/](net/BRIEF.md) | [conventions.md](net/notes/conventions.md) | 统一多人联机、Trystero 信令、4 通道 WebRTC、路径诊断、双模式 TURN、惰性私钥身份码 | `web/src/net/`、`web/src/identity/`、`proto/`、`functions/` |
| [hud/](hud/BRIEF.md) | [conventions.md](hud/notes/conventions.md) | 2027 官方赛场 HUD、小地图、自定义 UI、结算、全套菜单/面板/VT13/示波器、双语 i18n | `web/src/ui/`、`web/src/store/`、`assets/i18n/` |
| [desktop/](desktop/BRIEF.md) | [conventions.md](desktop/notes/conventions.md) | `InputAdapter`、手游触控虚拟摇杆与布局编辑器、Electron 壳、N-API 共享内存桥、`simmaster://` 与打包 | `web/src/input/`、`desktop/`、`scripts/` |

- 总工单位于 [plans/MASTER-WORK-ORDER.md](plans/MASTER-WORK-ORDER.md)。
- 跨模块硬契约与规范位于 [shared/contract.md](shared/contract.md)。
- 后期远期规划归档于 `future/notes/`（主线 1:1 对齐与稳定性永远第一优先；仅在算力富余时做文档预研或零耦合独立原型，严禁过早侵入核心主线）：
  - [实拍照片量化尺子与实时 ISP 后期](future/notes/photoreal-ruler-and-isp-pipeline.md)
  - [Livox MID-360 905 nm 反射率物理模拟与实测校准](future/notes/mid360-reflectivity-calibration.md)
