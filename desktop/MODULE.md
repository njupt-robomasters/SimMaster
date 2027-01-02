# desktop

基于 Electron 35 的跨平台桌面壳（Windows / Linux / macOS Apple Silicon），承载统一前端窗口、本地引擎生命周期管理、`simmaster://` 协议唤醒、显卡检测与原生 `render` 共享内存桥。

## 关键入口文件
- `src/main.cjs` 负责 Electron 启动顺序（先单实例锁后日志与 GPU 探测）、禁用后台节流与 Win11 EcoQoS、全量 13 路 `fromMainFrame` IPC 校验和退出清理。
- `src/desktop-window.cjs` 创建窗口、拦截 `will-navigate`/`will-redirect`/`will-frame-navigate`、限制外链为 `https:` 并加载前端。`src/desktop-protocol.cjs` 注册 `simmaster://` 并按序交付深链（支持 macOS `whenReady` 前排队）。
- `src/embedded-engine.cjs` 托管内置引擎（匿名 `stdin` 传 64 位会话令牌 `--session-token-stdin`，保留管道监听 EOF）、POSIX 进程组清理（Linux + macOS）与 `StringDecoder` 有界日志。
- `src/preload.cjs`：经 `contextBridge` 暴露 `window.simmasterDesktop`（含 `webUtils.getPathForFile`、WebGPU 恢复、SHM 帧与 MCU 位姿读取、更新与深链），与 `web/src/contracts/DesktopBridge.ts` 单源同步。
- `src/room-exit.cjs` 串行处理关窗、退出与更新重启，支持渲染无响应/失败脱困。
- `src/shm-ffi.cjs` 提供进程级单例 `koffi` 绑定（`void RtlMoveMemory`）、显式 ARM64 Acquire 屏障（`Atomics.load`）及与 C++ `mapping.hpp` 一致的 POSIX 临时目录解析；供 `src/shm-bridge.cjs`（SMFB v2）与 `src/pose-shm-bridge.cjs`（SMP1）共用。`src/shm-frame.cjs` 解析校验 64 B v2 `SMFB` 头。
- `src/config.cjs`：CLI 参数解析（含 `--config-dir`/`--log-dir`/`--cache-dir`/`--url`/`--engine-path`/`--no-engine`/`--headless=new`/`--headless-check`）、`resolveInstallRoot`（macOS 返回 `.app` 根）、全平台只读安装目录 `appData` 回退与配置原子持久化。
- `src/linux-gpu.cjs` 逐卡隔离枚举原生 Linux DRM 设备；`src/platform/index.cjs` 与 `src/platform/wsl/gpu.cjs` 隔离 WSLg DXCore 适配器探测、`GALLIUM_THREAD=0`、子串归一化与双独显优选。
- `src/gpu-health.cjs` 记录图形状态与进程退出，瞬态查询失败不锁死重试。`src/logger.cjs` 异步缓冲批量写盘（2 MB 轮转，7 天 / 10 MB 清理），退出前同步刷盘。
- `src/desktop-updates.cjs` 与 `src/updater.cjs`、`update-release.cjs`、`update-transfer.cjs`（滑动空闲超时）、`update-archive.cjs`（复用 ZIP 句柄、保护 macOS `.app` 根）、`update-swap.cjs`（Windows 绝对路径 PowerShell、macOS `.app` 原子替换、隔离日志与回滚参数保留）构成 fail-closed 自动更新管线。
- `src/types.d.ts` 重导出 `web/src/contracts/DesktopBridge.ts`；`scripts/build-desktop.cjs` 校验全部源码语法并运行全部 `test/*.test.cjs`。

## 契约与不变量
- 只从 `resources/engine/` 启动内置宿主，通过 `--session-token-stdin` 传递私有凭据，凭据不入命令行与日志；引擎不继承壳的显卡覆盖。
- Electron 在 ready 前设置 `userData`/`sessionData`/日志/缓存路径。Windows 与 Linux 取程序同级 `user_data/`，macOS 取 `.app` 外部同级，只读目录全平台回退 `appData/SimMaster/<ver>`；更新与回滚保留该目录。
- macOS 支持 WebGPU、WebGL2 及原生 Metal 光追；`SimMaster.app/Contents/Resources/` 内含 `app/web/`、`engine/runtime/` 与许可证，独立的 `openocd_proxy/` 置于桌面包根（`engine/` 内不重复放置），更新在 `.app` 同级隐藏目录完成包级原子替换。
- SMFB v2（`0x534D4642`）与 SMP1（`0x31504D53`）读端均在前后验序间插入显式 Acquire 屏障，防 ARM64 撕裂读。
- 桌面壳不承载物理、裁判或联机业务逻辑，所有重计算下沉至 `web/` 或 `backend/engine`。

## 依赖边界与测试
- **运行时依赖**：`electron`、`koffi`；图标归 `desktop/resources/`；加载 `build/web/` 与 `build/<rid>/engine/engine/`。
- `pnpm --filter @simmaster/desktop build` 与 `test` 均运行全量 `test/*.test.cjs`（含 `desktop-bridge-contract.test.cjs` 跨端键集合 100% 校验）；[打包与验收](../docs/specs/MCU-DESKTOP.md)使用 `scripts/package-desktop.mjs`。
