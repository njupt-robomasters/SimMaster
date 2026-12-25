# backend/SimMaster.Engine

基于 ASP.NET Core `.NET 8` 的无头本地服务宿主，通过回环 WebSocket 向浏览器与 Electron 桌面端提供真单片机 HIL、算法外设、离线局域网与原生渲染编排能力。

## 关键入口文件
- `Program.cs` & `EngineCliOptions.cs`：进程入口与 CLI 参数解析（`--port`、`--assets-dir`、`--web-dist-dir`、`--renode-dir`、`--simrender-path`、`--config-dir`、`--log-dir`、`--loopback-only`）。
- `Server/EngineServer.cs`：Kestrel 回环 HTTP/WS 服务器（默认 `127.0.0.1:18740`，顺延 `18740..18744`，端口 `0` 供测试），支持 Private Network Access 响应头与 `/health` 探针。
- `Protocol/EngineProtocol.cs`：与 `web/src/contracts/LocalEngineProtocol.ts` 强同步的 JSON 信封 DTO、`SMIC`（`0x534D4943`）与 `SMLD`（`0x534D4C44`）二进制协议常量。
- `Services/EngineSessionHost.cs` & `ControlLeaseManager.cs`：全子系统统一调度与单一操作权租约（允许只读跟随与无中断原子接管）。
- `Services/IndustrialCameraBridge.cs`：解析前端 32 字节 `SMIC` 帧并解码喂给 `SimMaster.Sensors` `CameraStream`。
- `Services/LanDiscoveryService.cs` & `LanWebServerHost.cs`：零依赖 RFC 6762/6763 mDNS 发现（`_simmaster._udp.local.`）与默认关闭、手动开启的局域网静态 Web + `/ws` 服务（默认 `18088`）。
- `Services/SimRenderProcessManager.cs` / `GpuEnumerator.cs` / `RollingLogBuffer.cs`：`SimRender` 子进程 JSON-RPC 托管、GPU 枚举与引擎/Renode/渲染合并日志缓冲。

## 依赖边界与测试
- **上游依赖**：`SimMaster.Core`、`SimMaster.Physics`、`SimMaster.Mcu`、`SimMaster.Sensors`、`SimMaster.OpenOcd`。
- **测试**：`../SimMaster.Engine.Tests/`（`node scripts/build-engine.mjs --test --no-publish`）。
