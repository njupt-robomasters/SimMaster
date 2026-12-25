# SimMaster-Web 无损交接快照（HANDOFF）

> 任何新会话或接棒模型（如 GPT）只需按序阅读 `AGENTS.md`、`agents/HANDOFF.md`、`agents/TODO.md` 与 `agents/plans/MASTER-WORK-ORDER.md` 即可 1 分钟无损接续后续迭代（如 Cloudflare Pages 线上账号绑定、真实赛场实拍尺子标定、Livox MID-360 905 nm 反射率拟合）。

- **当前状态**：**Wave 0 + Wave 1 + Wave 2 全量完工并通过端到端实测验收（22/22 · 100%）**
- **最后更新时间**：2026-12-26 02:02:00 +08:00
- **总耗时**：40 分钟（远低于 6 小时上限）
- **常驻体验 Web 服**：`http://localhost:18080` / `http://192.168.6.241:18080`（PID 10952，守护进程运行中，服务 `dist-preview/web/`）
- **最新桌面离线包**：`E:\rm\code\potential\SimMaster-Web\dist-preview\desktop-win-x64\SimMaster.exe`（含完整便携 Renode 1.17.1 + `.NET 8 Engine` + `SimRender` + 共享压缩资产）
- **实测截图证据目录**：`E:\rm\code\potential\SimMaster-Web\tmp\verify\01..08-*.png`
- **源仓参考路径**：`E:\rm\code\potential\SimMaster`（零修改；便携工具链位于 `E:\rm\code\potential\SimMaster\tools\`）

## 全部已验收核心能力
1. **声明式资产管线**（`scripts/assets/build-assets.mjs`）：104 项资产 `238.36 MB -> 66.60 MB (-72.1%)`，最大单文件 `14.32 MiB < 25 MiB`（满足 CF Pages 上限），`asset-manifest.json` SHA-256 + `nir905` 标定钩子就绪。
2. **统一前端 `web/`**：Three.js `WebGPURenderer`（自动回退 `WebGL2`，RTX 3060 实测 75 FPS WebGPU）+ `IRenderBackend`（含 `SimRenderShmBackend` 与 `wgpu-native` 插槽）+ 主/自瞄独立曝光及一键海康预览 + Web Worker `mujoco-js` + 1:1 TS 2027 裁判 + 慢机仅降速本车隔离 + Trystero WebRTC 4 通道/路径诊断/双模式 TURN + 惰性 `SMID-1-...` 私钥身份码 + 4 阶段缓存加载动画 + IndexedDB 滚动离线日志与 `.zip` 合并导出 + 2027 官方 HUD/小地图/自定义 UI/结算 + 1,453 键中英双语/VT13/示波器 + 手游虚拟摇杆与可拖拽布局编辑器。
3. **本地无头 `.NET 8 SimMaster.Engine`（`backend/SimMaster.Engine/`）**：Release 10 项目 0 警告 0 错误，控制权单一租约无缝接管、SMIC 32B 工业相机解码桥、Renode/OpenOCD/WSL 算法桥、离线 mDNS、默认关闭手动开启的局域网 Web Server。
4. **跨平台 Electron 35 壳（`desktop/`）**：用户级 `simmaster://` 注册、GPU 偏好与重启、`koffi` Win32/POSIX 64B v2 `SimRender` 共享内存桥（含 V8 内存笼安全拷贝）、完整离线桌面包打包脚本。

## 一键构建、发布与全量验证命令
```powershell
# 1. 重建共享压缩资产（后续更新实拍贴图或 nir905 参数后一键重编）
pnpm run assets:build

# 2. 网页构建、全量单测（110 项）与原子更新常驻体验服 18080
pnpm run web:build
pnpm run web:test
pnpm run preview:publish

# 3. .NET 8 引擎 Release 构建、xUnit 单测（10 项）与发布
node scripts/build-engine.mjs --test --publish dist-preview/runtime/engine

# 4. 桌面原生 SHM 单测（8 项）与完整离线包更新
node desktop/scripts/build-desktop.cjs
node scripts/package-desktop.mjs

# 5. 端到端全自动实测（随机端口 0 + Chrome WebGPU 截图 + 实时 .NET 8 Engine 联调）
node scripts/verify-e2e.mjs
```

## 后续远期演进入口（已落盘，随时可立项）
- Cloudflare Pages 线上部署与 Turnstile/coturn 绑定：`functions/api/turn-credentials.ts`、`functions/_headers`、`functions/coturn.conf.example`
- 实拍照片量化尺子与实时 ISP 后期：`agents/future/notes/photoreal-ruler-and-isp-pipeline.md`
- Livox MID-360 905 nm 近红外反射率模拟与实测标定：`agents/future/notes/mid360-reflectivity-calibration.md`
