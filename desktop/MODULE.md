# desktop

基于 Electron 35 的跨平台桌面壳（Windows / Linux / macOS Apple Silicon），承载统一前端窗口、本地引擎生命周期管理、`simmaster://` 协议唤醒、显卡检测与原生 `render` 共享内存桥。

## 关键入口文件
- `src/main.cjs` 负责 Electron 启动顺序、单实例锁、禁用后台节流与 Windows EcoQoS、主窗口 IPC 和退出清理。
- `src/desktop-window.cjs` 创建窗口、限制导航、处理全局按键并加载前端。`src/desktop-protocol.cjs` 注册 `simmaster://`，按接收顺序交付待处理的深链。
- `src/embedded-engine.cjs` 托管内置引擎、解析私有端点、请求清缓存并管理进程退出。主窗口就绪后由 IPC 补发端点。macOS 也直接带参运行 `resources/engine/SimMaster.Engine`，不经独立版 Finder 启动器。
- `src/preload.cjs`：通过 `contextBridge` 向前端安全暴露 `window.simmasterDesktop` 桥接 API（WebGPU 恢复、SHM 帧读取、深链监听、全局按键拦截、本地引擎端点查询）。
- `src/room-exit.cjs` 串行处理关窗、退出与更新重启。房内由渲染端确认并等待主动退房或移交，之后才继续原退出流程。
- `src/pose-shm-bridge.cjs` 通过 koffi 只读映射本机 MCU 位姿，复制前后验序，再由 preload 同步返回标量。
- `src/shm-bridge.cjs` 通过 `koffi` 只读映射共享帧内存并管理 V8 缓冲区。`src/shm-frame.cjs` 解析和校验 v2 `SMFB` 帧头、选择双缓冲槽并整理像素行。
- `src/config.cjs`：CLI 参数解析（`--config-dir`/`--log-dir`/`--url`/`--no-engine`）、`simmaster://` 深链解析、GPU 开关/环境变量构建与配置原子持久化。
- `src/linux-gpu.cjs` 核对原生 Linux DRM 设备、驱动与 PCI 地址；仅在确认双卡时为 Chromium 启用 PRIME，并提供无 `NoNewPrivs` 重启。
- `src/platform/index.cjs` 与 `src/platform/wsl/gpu.cjs` 提供统一平台 GPU 策略门面与 WSL 独立平台层；WSLg 下经 `/dev/dxg` + `libdxcore.so` 枚举硬件适配器，注入 `GALLIUM_THREAD=0`、双卡独显 `MESA_D3D12_DEFAULT_ADAPTER_NAME` 与 X11 ANGLE `gl-egl` 开关。引擎子进程不继承壳的显卡覆盖。
- `src/gpu-health.cjs` 记录图形状态与进程退出。WebGPU 首帧前同步落盘，正常提交或取消后清除标记。异常恢复使用 WebGL2，手动选择 WebGPU 可重试。
- `src/logger.cjs`：桌面壳滚动日志（对齐 `YYYY-MM-DD HH:mm:ss.SSS LEVEL [DESKTOP]` 格式，单文件 2 MB 轮转，默认 7 天 / 10 MB 自动清理）。
- `src/desktop-updates.cjs` 协调更新状态、下载进度、手动下载与退房后重启。`src/updater.cjs` 提供更新 API，管理安装目录、暂存与清理。
- `src/update-release.cjs` 选择 GitHub Releases 版本和平台包，`update-transfer.cjs` 流式下载并校验 SHA-256，`update-archive.cjs` 解压 ZIP 并为打包验收提供单文件元数据读取，`update-swap.cjs` 生成并启动替换和回滚脚本。
- `src/types.d.ts` 声明 `window.simmasterDesktop` 类型。`scripts/build-desktop.cjs` 检查语法和测试，仓库根目录的 [package-desktop.mjs](../scripts/package-desktop.mjs) 组装各平台便携包。

## 契约与不变量
- `EngineCapabilities` 报告 MCU、调试和渲染能力。只从 `resources/engine/` 启动内置宿主，宿主按自身位置发现各运行时。
- Electron 在 ready 之前设置 `userData`、`sessionData`、日志和缓存路径。Windows 与 Linux 取程序同级 `user_data/`，macOS 在应用外部，无法写入时按发布版本回退到 Application Support。更新和回滚跳过便携数据。
- macOS 支持 WebGPU、WebGL2 及通过引擎启动的原生 Metal 光追渲染器。`SimMaster.app/Contents/Resources/` 内含 `app/web/`、`engine/runtime/` 与许可证；独立的 `openocd_proxy/` 置于桌面包根（`engine/` 内不重复放置）。
- 共享内存帧头严格对齐 `backend/render/platform/host.hpp`（64 字节 v2 `SMFB`，`0x534D4642`）。
- 预加载脚本可同时持有新旧两个 SMFB 映射。V8 双槽缓存以发布序号和写入起始序号复验，上传前再核对 `switchEpoch` 与 `cameraSeq`。拒收后清空回放引用，以免旧帧戳配上被覆盖的像素。
- 隔离世界直接上传页面已绑定的 WebGL2 纹理，页面接收尺寸、格式、帧戳和上传状态。Canvas2D 路径通过 `contextBridge` 获取像素。映射失败时同一原生会话可切换到 WS 帧流。
- 桌面壳不承载物理、裁判或联机业务逻辑，所有重计算下沉至 `web/` 或 `backend/engine`。

## 依赖边界与测试
- **运行时依赖**：`electron`、`koffi`；图标资源归 `desktop/resources/`；加载构建后的 `build/web/` 与 `build/<rid>/engine/engine/`。
- `pnpm --filter @simmaster/desktop test` 运行 `test/*.test.cjs`，覆盖主进程与预加载 IPC、私有引擎端点、深链、退房、GPU、共享内存、缓存、日志、更新与回滚。
- [打包与验收](../docs/specs/MCU-DESKTOP.md)使用 `scripts/package-desktop.mjs`。在已打包桌面执行 `node scripts/verify-mcu-desktop.mjs --package latest`，核验首次启动和换车、VT13、闭环遥测和示波器 CSV。
