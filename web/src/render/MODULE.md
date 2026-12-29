# web/src/render

可插拔 3D 渲染后端实现层，消费纯数据 `RenderFrameState` 并严格隐藏 Three.js、WebGPU/WebGL2 与本地 `render` 共享内存实现细节。

## 关键入口文件
- `RenderBackendRegistry.ts`：后端工厂注册表，通过动态 `import()` 懒加载 `three-webgpu`、`three-webgl2`、`render-shm`（`wgpu-native` 类型槽位由 `@/contracts/IRenderBackend` 预留）。
- `ThreeJsRenderBackend.ts`：Three.js 渲染后端，优先尝试 WebGPU 并自动回退 WebGL2；集成主视口与自瞄工业相机独立曝光/ISP 预设、一键海康预览、Bloom/SMAA 后期与离屏工业相机取帧。
- `ArenaSceneManager.ts` / `ArenaEnvironmentAndLighting.ts` / `ArenaPropMaterials.ts` / `PropAssembly.ts` / `props/`：4 赛场与场馆加载、光照与环境贴图、地板标线与反射（`SimulatedFloorReflector.ts`）、基地/前哨/能量机关/补给站/科技核心道具装配与动画及弹丸尾迹（`ProjectileTrailRenderer.ts`）。
- `RobotVisualRig.ts` / `AssetModelLoader.ts`：机器人骨骼、`LI01` 尾灯/装甲贴纸、头顶血条驱动与 Meshopt / WebP 模型解码。
- `CoordinateTransform.ts`：唯一逻辑边界变换，将 MuJoCo 右手 Z-up 转为 Three.js 右手 Y-up `(x, z, -y)`。
- `IndustrialCameraStreamer.ts` / `SmicPacker.ts`：副相机低曝光推流与 32 字节小端 `SMIC` 封装；`WebGpuNodeMaterials.ts`：WebGPU TSL 节点材质。
- `RenderShmBackend.ts`：Electron 本地光追渲染器共享帧内存（`SMFB`）渲染后端。
- `ShmWebGlBlitter.ts` 持有 WebGL2 纹理，支持预加载脚本直传与 IPC 字节上传。切换时复用纹理定格，恢复上下文后重建资源并请求最近完整帧。

## 契约与不变量
- 严格实现 `@/contracts/IRenderBackend`，严禁将 Three.js 对象或 Y-up 坐标泄漏回 `sim/`、`net/` 或 `ui/`。

## 依赖边界与测试
- **上游依赖**：`@/contracts`、`three`、`meshoptimizer`。
- **禁止依赖**：不依赖 `sim/`、`net/`、`store/` 或 React UI。
- **测试**：`{CoordinateTransform,FloorPrintAndArena,ProjectileTrailRenderer,PropAssembly,RenderBackendRegistry,SmicPacker}.test.ts` 与 `__tests__/`。
