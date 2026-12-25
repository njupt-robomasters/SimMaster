# SimMaster-Web 协作入口

新会话按顺序读本页、[产品决策备忘](agents/PRODUCT-DECISIONS.md)、[领域路由](agents/README.md)、[交接快照](agents/HANDOFF.md)、全局 [TODO.md](agents/TODO.md) 与 [REPORT.md](agents/REPORT.md)，再查对应领域 `BRIEF.md` 及 [技术契约](agents/shared/contract.md)。入口上限 5 KB。

## 最高交付标准（完整取代原项目）

- **1:1 完整取代原版并超越原版**：本项目不是临时 Demo，而是永久取代旧版 `SimMaster`（旧仓后续停止维护）的完整正式工程。交互布局、2027 官方裁判 HUD（血条/灯条/左下角模块状态/全部判罚与道具交互）、物理操控与通信协议须先做到与原版 1:1 零偏差对齐；渲染在保留本地 `SimRender` 硬件光追能力的前提下，发挥 Three.js 确定性光栅、Bloom、高各向异性过滤与抗闪烁优势，追求比原版更稳定、更出色的整体观感。
- **主监工逐图审校闭环**：任何阶段不得仅凭编译/单测通过即宣告完成；主监工须持续调用视觉对比脚本输出 `[原版 SimMaster.exe | SimMaster-Web]` 实拍对照图，逐页亲眼审查像素细节与光影瑕疵并驱动子智能体迭代纠偏，直至全部达标。

## 工程边界

- `web/` 是全端统一前端源码（Vite 6 + React 19 + TS 5 + Zustand 5 + Tailwind v4 + Canvas2D + Three.js WebGPURenderer 自动回退 WebGL2 + Web Worker `mujoco-js` + 1:1 TS 2027 裁判 + 全套 WebRTC + IndexedDB 日志 + 手游触控布局器），构建产出 `web/dist/`。
- `desktop/` 是跨平台 Electron 壳（Windows / Linux / 预留 macOS，由 `electron-builder` 打包），提供 `simmaster://` 协议唤醒、显卡偏好、禁用 Win11 EcoQoS/后台节流开关与 `koffi` 零编译共享内存桥（热切本地 `SimRender`）。
- `backend/` 是极简无头 `.NET 8 SimMaster.Engine`（承载极薄单车原生 MuJoCo HIL + Renode 1.17.1 + OpenOCD + WSL 算法外设桥/UVC/U3V/MID-360 UDP + 离线 mDNS + 手动局域网共享服），中间产物按 RID 隔离于 `backend/.artifacts/<rid>/`；C++17 `SimRender` 现阶段低优保留维护。
- `proto/` 是联机唯一 Proto3 契约（握手强校验版本 `0.13.0`，C# 与 TS 同源生成）。坐标右手 Z-up，米，2027 实体 ID。
- `assets/` 存放由 `scripts/assets/` 声明式脚本生成的共享压缩资产（Meshopt + WebP，无损保留 `floor-print.png`，全单文件 `< 25 MiB`）与 `asset-manifest.json`（SHA-256）。`web/`、`desktop/`、`backend/` 禁止引用原仓 `refs/` 或 `experiments/`。
- 根目录提供简洁入口 `SimMaster.ps1`、`SimMaster.sh` 与外设排查脚本 `SimSensors.py`。`scripts/` 仅存仓库级构建与资产编排脚本（临时测试/抓图归 `tmp/`），**严禁打入发布包或被运行时调用**。`functions/` 存 Cloudflare Pages 配置与 TURN 模板。
- 便携 `.NET 8 / MuJoCo / Renode` 复用 `E:\rm\code\potential\SimMaster\tools\`，禁止卸载或修改宿主全局工具。

## 五条维护门禁

1. **禁止硬编码业务分支**：禁止用车型 ID、板型名或 `if (isWeb)` 散落驱动业务；能力差异统一由 `EngineCapabilities` 能力表、车辆清单与器件描述决定。
2. **渲染严格抽象**：业务层只通过 `IRenderBackend` 喂纯数据 `RenderFrameState`（预留 `wgpu` 插槽），严禁泄漏 Three.js 或 `SimRender` 内部对象。
3. **本机降速隔离**：联机时钟以房主实时时钟为准；本机 WASM/物理/MCU 掉速仅降速本机机器人，严禁阻塞或拖慢全场。
4. **单源同更与视图解耦**：`proto/`、本地引擎 WS 协议与资产清单变更须同步更新双端与契约测试；视图组件仅负责显示与输入转发，物理、裁判、联机与日志核心须可无头单测。
5. **AI 优先代码卫生与反过度防御**：代码以“便于未来 AI 高效阅读与修改”为核心标准——单文件原则上控制在 ~500 行内，合理拆分巨型文件与长函数、规范目录/文件命名与函数排序（对外 API → 核心流程 → 纯工具）；**禁止过度防御性编程、静默吞错兜底与无用垫片**，只在真实系统边界做校验，随手清除死代码与临时开发痕迹注释；各子模块 `MODULE.md` 至多 40 行。

## 交付与协作

- 根目录 [agents/TODO.md](agents/TODO.md) 维护唯一活跃任务与中文可视化进度看板；[agents/HANDOFF.md](agents/HANDOFF.md) 随每个已验收 Commit 滚动更新，确保随时可零损耗移交下一会话/模型；[agents/REPORT.md](agents/REPORT.md) 追加里程碑实测报告。
- **常驻体验与发布交付**：固定常驻体验 Web 服监听 `http://0.0.0.0:18080`（服务 `tmp/preview/web/`）；统一对外交付目录为 `release/`（对齐 GitHub Releases 命名 + `SHA256SUMS.txt`）。开发服务器、Vite 热更与所有自动化测试一律使用随机端口（端口 `0`）、`--headless=new` 后台静默运行（严禁弹出可见窗口）与独立 `tmp/` 目录。
- 面向用户的交付物（UI 文案、CLI/脚本帮助、`docs/`、`README.md`）只客观陈述当前功能与用法，**禁止暴露开发过程、历史讨论或否定式纠偏痕迹**；历史决策、红线与远期预研仅记在 `AGENTS.md` 与 `agents/` 中。
- 本地按里程碑做干净提交，推送远程须用户明确授权。
