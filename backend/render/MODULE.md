# render

C++17 独立渲染进程。Windows D3D12 和 Linux Vulkan 使用 Diligent Engine + HLSL，macOS 14 及以上 Apple Silicon 使用 Objective-C++ 和 Metal Shading Language。

## 职责边界
- [Render Protocol v2](../../proto/render-v2.md) 由 `ipc/host.cpp` 处理会话，`ipc/payload.cpp` 在原生边界把 Z-up 转为 Y-up（直接保留四元数，消除万向锁）并按 `robot.json` 映射关节，支持最多 64 辆动态战车。首帧使用完整相机与场景。HUD 由 Web 合成。
- `IHostedRenderer` 绑定 Diligent 或 Metal，`IFrameTransport` 选择双槽 SMFB v2 共享内存或 WS 帧。`RpcChannel` 通过独立写线程与 `writeAllV` 异步发送，解耦慢速视口与实时 USB 副相机。`video/` 独立线程使用 Media Foundation、VideoToolbox 或 NVENC（Linux 非 NVIDIA 安全回退 BGRA8）。渲染器仅连接宿主回环端口并监视父进程 EOF。
- 工业副相机复用场景、骨骼、顶层 TLAS（按位掩码隔离主/副 FPV 隐藏节点）与顶视阴影图，跳过平面反射/SMAA/Bloom，独立 ISP 与实时节拍；USB 位姿写入独立 `usbSensor` 槽，按 10..240 FPS 输出 Bayer/BGRA。
- 资产直接读取 `assets/` 或离线缓存，`assets/gltf_io.hpp` 解码 Meshopt/WebP，`assets/robot_manifest.hpp` 复用 MJCF 骨架支点，`core/props_mjcf.cpp` 解析赛场道具关节，`perimeter.glb` 仅渲染不投射阴影/不入光追 BVH。
- `core/venue.hpp` 解析清单场馆、HDR 与可视层。SRF2 模式 5 主视角保留全馆，其余相机独立避让，平面反射跟随对应视角。远景光追采所选场馆的探针。协议脚本加 `--venues` 实测切馆、相机切换、道具灯与低曝光预览。
- 战车仅从车体层读取 `robot.json`、模型、材质与物理关节。`../common/robot_layers.hpp` 统一限制车体引用，启用电控不会改变渲染资源路径。
- Diligent 按 DXGI LUID / Vulkan deviceUUID 选卡，Vulkan 依次尝试 1.3/1.2/1.1 并用时间线信号量等待围栏。独立 Dear ImGui 调试窗由 `RENDER_ENABLE_STANDALONE_UI` 控制（生产构建默认 OFF）。
- `platform/posix.cpp` 统一 Linux/macOS 的 POSIX 套接字、崩溃清理与共享内存逻辑；Metal 按 registryID 选卡并支持离线截图与托管模式。

## 开发与测试
- `node scripts/build-render.mjs --rid windows-x64 --test` 构建并运行全部 CTest（另支持 `linux-x64`、`macos-arm64`），产物位于 `build/<rid>/render/render[.exe]`。
- 联测脚本：`node --experimental-strip-types backend/render/tests/protocol.mjs build/<rid>/render/render[.exe]`（可选 `--shm`、`--video`、`--sustain`、`--asset-view`、`--close-during-stream`；本机验证 Metal 时设 `MTL_DEBUG_LAYER=1`）。
