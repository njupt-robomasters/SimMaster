# Mobile & Desktop Domain Brief
> **必读约定**：开工前先读 [用户约定与防再犯清单](notes/conventions.md)；历史归档见 [archive/](archive/2026-12-desktop-packaging-and-ci.md)。
- 负责统一 `InputAdapter`（键鼠/手柄/触屏）、移动端双虚拟摇杆与可拖拽布局编辑器。
- 负责跨平台 Electron 壳（Windows/Linux，预留 macOS）、`koffi` preload 零拷贝共享内存桥（热切本地 `render`/`render.exe`）、`simmaster://` 协议注册、Win11 EcoQoS 禁用、Magpie 风格 SHA-256 自动更新、`electron-builder` 离线包打包（完整便携 Renode + `resources/app/icons/` + 统一 `LICENSE`/`THIRD-PARTY-LICENSES.md` + `ZIP_DEFLATED level 6`）与根目录 `SimMaster.ps1`/`SimMaster.sh` CLI 及 CI 编排。
