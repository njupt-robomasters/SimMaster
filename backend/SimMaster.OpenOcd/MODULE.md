# SimMaster.OpenOcd

- 启动器位于项目根目录和桌面包根目录的 `openocd_proxy/bin/openocd.exe`（Linux/macOS 为 `openocd`），与引擎共用 .NET 8 运行时。
- 独立引擎根目录的 `openocd_proxy` 和 `runtime/openocd_proxy/bin/openocd`（Windows 均带 `.exe`）共用包根的 .NET、`runtime/openocd_proxy/scripts/` 及包内 `user_data/swd`。
- `scripts/interface/simmaster.cfg` 选中仿真板。其他探针与无配置驱动查询转发系统 OpenOCD，独立仿真可离线预检。
- `scripts/` 为源码与桌面包共用的脚本树，含原生 target、共享 Tcl 依赖及许可。构建时按目录枚举，随包复核逐文件一致。
- 本地 SWD 通过 user_data/swd 发现，可指定 SIMMASTER_CONFIG_DIR 或 SIMMASTER_MEM_PORT。
- 监控命令和波形并行，GDB 入站连接到达时才创建板内调试器。
- `program` 按 ELF 物理装载地址烧录和校验。GDB vFlash 只传输可加载的段，保留各段地址与间隔。Flash 扇区、RAM 与 ROM 地址取自 [板卡清单](../SimMaster.Core/Boards/)。
- 虚拟 SWD 命令约定由 Renode 插件和 QEMU 调试服务共用。每次复验覆盖首次独立单步、GDB 硬件断点、断开重连、板间切换及并发波形读取。
- 默认监听本机 Tcl 6666、GDB 3333，自动验收用端口 0。断开 SWD 或仿真停止时返回 `TARGET_NOT_CONNECTED`。
- 调试器选项见[电控与外设指南](../../docs/mcu-and-sensors-guide.md)。多板 OpenOCD 启停、切换与无端口冲突集成验收见 [`EngineWebSocketIntegrationTests.cs`](../SimMaster.Engine.Tests/EngineWebSocketIntegrationTests.cs)（位于 [`SimMaster.Engine.Tests/`](../SimMaster.Engine.Tests/)）。
