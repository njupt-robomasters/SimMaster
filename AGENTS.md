# SimMaster-Web 协作入口

新会话按序读本页、[领域路由](agents/README.md) 与 [TODO.md](agents/TODO.md)，再查对应领域 `BRIEF.md`、`notes/conventions.md` 与 [技术契约](agents/shared/contract.md)。入口上限 5 KB。

## 最高交付铁律

- **先 1:1 抄明白原版再谈优化**：本项目永久取代旧版 `SimMaster`，绝非 Demo。UI 布局、按钮位置、控件形态、文案、配色与 2027 裁判交互须先与原版 `SimMaster` 及官方客户端 1:1 对齐；Three.js 发挥确定性光栅、紧致 Bloom 与抗闪烁优势，本地保留 `SimRender` 光追能力。
- **边界先确认，禁止越界魔改**：用户说“可发挥 / 可微调”默认仅限轻微配色与样式微调；改动按钮位置、控件形态（如下拉改网格）、登录流程或官方交互前须先确认。REA 发现原版与官方偏差须列出供拍板。
- **极简克制零废话（去 AI 味）**：面向玩家的文案言简意赅，**严禁堆叠同义副标题**（如「房间与网络 + 本地房」）、**严禁写啰嗦空态占位**（如「暂无额外管理员…」）；当前模式不存在的功能（如单机下的组网拓扑）直接隐藏；绝不暴露开发历史、内部代号或否定式纠偏词。
- **防打断遗漏与语音容错**：语音输入可能有同音错别字，须结合语境主动理解；随时简短确认收到并落盘至 `agents/TODO.md` 与 `notes/conventions.md`；发版前派独立 AI 逐条复查所有已定死需求。
- **提速优先、强并发与可控粒度**：优先多派零冲突并行子智能体提速、主控专心与用户高频沟通，高频小步推上 `:8080`；按改动面精准测试，单子智能体控在 ~10 分钟粒度。
- **主动举一反三 + 空闲代码卫生**：优先手头要事；修完一处缺陷或有空档时，主动举一反三横扫同类隐患，并趁空闲做死代码清理、超长文件拆分与结构规整，持续提升 AI 可维护性。
- **发布前实图与交互态门禁**：推送 `:8080` 或 `release/` 前，对**实际构建产物**用无头 Chrome（`--headless=new`，零可见窗口）按改动面截关键页目检（无黑屏/错位/报错）；涉及悬停/浮层须实测悬停与点击并举一反三。

## 工程边界

- `web/`：全端统一前端（Vite 6 + React 19 + TS 5 + Zustand 5 + Tailwind v4 + Three.js WebGPU/WebGL2 + Worker `mujoco-js` + 1:1 2027 裁判 + WebRTC + IndexedDB + 手游触控），产物 `web/dist/`。
- `desktop/`：跨平台 Electron 壳（Win/Linux，预留 macOS），提供 `simmaster://` 唤醒、显卡偏好、禁用 Win11 EcoQoS 开关与 `koffi` 共享内存桥。
- `backend/`：极薄无头 `.NET 8 SimMaster.Engine`（单车原生 MuJoCo 1 kHz HIL + Renode 1.17.1 + OpenOCD + WSL 算法外设/UVC/U3V/MID-360 UDP + 离线 mDNS + 手动局域网共享服），中间产物按 RID 隔离于 `backend/.artifacts/<rid>/`；`SimRender` 低优保留对齐原版。
- `proto/`：联机唯一 Proto3 契约（握手强校验 `0.13.0`，C#/TS 同源）。坐标右手 Z-up，米，2027 实体 ID。
- `assets/`：共享压缩资产（Meshopt + WebP，永久无损 `floor-print.png`，单文件 `< 25 MiB`）与 `manifest.json`（SHA-256）。生产源码禁引原仓 `refs/` 或 `experiments/`。
- 根目录提供 `SimMaster.ps1`、`SimMaster.sh`、`SimSensors.py`。`scripts/` 仅存仓库工程脚本，**严禁打入发布包或被运行时调用**。便携工具复用 `E:\rm\code\potential\SimMaster\tools\`，禁改宿主全局工具。

## 五条维护门禁

1. **禁止硬编码业务分支**：禁以车型 ID、板型名或 `if (isWeb)` 散落驱动业务；统一由 `EngineCapabilities` 与清单描述驱动。
2. **渲染严格抽象**：业务层仅经 `IRenderBackend` 传纯数据 `RenderFrameState`（预留 `wgpu` 插槽），禁漏底层渲染对象。
3. **本机降速隔离**：联机时钟以房主为准，本机算力不足仅降速本机单车，严禁拖慢全场。
4. **单源同更与视图解耦**：`proto/`、WS 协议与资产清单须双端同更并附契约测试；视图只管显示与输入，核心逻辑可无头单测。
5. **AI 优先卫生与反过度防御**：单文件宜 `<= 500` 行，函数有序，**禁过度防御与静默吞错兜底**，只在真实边界校验，随手清死代码；`MODULE.md <= 40` 行。

## 交付与协作

- 唯一活清单：[agents/TODO.md](agents/TODO.md)（大项目彻底完工前不归档）；`agents/REPORT.md` 与 `HANDOFF.md` 已停用精简。
- 常驻预览服默认 `http://0.0.0.0:8080`（冲突顺延 `8081..8089`，服务 `tmp/preview/web/`）；对外交付目录 `release/` 仅留三目录：`dist/`（纯 `*.zip` + `SHA256SUMS.txt`）、`unpacked/`（`SimMaster-<ver>-<rid>/` 保留历史、遇锁顺延 `-2`）与 `web/`。开发与测试一律用端口 `0` 与隔离 `tmp/`。
- 研发期纯 Git 短哈希（不打预发布 Tag），本地按里程碑干净提交，推送须明确授权。
