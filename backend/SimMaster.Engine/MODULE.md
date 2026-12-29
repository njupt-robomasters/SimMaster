# backend/SimMaster.Engine

基于 ASP.NET Core `.NET 8` 的无头本地服务宿主，通过回环 WebSocket 向浏览器与 Electron 桌面端提供真单片机 HIL、算法外设、诊断日志与原生渲染编排能力。

## 关键入口文件
- `Program.cs` & `EngineCliOptions.cs`：进程入口与 CLI 参数解析（`--port`、`--assets-dir`、`--web-dist-dir`、`--renode-dir`、`--qemu-dir`、`--render-path`、`--config-dir`、`--log-dir`、`--loopback-only`）。
- `Server/EngineServer.cs`：Kestrel 回环 HTTP/WS 服务器（默认 `127.0.0.1:18740`，顺延 `18740..18744`，内置或测试用端口 `0`），外部来源受 `EngineAccess` 约束。
- `EngineServer.Management.cs` 管理独立版回环状态页、30s 空闲退出和配对 LAN。分离的外部监听器不挂载管理接口。
- `Protocol/EngineProtocol.cs`：与 `web/src/contracts/LocalEngineProtocol.ts` 强同步的 JSON 信封 DTO、`SMIC`（`0x534D4943`）与 `SMLD`（`0x534D4C44`）二进制协议常量。
- `Services/EngineSessionHost.cs` / `EngineEnvelopeRouter.cs` / `ControlLeaseManager.cs`：全子系统统一调度、WS 信封路由与单一操作权租约（允许只读跟随与无中断原子接管）。
- `Services/McuRuntimeCatalog.cs` 检查运行时和代理，按 QEMU、Renode 的优先顺序公开可用后端。首次启动未指定后端时选择首项，后续省略时沿用上次选择。应用内引擎隔离开发目录，WS 客户端无法传入模拟器路径。
- `Services/McuHilSessionCoordinator.cs` & `SensorsBridgeCoordinator.cs`：1 kHz Renode / QEMU + MuJoCo HIL 协调、WSL2/Linux USB/IP 相机/串口自动挂载与 MID-360 点云桥接。
- `Services/RefereeInputCache.cs` 按不可变比赛快照、槽位和地图复用裁判映射，每次刷新位姿、队友与时间。`Services/McuPosePublisher.cs` 在单个 HIL 会话内共享示波器与姿态帧的遥测数据。
- `Services/IndustrialCameraBridge.cs` & `EngineAssetLocator.cs`：解析前端 32 字节 `SMIC` 帧喂给 `CameraStream`，以及多形态资产路径解析。
- `Services/RenderProcessManager.cs` / `GpuEnumerator.cs` / `RollingLogBuffer.cs`：`render` 子进程 JSON-RPC 托管、GPU 枚举与引擎/MCU/渲染/桌面合并日志收集。
- `Services/RenderFrameWriter.cs` 按渲染器坐标与字段比较帧，写入成功后提交差分，切场清空。`Protocol/JsonPacket.cs` 为 JSON-RPC 批量通知和 WS 广播租用 UTF-8 缓冲，等待发送完成再归还。

## 依赖边界与测试
- **上游依赖**：`SimMaster.Core`、`SimMaster.Physics`、`SimMaster.Mcu`、`SimMaster.Sensors`、`SimMaster.OpenOcd`。
- **测试**：`../SimMaster.Engine.Tests/`（`node scripts/build-engine.mjs --test --no-publish`）。
