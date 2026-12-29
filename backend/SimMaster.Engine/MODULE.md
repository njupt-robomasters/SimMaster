# backend/SimMaster.Engine

基于 ASP.NET Core `.NET 8` 的无头本地服务宿主，通过回环 WebSocket 向浏览器与 Electron 桌面端提供真单片机 HIL、算法外设、诊断日志与原生渲染编排能力。

## 关键入口文件
- `Program.cs` & `EngineCliOptions.cs`：进程入口与 CLI 参数解析（`--port`、`--assets-dir`、`--allow-origin`、`--allow-lan`、`--keep-alive`、`--renode-dir`、`--qemu-dir`、`--render-path`、`--config-dir`、`--log-dir`、`--loopback-only`）。
- `Server/EngineServer.cs`：Kestrel 回环 HTTP/WS 服务器（默认 `127.0.0.1:18740`，顺延 `18740..18744`，内置或测试用端口 `0`），外部来源受 `EngineAccess` 约束。
- `EngineServer.Management.cs` 管理独立版回环状态页、30s 空闲退出和配对 LAN。分离的外部监听器不挂载管理接口。
- `Server/EngineServer.Assets.cs` 校验 HTTP 凭据与控制租约。`AssetBlobStore` 负责清单、SHA-256、ZIP 与发布。`AssetViewCache` 复用完整视图，宿主退出后清理临时视图并保留 Blob。
- `EngineAssetLocator.cs` 通过 `RobotVehicleCatalog` 解析完整战车包。内置和导入包使用同一套校验与挂点。
- `Server/EngineOutboundJson.cs` 区分本机和配对端输出。主机诊断路径和渲染进程原始错误仅在本机可见。
- `Protocol/EngineProtocol.cs`：与 `web/src/contracts/LocalEngineProtocol.ts` 强同步的 JSON 信封 DTO、`SMIC`（`0x534D4943`）与 `SMLD`（`0x534D4C44`）二进制协议常量。
- `Services/EngineSessionHost.cs` / `EngineEnvelopeRouter.cs` / `ControlLeaseManager.cs`：全子系统统一调度、WS 信封路由与单一操作权租约（允许只读跟随与无中断原子接管）。
- `Services/McuRuntimeCatalog.cs` 检查运行时和代理，按 QEMU、Renode 的优先顺序公开可用后端。首次启动未指定后端时选择首项，后续省略时沿用上次选择。应用内引擎隔离开发目录，WS 客户端无法传入模拟器路径。
- `Services/McuHilSessionCoordinator.cs` & `SensorsBridgeCoordinator.cs`：1 kHz Renode / QEMU + MuJoCo HIL 协调、WSL2/Linux USB/IP 相机/串口自动挂载与 MID-360 点云桥接。
- `Services/RefereeInputCache.cs` 按不可变比赛快照、槽位和地图复用裁判映射，每次刷新位姿、队友与时间。`Services/McuPosePublisher.cs` 在单个 HIL 会话内共享示波器与姿态帧的遥测数据。
- `SensorsBridgeCoordinator.Ingress.cs` 统一接收两种视口的 `SMIC` 帧、`SMLD` 点云和 IMU 样本。`IndustrialCameraBridge.cs` 解码相机帧。
- `SensorsBridgeCoordinator.Lidar.cs` 在提交资产和切换席位后核对雷达挂点，沿用已配对路由和其他外设连接。
- `Services/RenderProcessManager.cs`、`RenderChild.cs` 和 `GpuEnumerator.cs` 管理独立 `render` 的进程与设备发现。首次握手异步探测设备，握手中的 `gpus` 和 `render.adapterDetails` 来自同一快照。探测结束前或无设备时为空，发现设备后通过 `render.status` 更新。启动异常回传两条诊断管道的尾部并写入引擎日志。
- `Services/RenderTunnel.cs` 使用短期单次凭据把独立 WebSocket 与具体进程、控制连接和租约代次绑定。接管、同标识替换和断开会同步撤销授权并关闭隧道。引擎只转发字节。客户端和渲染器交换 [Render Protocol v2](../../proto/render-v2.md)，场景与控制由二者解释。
- `Protocol/JsonPacket.cs` 为引擎广播租用 UTF-8 缓冲区，等待全部发送完成再归还。测试原生链路时指定 `SIMMASTER_TEST_RENDER` 为本机编译的 `render` 路径并运行 `RenderLifecycleTests`。

## 依赖边界与测试
- **上游依赖**：`SimMaster.Core`、`SimMaster.Physics`、`SimMaster.Mcu`、`SimMaster.Sensors`、`SimMaster.OpenOcd`。
- **测试**：`../SimMaster.Engine.Tests/`（`node scripts/build-engine.mjs --test --no-publish`）。
