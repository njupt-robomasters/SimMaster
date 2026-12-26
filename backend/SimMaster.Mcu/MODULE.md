# SimMaster.Mcu

- `McuSimulation` 持有仿真线程。主程序发布操控与裁判输入，通过快照和发弹事件取回状态。示波器按仿真时钟取 100 Hz 快照，经 50 帧有界队列送往 UI。
- `RobotHardware` 每毫秒采样 IMU、关节与电源状态，交换外设帧，向同一 MuJoCo 世界施加扭矩。VT13 每 14 ms 合成并投递一帧，硬件快照保留最近一次投递状态。
- `Devices/` 按电机电压控制表与超电 CAN 字段布局收发，读取 `ecu.json` 与内嵌或包内覆盖的器件参数。`BatteryBus` 统一求解三路供电、电机限矩和双向超电交换。五连杆用雅可比转置映射力矩，发射由摩擦轮转速与拨盘位移驱动。
- `Referee/` 按 115200 8N1 仿真串口或 CAN 中继，校验帧头与整帧。`0x0301` 在合法帧尾应用 30 Hz 接受门限。
- `Renode/` 与调试器、插件共享 [BoardProfile](../SimMaster.Core/BoardProfile.cs) 的外设、时钟与扇区布局，负责每车一个便携进程、1 kHz 二进制锁步、本机 SWD 与单板复位。临时配置、锁文件和启动脚本随会话回收。
- `Storage/` 处理 ELF 物理装载段、片上历史扇区与 MC02 独立串行 Flash。用户文件按车型与板号隔离。
- `McuSimulation.Cdc` 公开清单声明的单板单路或多路串口。每个 `CdcChannel` 使用有界双向队列，提交后按实际接收字节数出队，断开时清空队列。上行帧时间戳按仿真世界起点校正到纳秒。
- 接线、用法及调试见[电控与外设指南](../../docs/mcu-and-sensors-guide.md)，MCU HIL / VT13 / 裁判与外设闭环测试见 [`SimMaster.Engine.Tests/`](../SimMaster.Engine.Tests/)（如 [`McuTelemetryAndSensorsTests.cs`](../SimMaster.Engine.Tests/McuTelemetryAndSensorsTests.cs)、[`McuVt13AndRefereeParityTests.cs`](../SimMaster.Engine.Tests/McuVt13AndRefereeParityTests.cs) 与 [`EngineWebSocketIntegrationTests.cs`](../SimMaster.Engine.Tests/EngineWebSocketIntegrationTests.cs)）。
