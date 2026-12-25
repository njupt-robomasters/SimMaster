# web/src/render

可插拔 3D 渲染后端实现层，消费纯数据 `RenderFrameState` 并严格隐藏 Three.js、WebGPU/WebGL2 与本地 `SimRender` 共享内存实现细节。

## 关键入口文件
- `RenderBackendRegistry.ts`：后端工厂注册表（`three-webgpu`、`three-webgl2`、`simrender-shm`、`wgpu-native` 预留槽）。
- `ThreeJsRenderBackend.ts`：Three.js 渲染后端，优先尝试 WebGPU 并自动回退 WebGL2；集成主视口与自瞄工业相机独立曝光/ISP 预设、一键海康预览、Bloom/SMAA 后期与离屏工业相机取帧。
- `ArenaSceneManager.ts` / `PropAssembly.ts` / `RobotVisualRig.ts` / `AssetModelLoader.ts`：4 赛场与场馆加载、地板标线合成、基地/前哨/能量机关/补给站道具运动、机器人骨骼与 `LI01` 尾灯/装甲贴纸驱动、Meshopt 解码。
- `CoordinateTransform.ts`：唯一逻辑边界变换，将 MuJoCo 右手 Z-up 转为 Three.js 右手 Y-up `(x, z, -y)`。
- `IndustrialCameraStreamer.ts` / `SmicPacker.ts`：副相机低曝光推流与 32 字节小端 `SMIC` 封装；`WebGpuNodeMaterials.ts`：WebGPU TSL 节点材质。
- `SimRenderShmBackend.ts` / `WgpuBackendSlot.ts`：Electron 共享内存帧渲染后端与未来 `wgpu` 能力槽位。

## 契约与不变量
- 严格实现 `@/contracts/IRenderBackend`，严禁将 Three.js 对象或 Y-up 坐标泄漏回 `sim/`、`net/` 或 `ui/`。

## 依赖边界与测试
- **上游依赖**：`@/contracts`、`three`、`meshoptimizer`。
- **禁止依赖**：不依赖 `sim/`、`net/`、`store/` 或 React UI。
- **测试**：`{CoordinateTransform,FloorPrintAndArena,PropAssembly,RenderBackendRegistry,SmicPacker}.test.ts`。
