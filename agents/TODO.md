# SimMaster-Web 实时中文进度看板（TODO）

> **启动时间**：2026-12-26 01:22:28 +08:00 ｜ **总上限**：6h 00m ｜ **完工时间**：2026-12-26 02:02:00 +08:00
> **常驻体验 Web 服**：`http://localhost:18080`（局域网 `http://192.168.6.241:18080`，PID 10952 持续在线）
> **桌面离线预览包**：`dist-preview/desktop-win-x64/SimMaster.exe`（含完整便携 Renode 1.17.1 + `.NET 8 Engine` + `SimRender` + 共享压缩资产）

```text
总进度：[██████████] 100%（22/22）｜总耗时：0h 40m｜严格低于 6h 上限！
当前波次：Wave 0 + Wave 1 + Wave 2 全部完工并端到端实测通过！
并行状态：全部 8 条研发线与全栈集成验收已收口归档
```

---

## 波次与模块完成明细

### Wave 0 · 建仓、契约冻结与资产压缩（已完成 · 100%）
- [x] **W0-1** 创建独立仓库 `E:\rm\code\potential\SimMaster-Web`、迁移 `AGENTS.md` / `agents/` 协作树与远期规划（含实拍尺子与 MID-360 905 nm 反射率）
- [x] **W0-2** 冻结跨端契约（`proto/` → `proto-descriptor.json`、`IRenderBackend`、`ISimulationSession`、`LocalEngineProtocol`、`AssetManifest`、`Identity`、`NetworkTypes`、`InputAdapter`、`LogTypes`）
- [x] **W0-3** 声明式资产压缩管线（`scripts/assets/build-assets.mjs`：104 文件 `238.36 MB → 66.60 MB (-72.1%)`，最大单文件 `14.32 MiB < 25 MiB`，小 GLB 自动切 `.webp`，`nir905` 标定钩子就绪，`asset-manifest.json` SHA-256）
- [x] **W0-4** 启动固定端口常驻体验 Web 服（`http://0.0.0.0:18080`，全面兼容无 HTTPS 局域网 IP）并提交 Wave 0 Commit (`e680fea`)

### Wave 1 · 8 线高并发核心研发（已完成 · 100%）
- [x] **M1 · Engine (.NET 8)**（Commit `8381e7c`）：无头 `.NET 8 SimMaster.Engine`，Release 10 项目零警告零错误，控制权租约与无缝接管、SMIC 32B 工业相机解码桥、SimRender 进程托管、Renode/OpenOCD/WSL 算法桥、离线 mDNS、默认关闭手动局域网 Web Server、10/10 xUnit 测试通过
- [x] **M2 · Render (Three.js + 抽象层)**（Commit `a1b9a86`）：`IRenderBackend` + `ThreeJsRenderBackend`（`WebGPURenderer` 自动回退 `WebGL2`，实测 RTX 3060 75 FPS WebGPU、右上角状态胶囊、GPU 偏好、4 赛场/道具/双车/LI01/贴纸/3D 血条、主/自瞄独立曝光与一键海康低曝光预览、副相机压缩推流、`SimRenderShmBackend` 与 `wgpu` 预留插槽），13/13 单测通过
- [x] **M3 · WebSim (WASM 物理与裁判)**（Commit `ce88a1c`）：Web Worker `mujoco-js` + 数据驱动动力学回退 + 1:1 TS 2027 裁判与 1 ms 弹道/自瞄 + 本机慢速隔离（单测+实窗验证 `localScale=0.20×` 不影响 `worldClock=1.00×`）+ 拖拽 `.zip` 战车包校验，18/18 单测通过
- [x] **M4 · Net & Identity**（Commit `4167e7f`）：Trystero（MQTT WSS + Nostr）多路信令 + 自定义中继延迟探测 + 4 通道 WebRTC DataChannel + Proto3 编解码（`0.13.0`）+ 真实路径诊断（LAN/IPv6/打洞/TURN/离线LAN）+ 双模式 TURN（含 CF Functions 模板与房主本地 HMAC-SHA1）+ 局域网 WS + 惰性私钥身份码 `SMID-1-...` 与公开玩家 ID `sm1_...` 派生验签，30/30 单测通过
- [x] **M5 · Asset & Log & Audio**（Commit `99f4dc1`）：4 阶段按需加载与首屏/切图实时进度条（总 MB/已下 MB/文件名/网速 MB/s）+ `CacheStorage/IndexedDB` SHA-256 哈希刷新 + `IndexedDB` 滚动离线日志与前后端合并 `.zip` 导出 + 双通道 WebAudio，13/13 单测通过
- [x] **M6 · HUD (2027 赛场)**（Commit `80660e6`）：2027 官方赛场 HUD、血条/金币/阵地/能量超电/5s 断电红条/模块灯条/F 长按开符/O-H-F1 经济补弹/左下三组键位与双竖线/鼠标触发条/热量准星/小地图公平性/Canvas2D `0x0301` 自定义 UI/两段式结算，16/16 单测通过
- [x] **M7 · Panels & Tools**（Commit `de8b8f4`）：Zustand 全局状态、1,453 键中英双语、主菜单、统一多人联机大厅（聚合 WebRTC+mDNS 与二维码局域网开关）、4 页签设置、多板 MCU 遥测、WSL 外设卡片、VT13 SVG 交互、Canvas2D 多通道示波器、`EngineCapabilities` 能力门禁与 `simmaster://` 唤醒，12/12 单测通过
- [x] **M8 · Mobile & Desktop**（Commit `1cbf023`）：统一 `InputAdapter` + 手游虚拟摇杆与可拖拽缩放改透明度「触控布局编辑器」+ Electron 35 跨平台壳 + `koffi` Win32/POSIX 64B v2 `SimRender` 共享内存桥（含 V8 内存笼兼容与 C++ N-API 参考源码）+ 用户级 `simmaster://` 注册 + 完整离线桌面包脚本，16/16 单测通过

### Wave 2 · 全栈集成、常驻发布与端到端验收（已完成 · 100%）
- [x] **W2-1** 完成 `SimMasterRuntime.ts` + `ArenaViewport.tsx` + `App.tsx` 全栈集成，`tsc --noEmit && vite build` 零错误并原子发布至常驻体验服 `http://0.0.0.0:18080`
- [x] **W2-2** 发布 `.NET 8 SimMaster.Engine` 并打包完整桌面离线包至 `dist-preview/desktop-win-x64/`（含 Electron 35 + Engine + SimRender + 完整便携 Renode 1.17.1 + MuJoCo + 共享压缩资产，预估 ZIP ~336 MiB，零工程脚本混入），`SimMaster.exe --headless-check` 退出码 `0`
- [x] **W2-3** 全仓自动化单测 **128 / 128 全部通过**（Web Vitest 20/20 文件 110 项 + `.NET 8` Engine xUnit 10 项 + Desktop SHM 8 项）
- [x] **W2-4** 端到端实测验收（`scripts/verify-e2e.mjs` + 视觉逐图巡检与热修，8 组高清截图落盘 `tmp/verify/`）：WebGPU 75 FPS 实机渲染、单机免身份建档、身份码复制导入同 ID 验真、自瞄海康低曝光预览、慢机隔离告警、手游横屏触控布局编辑器、诊断 `.zip` 离线打包、实时 `.NET 8` Engine 双端租约无缝接管 + 二进制 SMIC 帧 + 局域网 Web Server 开关实测全过
- [x] **W2-5** 终版 `agents/TODO.md`、`agents/HANDOFF.md`、`agents/REPORT.md` 更新与最终本地提交
