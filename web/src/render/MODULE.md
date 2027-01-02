# web/src/render

可插拔 3D 渲染后端实现层，消费纯数据 `RenderFrameState` 并严格隐藏 Three.js、WebGPU/WebGL2 与本地 `render` 的传输细节。

## 关键入口文件
- `RenderBackendRegistry.ts`：后端工厂注册表，通过动态 `import()` 懒加载 `three-webgpu`、`three-webgl2`、`render-shm`（`wgpu-native` 类型槽位由 `@/contracts/IRenderBackend` 预留）。
- `ThreeJsRenderBackend.ts` 在单个画布上只创建指定的 WebGPU 或 WebGL2 后端。`three/` 管理设备、帧统计、视口与后处理，按画质和场景复用预热缓存。
- `FramePresentation.ts` 按场景和绘图尺寸确认首帧。WebGL2 同步对象和 WebGPU 队列只能确认当前代次，离屏预热不计入呈现。丢设备时停止报告就绪，由视口重建。
- `three/ScenePrewarm.ts` 在异步编译交出控制权前归还渲染目标，`SceneCompilation.ts` 在每片任务结束时还原可见性。用 `node scripts/star-e2e/run.mjs soloMaps roomMaps trioMaps` 在 WebGPU 主机复查切图与画布更新。
- `WebGlPostPipeline.ts` 和 `WebGpuNodeMaterials.ts` 在离屏目标预热 Bloom、SMAA 与锐化管线，在下一帧绘制前接管。`nodes/` 管理全分辨率离屏处理。WebGPU 阴影图由 ShadowNode 原位调整。
- `DecodedAssetPool.ts` 在同一视口按内容哈希共享 Meshopt 解码结果、位图与在途修复。每个设备独立创建纹理、几何体与材质。
- `AssetModelLoader.ts` 统一加载模型、贴图和文本。`model/` 解析资产地址、修复损坏缓存，并为 GLB 内嵌图像、外部贴图和 HDR 管理解码与释放。
- `ArenaSceneManager.ts` 协调赛场与场馆切换。`scene/` 负责并行加载、组装、材质标定、地板标线与实验场。`ArenaEnvironmentAndLighting.ts` 与 `lighting/` 管理灯阵、阴影和环境贴图。
- `scene/ArenaProps.ts` 挂接五类道具，`PropAssembly.ts` 求解 MJCF 关节，`assembly/`、`ArenaPropMaterials.ts` 与 `props/` 按装配和运动阶段驱动材质与灯效，`ProjectileTrailRenderer.ts` 绘制弹丸和尾迹。
- `RobotVisualRig.ts` 按机器人 ID 同步实例。`rig/` 解析车型清单、挂载骨骼和点阵装甲，驱动 `LI01` 尾灯、头顶血条与接触阴影。
- `rig/RobotProfile.ts` 按 [车体路径契约](../contracts/RobotAssetPaths.ts) 加载清单指定的模型、材质和 MJCF。缺失物理文件时报告加载失败，不读取车型的 `local/` 扩展。
- `CoordinateTransform.ts`：唯一逻辑边界变换，将 MuJoCo 右手 Z-up 转为 Three.js 右手 Y-up `(x, z, -y)`。
- `IndustrialCameraStreamer.ts` 负责工业相机推流。`industrial/` 让预览与取帧共用曝光和 ISP，处理 WebGL2 PBO 与 WebGPU 双槽读回、Bayer 转换和视频编码。`SmicPacker.ts` 封装 32 字节小端 `SMIC` 帧头。
- `RenderShmBackend.ts` 实现光追渲染器的视口。通过 `NativeRenderHost.ts` 获取每个画布独立的会话，匹配相机与场景的首帧上传完成后才允许揭幕。
- `RenderProtocolClient.ts` 按 [Render Protocol v2](../../../proto/render-v2.md) 发送控制消息和 `RenderFrameEncoder.ts` 生成的 SRF2。未提交的帧不推进增量基线。原生副相机由渲染器写入引擎共享内存。
- `VideoFrameTransport.ts` 使用 WebCodecs 解码 H.264 / HEVC。`RenderFrameTransport.ts` 提供浏览器 BGRA8 回退和 Electron SMFB 双槽共享内存。`ShmWebGlBlitter.ts` 持有 WebGL2 纹理，支持预加载脚本直传，恢复上下文后重新请求完整帧。

## 契约与不变量
- 赛场与地板贴图各缓存两项。切换场馆保留场地、道具和贴图。WebGPU 在新画面提交后再等两个动画帧释放旧资源。
- `scene/VenueLayers.ts` 按 glTF 节点分配看台、场边与高空构件。5 号主相机开启全部场馆层，工业相机独立选层，原生端对应 `backend/render/core/venue.hpp`。场馆 HDR 按内容摘要复用。
- `props/towerOptics.ts` 处理导光柱、竖灯和引导灯。`three/EmitterToneMapping.ts` 统一直出与后处理高光保色。工业相机复用屏幕纹理，按 `ArenaSurfaces` 的原始发光色缩放背景，取帧结束后恢复主视角增益。
- 机器人实例独占动态材质和灯条纹理。切换占位模型保留血条和阴影，模板几何体随车型包释放。
- 基地与前哨站血条交替写入两个像素缓冲，每个灯柱保留独立的纹理和程序缓存键。伤害、易主或开合只更新纹理数据。
- 能量机关预热每片扇叶与靶心的独立纹理。双队共用只读图案，分别选择进度，命中与换片只更新像素，熄灭时保留绑定。
- 弹体与拖影按容量初始化 WebGPU 矩阵数组，按实际弹数绘制。WebGL2 只在绘制期间覆盖 `mesh.count`，并按可见行更新飞行矩阵和颜色。
- 枪口零龄弹只画球，主副相机用各自快门裁剪同一段已飞轨迹。按投影球径与拖尾长度计算透光率。SRF2 同步最多 50 ms 的弹龄。
- `RestingProjectileBuffer.ts` 复用固定尺寸实例矩阵，位置、相机距离缩放或隐藏状态变化时才标记上传范围。两种 42 mm 外观合用一份静止数量预算。
- 严格实现 `@/contracts/IRenderBackend`，严禁将 Three.js 对象或 Y-up 坐标泄漏回 `sim/`、`net/` 或 `ui/`。

## 依赖边界与测试
- **上游依赖**：`@/contracts`、`@/platform`、`three`、`meshoptimizer`。
- **禁止依赖**：不依赖 `sim/`、`net/`、`store/` 或 React UI。
- **测试**覆盖同目录 `*.test.ts` 和 `__tests__/`，另见 `scene/` 的切场与资源回收、`rig/` 的占位切换、`model/` 的外部贴图共享与修复测试。
- 预热只在发起编译时切换离屏目标，等待编译前同步还原。过期回调不得重绑旧场地，首帧必须属于当前地图与绘图缓冲，不能用离屏提交替代。
