# render

基于 C++17 / HLSL + Diligent Engine（D3D12 / Vulkan / Metal 预留）的双模高真实度渲染引擎，支持硬件 Inline RayQuery 实时光线追踪。

## 职责边界
- **双模与托管会话**（`main.cpp`、`ipc/hosted_session.cpp`）通过 `--host-port` 选择独立或离屏托管模式。双槽异步回读、平台围栏和 TDR 检测配合每帧优先处理 RPC，输出帧率及 P95、P99 和 1% 低帧率。
- **工业相机**（`ipc/industrial.cpp`）按最新挂点和独立曝光节拍领用离屏目标（硬件光追上限 60 FPS，GPU 积压时退到 30 FPS），复用场景与骨骼，前向单采样着色，GPU 围栏完成后发布带仿真时戳的 BGRA8 图像。
- **高精度帧节拍与多刷新率**（`platform/{win,linux,macos}.cpp`、`core/options.cpp`、`pipeline/overlay.cpp`）：Windows 采用 `CreateWaitableTimerEx(HIGH_RESOLUTION)` + 亚毫秒自旋，Linux 采用 `clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME)` + `sched_yield` 自旋；按 30、60、120 FPS 限帧，按视口物理像素输出。
- **模块化渲染、无限平地与 3D 空间血条**（`core/`、`assets/`、`pipeline/`、`shaders/`）按通道并行编译 HLSL，共享材质、光照与帧常量。支持 4 赛场（`rmuc2027_7v7` / `rmul2027_3v3` / `rmul2027_1v1` / `lab_flat`）按需加载与热切与独立体育馆 `assets/venues/default_studio/`；`lab_flat` 无围墙着色器解析滤波无限抗锯齿网格；后处理前叠加带深度遮挡与离线灰显的机器人头顶 3D 空间血条；共用 `assets/arenas/manifest.json` + [`cmake/render_settings.json`](cmake/render_settings.json) + `assets/i18n/{zh-CN,en-US}.json`。
- **赛场道具**由 `core/props_mjcf.cpp` 解析标准 [props.xml](../../assets/arenas/rmuc2027_7v7/physics/props.xml)，按父子层级复合关节位姿。场地与道具 GLB 共享 STEP 版本校验，独立和托管模式共用同一变换路径。
- **平台隔离**（`platform/`）由 `platform/common.cpp` 处理共享帧发布和父进程 EOF，`platform/posix.cpp` 复用映射与管道。原生 API 收口到各端实现。Vulkan 从 1.3 降至 1.2 或 1.1，光追管线失败后记录警告并回退光栅。WARP 和 Lavapipe 需显式传入 `--allow-software-adapter`。

## 依赖方向
- 运行素材来自 `assets/`（赛场、双语资源、场馆和机器人）。画质设置由 CMake 通过 `cmake/embed_render_settings.py` 将 `cmake/render_settings.json` 在编译期内嵌，构建依赖缓存默认位于 `tools/cache/`。
- 由 `SimMaster.Engine` 的 [`RenderProcessManager.cs`](../SimMaster.Engine/Services/RenderProcessManager.cs) 通过 4 字节小端长度前缀 JSON-RPC 2.0、64 字节 v2 `SMFB` 共享帧内存、日志与子进程生命周期四通道托管，亦可独立启动调试。

## 开发与测试
- 构建见 [README.md](../../README.md) 与 [`scripts/build-render.mjs`](../../scripts/build-render.mjs)（输出 `build/render/<rid>/`）。托管与资产兼容性测试见 [`EngineWebSocketIntegrationTests.cs`](../SimMaster.Engine.Tests/EngineWebSocketIntegrationTests.cs)，道具运动对齐测试见 [`ArenaPropsControlParity.test.ts`](../../web/src/sim/__tests__/ArenaPropsControlParity.test.ts)。
