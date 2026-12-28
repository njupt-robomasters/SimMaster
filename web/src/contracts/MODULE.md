# web/src/contracts

全前端零副作用纯类型与协议常量契约层，是 `web/` 内部跨模块通信及与 `backend/SimMaster.Engine`、`proto/` 同步的唯一真源。

## 关键入口文件
- `EngineCapabilities.ts`：运行时能力表 `EngineCapabilities`（`DEFAULT_WEB_CAPABILITIES`）、会话模式 `SessionMode` 与单一操作权租约 `ControlLeaseState`。
- `IRenderBackend.ts`：纯数据渲染帧 `RenderFrameState`、`IRenderBackend` 接口、后端槽位（`three-webgpu` / `three-webgl2` / `render-shm` / `wgpu-native`）、主/自瞄独立成像预设及 `RobotLedState`。
- `ISimulationSession.ts`：仿真会话接口、`MatchSnapshot`、`DirectControlInput`、`McuBoardTelemetry`、`SensorsBridgeStatus` 与慢机降速统计 `SimPerformanceStats`。
- `LocalEngineProtocol.ts`：本地引擎 WS（默认 `18740..18744`）信封契约与 32 字节小端 `SMIC` 工业相机二进制头常量。
- `NetworkTypes.ts` / `Identity.ts` / `AssetManifest.ts` / `InputAdapter.ts` / `LogTypes.ts`：联机、加密身份、资产清单、键位/触控与日志契约。
- `proto-descriptor.json`：由 `scripts/gen-proto.mjs` 从 `proto/*.proto` 生成的 Proto3 运行时描述符。
- `index.ts`：统一聚合导出全部契约。

## 契约与不变量
- `EngineCapabilities.availableMcuBackends` 按 QEMU、Renode 的顺序列出可用后端。新会话沿用可用的本地偏好，否则选择首项。`canUseOpenOcd` 控制调试入口。`LocalEngineProtocolParityTests` 对拍启动、状态、位姿、采样与日志字段。
- 任何对 `LocalEngineProtocol.ts` 或 `proto/*.proto` 的修改须同步更新 `backend/SimMaster.Engine/Protocol/EngineProtocol.cs` 与对应契约测试。

## 依赖边界与测试
- **上游依赖**：零外部与内部业务模块依赖（仅模块内相互引用类型）。
- **测试**：由 `net/__tests__/ProtoCodec.test.ts`、`net/__tests__/LocalEngineAndLanWs.test.ts` 与 `render/RenderBackendRegistry.test.ts` 联合校验。
