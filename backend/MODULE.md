# backend

跨平台本地原生后端总目录，聚合 `.NET 8` 无头仿真引擎解决方案（`SimMaster.Engine.sln`）、Renode 插件、QEMU ARM 机器与 C++17 / HLSL 原生光追渲染器 `render`。

## 子模块索引
- [`SimMaster.Engine/`](SimMaster.Engine/MODULE.md)：无头 Kestrel 回环 HTTP/WS 宿主（默认 `127.0.0.1:18740`），统筹控制权租约、MCU HIL、外设桥、诊断日志与 `render` 托管。
- [`SimMaster.Core/`](SimMaster.Core/MODULE.md)：纯领域核心、2027 赛规模型、战车包与板卡校验、日志与平台原生服务。
- [`SimMaster.Physics/`](SimMaster.Physics/MODULE.md)：单车 1 kHz MCU HIL 进程内原生 MuJoCo 3.17.0 步进内核。
- [`SimMaster.Mcu/`](SimMaster.Mcu/MODULE.md)：Renode 1.17.1 / QEMU 会话、板卡器件库（`motors.json`/`supercaps.json`）、电池与超电总线、裁判串口/CAN 链路、VT13 与板载非易失存储。
- [`qemu-mcu/`](qemu-mcu/MODULE.md) 实现由 `SimMaster.Core/Boards/` 声明的 STM32 机器和外设。上游源码只进本地缓存。
- [`SimMaster.Mcu.Bench/`](SimMaster.Mcu.Bench/MODULE.md) 复用单车物理和生产 MCU 会话，测试输入与统计仅在验收进程执行。
- [`SimMaster.OpenOcd/`](SimMaster.OpenOcd/MODULE.md)：虚拟 SWD / GDB（`3333`）/ FastTcl（`6666`）调试服务与烧录入口。
- [`SimMaster.RenodePlugins/`](SimMaster.RenodePlugins/MODULE.md)：STM32F407 / H723 外设（bxCAN/MCAN/SPI/DWC2 OTG/Flash/W25Q64）与锁步插件。
- [`SimMaster.Sensors/`](SimMaster.Sensors/MODULE.md)：USB/IP 1.1.1（UVC/海康 U3V/CDC-ACM）与 Livox MID-360 UDP（`SMLD`）算法外设桥。
- [`render/`](render/MODULE.md)：C++17 / HLSL + Diligent Engine（D3D12 / Vulkan 光追）双模托管渲染器。
- `SimMaster.Engine.Tests/`：xUnit 集成测试（租约、WS 协议、`SMIC` 工业相机、WSL2 外设生命周期、`SMLD` 雷达桥、跨端物理一致性）。

## 构建隔离与测试
- `Directory.Build.props` 将中间产物按 RID 隔离在 `build/backend/<rid>/`，防止 Windows / WSL2 / Linux 并发冲突。
- 统一构建测试：`node scripts/build-engine.mjs --rid <rid> --configuration Release --test`（或 `.\SimMaster.ps1 build` / `test`）。
