# SimMaster.RenodePlugins

- 一机器人一进程。单板直接使用主时钟，多板各用独立时钟。SWD 暂停同时冻结选中板的 CPU、外设和 DWT。Wire v7 桥按平台标识解析共享板卡描述，每 1 ms 先回传本量子内完成仲裁的 CAN 帧，CPU 与物理并行步进，末尾回传板状态、UART 和 CDC，校验时钟。
- `Stm32OtgDwc2` 处理内置全速 PHY 的设备模式寄存器、控制端点、收发 FIFO 和中断。按清单声明的批量端点交换数据，主机打开任一 CDC 通道触发 USB 复位、枚举、设置地址与配置。双通道轮流占用接收 FIFO，未打开的接口独立排空。EP0 保留剩余 SETUP 槽，兼容 CherryUSB 与 STM32Cube，复验见 [USB 回归](../../scripts/verify-mcu-usb.mjs)。
- F407 使用双 bxCAN、SPI1，H723 使用三个 MCAN 共享消息 RAM、SPI2 和 OCTOSPI1。
- H7 USART 依 BRR、PRESC、OVER8、字长与停止位计算静默一帧后的 IDLE 时刻。
- Flash 由芯片控制器触发快照。ELF 使用物理地址，片上历史扇区与 W25Q64 分文件保存。
- SWD 访问由本地调试选择器开关。FastTcl 与 GDB 并行，暂停和重置仅作用于选中板。
- `DebugSelector` 对已选板及其他板分别提供原位复位。取消会话时主机在后台结束进程树并回收该车的存储锁。
- 便携 Renode 1.17.1 从 `runtime/renode/` 自动发现同级插件。H723 经典帧复用该版 MCAN 私有寄存器映射，升级时须复核 FIFO、筛选、中断及复位行为。MC02 翻译预算 45 MIPS，DWT 和 SysTick 使用 520 MHz 时钟。引擎与插件构建装配见[架构硬契约](../../docs/specs/ARCHITECTURE-CONTRACT.md)、[电控与外设指南](../../docs/mcu-and-sensors-guide.md)与 [`build-engine.mjs`](../../scripts/build-engine.mjs)。
