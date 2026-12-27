# SimMaster.Mcu.Bench

隔离的 .NET 8 验收工具。开发脚本 [bench-mcu.mjs](../../scripts/bench-mcu.mjs) 编译并调用此项目。桌面运行时不加载该工具。

- `Program.cs` 从资产包加载机器人、ECU 和原生 MuJoCo 物理世界。逐步调用生产 `RobotHardware.Tick`，记录 1 ms 耗时、100 Hz 物理快照、发射时刻及固件散列。
- `TimedSession.cs` 包装 `IMcuEmulatorSession`，测量首批 CAN 到达、进程 CPU、RSS 和物理重叠区间。单板诊断独立于整车验收。
- `VisionInput.cs` 和 `CdcProbe.cs` 分别提供可重复的视觉指令和 USB 回环。车型、板卡、串口及验收预期由场景表和 ECU 决定。
- 本工具取消桌面实时限速，固件指令预算、控制器、物理步长与板载外设都保持不变。结果解读见 [A/B 与调试](../../docs/specs/MCU-BENCHMARK.md)。
