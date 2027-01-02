# web/src/render

可插拔 3D 渲染后端实现层，仅消费纯数据 `RenderFrameState`，严禁将 Three.js 对象或 Y-up 坐标泄漏回上游业务域。

## 关键入口文件
- `RenderBackendRegistry.ts`：动态懒加载 `three-webgpu`、`three-webgl2`、`render-shm`（`wgpu-native` 由 `@/contracts/IRenderBackend` 预留）。
- `ThreeJsRenderBackend.ts` & `three/`：单画布创建 WebGPU/WebGL2 后端、设备/视口/帧率相位限帧与预热（`ScenePrewarm`、`SceneCompilation`、`EmitterToneMapping`）；`FramePresentation.ts` 按场景与尺寸确认首帧。
- `WebGlPostPipeline.ts`、`WebGpuNodeMaterials.ts` & `nodes/`：离屏 HDR 预热 Peak-Channel Bloom、SMAA 与锐化（`bloom: false` 无特效时旁路直出），WebGPU 阴影图由 `ShadowNode` 原位调整。
- `AssetModelLoader.ts`、`DecodedAssetPool.ts` & `model/`：按内容哈希共享 Meshopt 解码与位图、自愈损坏缓存并管理外部贴图与 HDR。
- `ArenaSceneManager.ts`、`ArenaEnvironmentAndLighting.ts`、`scene/` & `lighting/`：并行加载赛场、春茧/`none` 场馆（`VenueLayers.ts`）与顶光灯阵。
- `scene/ArenaProps.ts`、`PropAssembly.ts`、`assembly/`、`ArenaPropMaterials.ts`、`props/`、`ProjectileTrailRenderer.ts`、`RestingProjectileBuffer.ts`：驱动五大道具灯效与双口径弹丸实例池。
- `RobotVisualRig.ts` & `rig/`：按车体清单挂载点阵装甲、`LI01` 尾灯、头顶血条与接触阴影（不读 `local/` 扩展）。
- `CoordinateTransform.ts`：唯一逻辑边界变换（MuJoCo Z-up → Three.js Y-up `(x, z, -y)`）。
- `IndustrialCameraStreamer.ts`、`industrial/`、`SmicPacker.ts`：独立低曝光自瞄相机（禁 Bloom/3D 指示器）与 `SMIC` 推流。
- `RenderShmBackend.ts`、`NativeRenderHost.ts`、`RenderProtocolClient.ts`、`RenderFrameEncoder.ts`、`VideoFrameTransport.ts`、`RenderFrameTransport.ts`、`ShmWebGlBlitter.ts`：按 [Render Protocol v2](../../../proto/render-v2.md) 驱动原生光追（Electron SMFB / Web WebCodecs H.264/HEVC / BGRA8 回退）。

## 契约与不变量
- **视觉真源与材质单源**：Web 与原生光追统一对齐 `refs/` 实拍场馆照片（无隐藏 Bloom 缩放魔数）；场地质感与战车外观由资产 `materials.json` 单源定义，前端严禁按 CAD 零件名硬编码覆写。
- 基地/前哨/能量机关动态贴图使用独立双缓冲 `DataTexture`（仅 WebGPU 启用 `customProgramCacheKey`），严禁共享 `1×1` 占位白图投毒；`InstancedMesh` 首帧前按固定容量初始化。
- 预热仅在同步编译区间切离屏目标，等待前必还原；首帧须匹配当前地图、尺寸与 `switchEpoch`；场馆 HDR 按摘要复用，WebGPU 延后 2 rAF 释放旧资源。

## 依赖边界与测试
- **上游**：`@/contracts`、`@/platform`、`three`、`meshoptimizer`。禁止依赖 `sim/`、`net/`、`store/` 或 React UI。
- **测试**：同目录 `*.test.ts`、`__tests__/` 及 `scene/`、`rig/`、`model/` 测试。
