# SimMaster.Mcu

- `McuSimulation` 持有仿真线程。按连续 1 ms 截止时间等待，保留亚毫秒余量，超时后按原时钟追赶。主程序发布操控与裁判输入，通过快照和发弹事件取回状态。示波器按仿真时钟取 100 Hz 快照，经 50 帧有界队列送往 UI。
- `RobotHardware` 每毫秒采样 IMU、关节与电源状态，交换外设帧，向同一 MuJoCo 世界施加扭矩。VT13 每 14 ms 合成并投递一帧，硬件快照保留最近一次投递状态。
- `Devices/` 按电机电压控制表与超电 CAN 字段布局收发，读取 `ecu.json` 与内嵌或包内覆盖的器件参数。`BatteryBus` 统一求解三路供电、电机限矩和双向超电交换。五连杆用雅可比转置映射力矩，发射由摩擦轮转速与拨盘位移驱动。
- `Referee/` 按 115200 8N1 仿真串口或 CAN 中继，校验帧头与整帧。`0x0301` 在合法帧尾应用 30 Hz 接受门限。
- `Emulation/` 通过 `IMcuEmulatorSession` 统一两个后端的 Wire v7 锁步、SWD 选择与单板复位。单个 `WireProcess` 管理独立子进程、回环连接和存储锁，随会话回收。
- `WireInput` 在同一缓冲内处理拆包、合包与定长握手，消费字段时受当前包边界约束。跨量子的帧及已发布快照拥有各自的数据。
- MCU、OpenOCD 和光追子进程通过 `ChildProcessGuard.DrainLinesAsync` 消费日志。同步文件句柄使用独立阻塞读取，异步管道保持异步，避免挤占 Wire 握手所需的线程池。
- `Renode/` 为每车启动一个便携进程。`Qemu/` 按板启动一个进程，共享 CAN 在线内交换。启动时从 [板卡清单](../SimMaster.Core/Boards/) 和 `ecu.json` 合成每板私有清单，静态裁剪禁用端口并解析定时器白名单。
- `RenodeSession` 将配置和历史记录固定在会话的 `profile/` 子目录，子进程的用户目录随会话回收。独立引擎默认在包内 `user_data/` 保存板卡存储。
- `RenodeSession` 只在便携子进程内提前统计分层编译调用，并使用 Workstation GC 和 32 MiB 第 0 代最小预算。更换 Renode 运行时须复测首个 CAN、暂停、工作集和逐板指令。Engine 的 GC 单独配置。
- 两个后端的[真实电控固件与 USB 回归](../../docs/specs/MCU-FIRMWARE.md)使用相同物理加载段和 CDC 端点。
- `Storage/` 处理 ELF 物理装载段、片上历史扇区与 MC02 独立串行 Flash。用户文件按车型与板号隔离。
- `McuSimulation.Cdc` 公开清单声明的单板单路或多路串口。每个 `CdcChannel` 使用有界双向队列，提交后按实际接收字节数出队，断开时清空队列。上行帧时间戳按仿真世界起点校正到纳秒。
- 接线、用法及调试见[电控与外设指南](../../docs/mcu-and-sensors-guide.md)，MCU HIL / VT13 / 裁判与外设闭环测试见 [`SimMaster.Engine.Tests/`](../SimMaster.Engine.Tests/)（如 [`McuTelemetryAndSensorsTests.cs`](../SimMaster.Engine.Tests/McuTelemetryAndSensorsTests.cs)、[`McuVt13AndRefereeParityTests.cs`](../SimMaster.Engine.Tests/McuVt13AndRefereeParityTests.cs) 与 [`EngineWebSocketIntegrationTests.cs`](../SimMaster.Engine.Tests/EngineWebSocketIntegrationTests.cs)）。
