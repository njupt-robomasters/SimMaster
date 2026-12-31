# web/src/render

可插拔 3D 渲染后端实现层，消费纯数据 `RenderFrameState` 并严格隐藏 Three.js、WebGPU/WebGL2 与本地 `render` 的传输细节。

## 关键入口文件
- `RenderBackendRegistry.ts`：后端工厂注册表，通过动态 `import()` 懒加载 `three-webgpu`、`three-webgl2`、`render-shm`（`wgpu-native` 类型槽位由 `@/contracts/IRenderBackend` 预留）。
- `ThreeJsRenderBackend.ts` 在单个画布上只创建指定的 WebGPU 或 WebGL2 后端。主视口与自瞄工业相机独立曝光，支持 ISP 预设、海康预览与离屏取帧。
- `FramePresentation.ts` 通过 WebGL2 同步对象或 WebGPU 队列确认首帧。丢设备时停止报告就绪，由视口重建。
- `WebGlPostPipeline.ts` 和 `WebGpuNodeMaterials.ts` 在离屏目标预热 Bloom、SMAA 与锐化管线，在下一帧绘制前接管。WebGPU 阴影图由 ShadowNode 原位调整。
- `DecodedAssetPool.ts` 在同一视口按内容哈希共享 Meshopt 解码结果、位图与在途修复。每个设备独立创建纹理、几何体与材质。
- `ArenaSceneManager.ts` / `ArenaEnvironmentAndLighting.ts` / `ArenaPropMaterials.ts` / `PropAssembly.ts` / `props/`：4 赛场与场馆加载、光照与环境贴图、地板标线与反射（`SimulatedFloorReflector.ts`）、基地/前哨/能量机关/补给站/科技核心道具装配与动画及弹丸尾迹（`ProjectileTrailRenderer.ts`）。
- `RobotVisualRig.ts` / `AssetModelLoader.ts`：机器人骨骼、`LI01` 尾灯/按清单挂载点阵装甲、头顶血条驱动与 Meshopt / WebP 模型解码。
- `CoordinateTransform.ts`：唯一逻辑边界变换，将 MuJoCo 右手 Z-up 转为 Three.js 右手 Y-up `(x, z, -y)`。
- `IndustrialCameraStreamer.ts` / `SmicPacker.ts`：副相机低曝光推流与 32 字节小端 `SMIC` 封装；`WebGpuNodeMaterials.ts`：WebGPU TSL 节点材质。
- `RenderShmBackend.ts` 实现光追渲染器的视口。通过 `NativeRenderHost.ts` 获取每个画布独立的会话，匹配相机与场景的首帧上传完成后才允许揭幕。
- `RenderProtocolClient.ts` 按 [Render Protocol v2](../../../proto/render-v2.md) 发送控制消息和 `RenderFrameEncoder.ts` 生成的 SRF2。未提交的帧不推进增量基线。原生副相机由渲染器写入引擎共享内存。
- `VideoFrameTransport.ts` 使用 WebCodecs 解码 H.264 / HEVC。`RenderFrameTransport.ts` 提供浏览器 BGRA8 回退和 Electron SMFB 双槽共享内存。`ShmWebGlBlitter.ts` 持有 WebGL2 纹理，支持预加载脚本直传，恢复上下文后重新请求完整帧。

## 契约与不变量
- 基地与前哨站血条交替写入两个像素缓冲，每个灯柱保留独立的纹理和程序缓存键。伤害、易主或开合只更新纹理数据。
- 能量机关预热每片扇叶与靶心的独立纹理。双队共用只读图案，分别选择进度，命中与换片只更新像素，熄灭时保留绑定。
- 弹体与拖影按容量初始化 WebGPU 矩阵数组，按实际弹数绘制。WebGL2 只在绘制期间覆盖 `mesh.count`，并按可见行更新飞行矩阵和颜色。
- 枪口零龄弹只画球，主副相机用各自快门裁剪同一段已飞轨迹。按投影球径与拖尾长度计算透光率。SRF2 同步最多 50 ms 的弹龄。
- `RestingProjectileBuffer.ts` 复用固定尺寸实例矩阵，位置、相机距离缩放或隐藏状态变化时才标记上传范围。两种 42 mm 外观合用一份静止数量预算。
- 严格实现 `@/contracts/IRenderBackend`，严禁将 Three.js 对象或 Y-up 坐标泄漏回 `sim/`、`net/` 或 `ui/`。

## 依赖边界与测试
- **上游依赖**：`@/contracts`、`three`、`meshoptimizer`。
- **禁止依赖**：不依赖 `sim/`、`net/`、`store/` 或 React UI。
- **测试**：`{CoordinateTransform,FloorPrintAndArena,ProjectileTrailRenderer,PropAssembly,RenderBackendRegistry,RenderShmBackend,ShmWebGlBlitter,SmicPacker}.test.ts` 与 `__tests__/`。
