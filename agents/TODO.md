# SimMaster-Web 实时中文进度看板（TODO）

> **启动时间**：2026-12-26 01:22:28 +08:00 ｜ **总上限**：6h 00m ｜ **最近更新**：2026-12-26 01:34:00 +08:00
> **常驻体验 Web 服**：`http://localhost:18080`（局域网 `http://192.168.6.241:18080`，PID 10952 在线运行中）
> **桌面预览产物**：`dist-preview/desktop-win-x64/`（Wave 1/2 产出）

```text
总进度：[██░░░░░░░░] 18%（4/22）｜已耗时：0h 12m｜预计剩余：2h 45m
当前波次：Wave 0 完工 → 即将并发启动 Wave 1（8 线高并发子智能体）
并行中：[Wave 1 待派发：Engine / Render / WebSim / Net / Assets+Log / HUD / Panels / Mobile+Desktop]
```

> **配额提醒**：Wave 0 已极速收口（耗时仅 12 分钟），请用户按需核对周剩余额度；如需 10% 熔断，请直接发送信号，将在 2 分钟内完成干净提交与交接。

---

## 波次与模块进度总览

### Wave 0 · 建仓、契约冻结与资产压缩（已完成 · 100%）
- [x] **W0-1** 创建独立仓库 `E:\rm\code\potential\SimMaster-Web`、迁移 `AGENTS.md` / `agents/` 协作树与远期规划（含 MID-360 905 nm 反射率）
- [x] **W0-2** 冻结跨端契约（`proto/` → `proto-descriptor.json`、`IRenderBackend`、`ISimulationSession`、`LocalEngineProtocol`、`AssetManifest`、`Identity`、`NetworkTypes`、`InputAdapter`、`LogTypes`）
- [x] **W0-3** 声明式资产压缩管线（`scripts/assets/build-assets.mjs`：238.36 MB → 66.60 MB `-72.1%`，最大单文件 `14.32 MiB < 25 MiB`，小 GLB 外部纹理 URI 自动切 `.webp`，`nir905` 钩子就绪，`asset-manifest.json` SHA-256）
- [x] **W0-4** 启动固定端口常驻体验 Web 服（`http://0.0.0.0:18080`，支持无 HTTPS 局域网 IP）并提交 Wave 0 基线 Commit

### Wave 1 · 8 线并行核心研发（即将启动 · 0%）
- [ ] **M1 · Engine (.NET 8)**：重构无头 `SimMaster.Engine` + 控制权租约 + 复用 Mcu/Renode/OpenOcd/Sensors/Physics/Referee/Net + mDNS + 手动开关局域网 Web Server + 前端工业相机压缩流解码桥
- [ ] **M2 · Render (Three.js + 抽象层)**：`IRenderBackend` + `ThreeJsRenderBackend`（`WebGPURenderer` 自动回退 `WebGL2`、右上角后端状态胶囊、GPU 偏好、4 赛场/道具/双车/LI01/贴纸/3D血条、主/自瞄独立曝光与一键预览、副相机推流）
- [ ] **M3 · WebSim (WASM 物理与裁判)**：Web Worker `mujoco-js` 加载 MJCF/STL + 1:1 TS 2027 裁判/弹道/自瞄 + 慢机仅降速本车隔离 + 拖拽车包预览
- [ ] **M4 · Net & Identity**：`Trystero` 多路信令 + 自定义中继配置 + 4 通道 WebRTC + 成员连接路径/RTT 标签 + 双模式 TURN（含 CF Functions）+ 局域网 WS + 惰性私钥身份码与公开 ID 派生
- [ ] **M5 · Asset & Log & Audio**：4 阶段按需加载引擎 + 首屏战术加载动画与切图进度条（MB/文件名/网速 MB/s）+ `CacheStorage/IndexedDB` 哈希校验与云端刷新 + `IndexedDB` 滚动离线日志与前后端合并导出 + WebAudio
- [ ] **M6 · HUD (2027 赛场)**：官方 2027 HUD、血条/金币/阵地/能量超电/5s断电/模块灯/F开符/O-H-F1/左下三组键位/鼠标条/准星/小地图/Canvas2D 自定义 UI/两段式结算
- [ ] **M7 · Panels & Tools**：主菜单、统一多人联机大厅（聚合 WebRTC+mDNS）、设置（渲染热切/GPU/自瞄预览/日志导出/缓存）、多板 MCU 遥测、WSL 外设卡片、VT13（`vt13.svg`）、Canvas2D 示波器、1,416 键中英双语、`EngineCapabilities` 引导与 `simmaster://` 唤醒
- [ ] **M8 · Mobile & Desktop**：`InputAdapter` + 手游虚拟摇杆与可拖拽布局编辑器 + Electron 跨平台壳 + 原生共享内存桥（`koffi` + N-API `SimRender`）+ `simmaster://` 注册 + 桌面打包脚本

### Wave 2 · 集成联调、持续发布与全量验收（待开始 · 0%）
- [ ] **W2-1** 全模块接入 `web/src/App.tsx`、路由与状态桥接，构建 `web/dist/` 并原子更新常驻体验服 `http://0.0.0.0:18080`
- [ ] **W2-2** 桌面端联调 `SimMaster.Engine` + Electron + `SimRender` 热切 + 完整便携 Renode 离线包发布至 `dist-preview/desktop-win-x64/`
- [ ] **W2-3** 自动化单测全过（TS Vitest + .NET 8 引擎契约测试）
- [ ] **W2-4** 端到端实测验收与截图留证于 `tmp/verify/`
- [ ] **W2-5** 终版 `agents/TODO.md`、`agents/HANDOFF.md`、`agents/REPORT.md` 归档与干净提交
