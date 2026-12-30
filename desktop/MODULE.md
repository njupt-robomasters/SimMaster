# desktop

基于 Electron 35 的跨平台桌面壳（Windows / Linux / macOS Apple Silicon），承载统一前端窗口、本地引擎生命周期管理、`simmaster://` 协议唤醒、显卡偏好与原生 `render` 共享内存桥。

## 关键入口文件
- `src/main.cjs`：Electron 主进程入口，实现单实例锁、禁用后台节流（Windows EcoQoS / 渲染器后台降频）、嵌入式 `SimMaster.Engine` 子进程拉起、用户级 `simmaster://` 深链注册与 IPC 路由。
- `src/preload.cjs`：通过 `contextBridge` 向前端安全暴露 `window.simmasterDesktop` 桥接 API（显卡电源偏好与重启确认、WebGPU 恢复、SHM 帧读取、深链监听、全局按键拦截、本地引擎端点查询）。
- `src/room-exit.cjs` 串行处理关窗、退出、选卡重启与更新重启。房内由渲染端确认并等待主动退房或移交，之后才继续原退出流程。
- `src/pose-shm-bridge.cjs` 通过 koffi 只读映射本机 MCU 位姿，复制前后验序，再由 preload 同步返回标量。
- `src/shm-bridge.cjs`：基于 `koffi` FFI 的跨平台共享帧内存只读映射器（Windows `OpenFileMappingW`/`MapViewOfFile`、Linux 与 macOS `shm_open`/`mmap`），字节级解析 64 字节 v2 `SMFB` 双缓冲帧头并安全拷贝至 V8。
- `src/config.cjs`：CLI 参数解析（`--config-dir`/`--log-dir`/`--url`/`--no-engine`）、`simmaster://` 深链解析、GPU 开关/环境变量构建与配置原子持久化。
- `src/linux-gpu.cjs` 核对 DRM 设备、驱动和 PCI 地址。Linux 默认自动，仅在选择高性能且确认双卡时为 Chromium 启用 PRIME。引擎子进程不继承壳的显卡覆盖。
- `src/gpu-health.cjs` 记录图形状态与进程退出。WebGPU 首帧前同步落盘，正常提交或取消后清除标记。异常恢复使用 WebGL2，手动选择 WebGPU 可重试。
- `src/logger.cjs`：桌面壳滚动日志（对齐 `YYYY-MM-DD HH:mm:ss.SSS LEVEL [DESKTOP]` 格式，单文件 2 MB 轮转，默认 7 天 / 10 MB 自动清理）。
- `src/updater.cjs`：GitHub Releases 自动更新检查、流式下载、SHA-256 校验、内置 ZIP 解压暂存（`.update/`）与安全备份替换（`.prev-backup/`）。
- `src/types.d.ts` 声明 `window.simmasterDesktop` 类型。`scripts/build-desktop.cjs` 检查语法和测试，仓库根目录的 [package-desktop.mjs](../scripts/package-desktop.mjs) 组装各平台便携包。

## 契约与不变量
- `EngineCapabilities` 报告 MCU、调试和渲染能力。只从 `resources/engine/` 启动内置宿主，宿主按自身位置发现各运行时。
- Electron 在 ready 之前设置 `userData`、`sessionData`、日志和缓存路径。Windows 与 Linux 取程序同级 `user_data/`，macOS 在应用外部，无法写入时按发布版本回退到 Application Support。更新和回滚跳过便携数据。
- macOS 支持 WebGPU、WebGL2 及通过引擎启动的原生 Metal 光追渲染器。`SimMaster.app/Contents/Resources/` 内含 `app/web/`、`runtime/` 与许可证。包根 `openocd_proxy` 为指向应用内调试桥的相对符号链接。
- 共享内存帧头严格对齐 `backend/render/platform/host.hpp`（64 字节 v2 `SMFB`，`0x534D4642`）。
- 预加载脚本可同时持有新旧两个 SMFB 映射。V8 双槽缓存以发布序号和写入起始序号复验，上传前再核对 `switchEpoch` 与 `cameraSeq`。拒收后清空回放引用，以免旧帧戳配上被覆盖的像素。
- 隔离世界直接上传页面已绑定的 WebGL2 纹理，页面接收尺寸、格式、帧戳和上传状态。Canvas2D 路径通过 `contextBridge` 获取像素。映射失败时同一原生会话可切换到 WS 帧流。
- 桌面壳不承载物理、裁判或联机业务逻辑，所有重计算下沉至 `web/` 或 `backend/engine`。

## 依赖边界与测试
- **运行时依赖**：`electron`、`koffi`；图标资源归 `desktop/resources/`；加载构建后的 `build/web/` 与 `build/engine/<rid>/engine/`。
- 通过 `pnpm --filter @simmaster/desktop test` 覆盖 `test/gpu.test.cjs`、`test/shm-bridge.test.cjs`、`test/shm-frames.test.cjs`、`test/updater.test.cjs` 与 `test/logger.test.cjs`。
- [打包与验收](../docs/specs/MCU-DESKTOP.md)使用 `scripts/package-desktop.mjs`。在已打包桌面执行 `node scripts/verify-mcu-desktop.mjs --package latest`，核验首次启动和换车、VT13、闭环遥测和示波器 CSV。
