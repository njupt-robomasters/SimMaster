# render

C++17 独立渲染进程。Windows D3D12 和 Linux Vulkan 使用 Diligent Engine + HLSL，macOS 14 及以上 Apple Silicon 使用 Objective-C++ 和 Metal Shading Language。

## 职责边界
- [Render Protocol v2](../../proto/render-v2.md) 由 `ipc/host.cpp` 处理会话，`ipc/payload.cpp` 在原生边界把 Z-up 转为 Y-up 并按 `robot.json` 映射关节。首帧使用完整相机与场景。HUD 由 Web 合成。
- `IHostedRenderer` 绑定 Diligent 或 Metal，`IFrameTransport` 选择双槽 SMFB 共享内存或 WS 帧。`video/` 独立线程使用 Media Foundation、VideoToolbox、NVENC 或 VA-API。WebCodecs 优先硬解，异常时重选 BGRA8。渲染器仅连接宿主提供的回环端口，监视父进程 EOF。通过 `frame.stats` 报告帧间隔及渲染耗时。
- 工业副相机复用场景和骨骼，同档光追、阴影、反射和抗锯齿，独立 ISP、真实实时节拍与历史。仅在 USB 开流时无阻塞读取最新位姿快照，按 10..240 FPS 独立真实实时输出并将 Bayer 或 BGRA 槽直接写入 Engine 共享内存。
- 资产直接读取 `assets/` 或 Engine 提供的离线缓存，`assets/gltf_io.hpp` 解码 Meshopt、WebP，`assets/robot_manifest.hpp` 复用 MJCF 骨架支点与材质绑定，`core/props_mjcf.cpp` 解析赛场道具关节。
- `core/venue.hpp` 解析清单场馆、HDR 与可视层。SRF2 模式 5 主视角保留全馆，其余相机独立避让，平面反射跟随对应视角。远景光追采所选场馆的探针。协议脚本加 `--venues` 实测切馆、相机切换、道具灯与低曝光预览。
- 战车仅从车体层读取 `robot.json`、模型、材质与物理关节。`../common/robot_layers.hpp` 统一限制车体引用，启用电控不会改变渲染资源路径。
- Diligent 在 DXGI LUID 或 Vulkan deviceUUID 选卡后核对实际设备，Vulkan 依次尝试 1.3、1.2、1.1。WARP 和 Lavapipe 仅供显式 `--allow-software-adapter` 诊断。Windows/Linux 保留独立调试窗口。
- `platform/` 下窗口事件、设备创建和系统监测各自独立，跨平台共用 `window_input.hpp` 与 `diligent_log.hpp`。Diligent 的场景导入、调试选项和后处理分别由 `assets/gltf_scene.cpp`、`pipeline/panel_options.cpp` 和 `pipeline/post_processing.cpp` 管理。
- Metal 按 registryID 选卡，通过离屏 HDR、MSAA、反向深度与异步双槽缓冲区读回。支持硬件光追的 GPU 在主副视口查询场地加速结构；无法启用时使用光栅阴影并报告降级。macOS 提供托管和离线截图模式。
- 渲染后端共用线性 HDR 场馆探针、曝光与快门换算、材质参数、GGX 及 AgX 色调映射。校色时固定同一 RenderFrameState，检查模型默认材质、橡胶、车号、灯条与场地各自的明暗分布。
- 便携构建不依赖未公开的 DiligentCorePro Metal 模块。着色器与画质配置由 CMake 内嵌。

## 开发与测试
- `node scripts/build-render.mjs --rid macos-arm64 --test` 构建并运行 CTest，另支持 `windows-x64`、`linux-x64`，产物位于 `build/render/<rid>/render[.exe]`。
- 在仓库根目录运行 `node --experimental-strip-types backend/render/tests/protocol.mjs build/render/macos-arm64/render --shm`。Web 帧编码器与真实产物联测相机、硬件 ID、42/17 mm、材质、道具、换场和工业预览，截图位于 `tmp/render-protocol/render-<pid>/`。本机验证 Metal 时设置 `MTL_DEBUG_LAYER=1`。SHM 测试需要桌面依赖 koffi，`--video` 加测本机硬编与回退。Linux 构建需 `libva-dev libffmpeg-nvenc-dev` 头文件，运行时按需加载驱动。
- `--asset-view=<目录>` 联测仅含指定赛场和车型的缓存视图，`--close-during-stream` 检查读回中止后进程正常退出。主、副相机均核对落地 8 秒后的 42 mm 发光弹和白球。
- 净空后单独执行 `--sustain`。脚本串行提交相机变化的 SRF2 帧，通过回环套接字读取 SMFB 像素，预热 30 帧后记录 600 帧至 `sustain.json`。该测试含 GPU 读回与本地传输，不含浏览器、Engine WebSocket 和 HUD。
