# SimMaster-Web 协作入口

新会话按顺序读本页、[领域路由](agents/README.md)、[交接快照](agents/HANDOFF.md)、全局 [TODO.md](agents/TODO.md) 与 [REPORT.md](agents/REPORT.md)，再查对应领域 `BRIEF.md` 及 [技术契约](agents/shared/contract.md)。入口上限 5 KB。

## 工程边界

- `web/` 是全端统一前端源码（Vite 6 + React 19 + TS 5 + Zustand 5 + Tailwind v4 + Canvas2D + Three.js WebGPURenderer 自动回退 WebGL2 + Web Worker `mujoco-js` + 1:1 TS 2027 裁判 + 全套 WebRTC + IndexedDB 日志 + 手游触控布局器），构建产出 `web/dist/`。
- `desktop/` 是跨平台 Electron 壳（Windows / Linux / 预留 macOS），提供 `simmaster://` 用户级协议唤醒、显卡偏好管理、全局按键接管与极薄 N-API 共享内存桥（用于热切本地 `SimRender`）。
- `backend/` 是重构精简的无头 `.NET 8 SimMaster.Engine`（承载 Renode 1.17.1 + OpenOCD + WSL 算法外设桥 + 离线 mDNS/LiteNetLib + 手动开关局域网 Web Server + 工业相机压缩帧解码桥）与完整保留的 C++17 `SimRender`。
- `proto/` 是联机唯一 Proto3 契约（握手强校验版本 `0.13.0`，C# 与 TS 同源生成）。坐标右手 Z-up，米，2027 实体 ID。
- `assets/` 存放由 `scripts/assets/` 声明式脚本生成的共享压缩资产（Meshopt + WebP，全单文件 `< 25 MiB`）与 `asset-manifest.json`（SHA-256）。`web/`、`desktop/`、`backend/` 禁止引用原仓 `refs/` 或 `experiments/`。
- `scripts/` 仅存工程构建、声明式资产管线与常驻体验服编排脚本，**严禁打入发布包或被运行时调用**。`functions/` 存 Cloudflare Pages Functions（TURN 签发模板）。
- 便携 `.NET 8 / MuJoCo / Renode` 复用 `E:\rm\code\potential\SimMaster\tools\`，禁止卸载或修改宿主全局工具。

## 四条维护门禁

1. **禁止硬编码业务分支**：禁止用车型 ID、板型名或 `if (isWeb)` 散落驱动业务；能力差异统一由 `EngineCapabilities` 能力表、车辆清单与器件描述决定。
2. **渲染严格抽象**：业务层只通过 `IRenderBackend` 喂纯数据 `RenderFrameState`（预留 `wgpu` 插槽），严禁泄漏 Three.js 或 `SimRender` 内部对象。
3. **本机降速隔离**：联机时钟以房主实时时钟为准；本机 WASM/物理/MCU 掉速仅降速本机机器人，严禁阻塞或拖慢全场。
4. **单源同更与视图解耦**：`proto/`、本地引擎 WS 协议与资产清单变更须同步更新双端与契约测试；视图组件仅负责显示与输入转发，物理、裁判、联机与日志核心须可无头单测。

## 交付与协作

- 根目录 [agents/TODO.md](agents/TODO.md) 维护唯一活跃任务与中文可视化进度看板（进度条、模块占比、并行子智能体、已耗时与预计剩余耗时）；[agents/HANDOFF.md](agents/HANDOFF.md) 随每个已验收 Commit 滚动更新，确保随时可零损耗移交下一会话/模型；[agents/REPORT.md](agents/REPORT.md) 追加里程碑实测报告。
- **常驻体验交付**：固定常驻体验 Web 服监听 `http://0.0.0.0:18080`（兼容无 HTTPS 局域网 IP 访问，服务 `dist-preview/web/`）；桌面端持续更新至 `dist-preview/desktop-win-x64/`。开发服务器、Vite 热更、Playwright 与自动化测试一律使用随机端口（端口 `0`）与独立 `tmp/` 目录。
- 面向用户的交付物（UI 文案、CLI/脚本帮助、`docs/`、`README.md`）只客观陈述当前功能与用法，**禁止暴露开发过程、历史讨论或否定式纠偏痕迹**；历史决策、红线与远期预研仅记在 `AGENTS.md` 与 `agents/` 中。
- 本地按里程碑做干净提交，推送远程须用户明确授权。
