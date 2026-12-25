# SimMaster-Web 无损交接快照（HANDOFF）

> 任何新会话或接棒模型（如 GPT）只需按序阅读 `AGENTS.md`、`agents/HANDOFF.md`、`agents/TODO.md` 与 `agents/plans/MASTER-WORK-ORDER.md` 即可 1 分钟无损接续。

- **当前状态**：Wave 0 已完工，准备启动 Wave 1（8 线高并发子智能体）
- **最后更新时间**：2026-12-26 01:34:00 +08:00
- **最新 Commit**：*(Wave 0 Commit 写入中)*
- **常驻体验 Web 服**：`http://localhost:18080` / `http://192.168.6.241:18080`（PID 10952，后台守护运行）
- **桌面预览包路径**：`E:\rm\code\potential\SimMaster-Web\dist-preview\desktop-win-x64\`
- **源仓参考路径**：`E:\rm\code\potential\SimMaster`（只读；便携 `.NET 8 / MuJoCo / Renode` 位于 `E:\rm\code\potential\SimMaster\tools\`）

## 已完成并验收项
- [x] 新仓结构初始化、Git 仓库、`AGENTS.md` + `agents/` 协作树、远期规划落盘（含实拍尺子与 MID-360 905 nm 反射率）
- [x] 全部跨端契约冻结于 `web/src/contracts/`，`proto/*.proto` 已生成 `web/src/contracts/proto-descriptor.json`
- [x] 声明式资产管线 `scripts/assets/build-assets.mjs` 实测通过：104 文件 `238.36 MB -> 66.60 MB (-72.1%)`，最大单文件 `14.32 MiB < 25 MiB`，`assets/asset-manifest.json` 已生成
- [x] 后端无头核心模块与 `SimRender` 源码已迁入 `backend/`，预编译 `SimRender.exe` 已就绪于 `dist-preview/runtime/render/`
- [x] Cloudflare Pages Functions Mode 1 TURN 模板与 `_headers` 已落盘于 `functions/`
- [x] 固定端口常驻体验服 `scripts/preview-server.mjs`（18080）已上线并发布首版 `dist-preview/web/`

## 下一步精确入口（Wave 1 并行派发 8 模块）
1. `backend/SimMaster.Engine/`（.NET 8 无头引擎）
2. `web/src/render/`（`IRenderBackend` + `ThreeJsRenderBackend`）
3. `web/src/sim/`（Web Worker `mujoco-js` + 1:1 TS 2027 裁判 + 慢机隔离）
4. `web/src/net/` + `web/src/identity/`（Trystero WebRTC + 路径诊断 + 惰性私钥身份码）
5. `web/src/assets/` + `web/src/logging/` + `web/src/audio/`（4 阶段加载 + IndexedDB 日志 + WebAudio）
6. `web/src/ui/hud/`（2027 赛场 HUD + 小地图 + 自定义 UI + 结算）
7. `web/src/ui/panels/` + `web/src/i18n/` + `web/src/store/`（菜单/统一联机大厅/设置/MCU/WSL/VT13/示波器）
8. `web/src/input/` + `desktop/`（`InputAdapter` + 手游触控布局编辑器 + Electron 壳 + `koffi` 共享内存桥 + 打包）

## 一键构建与验证命令
```powershell
pnpm run proto:gen
pnpm run assets:build
pnpm run web:build
pnpm run web:test
pnpm run preview:publish
```
