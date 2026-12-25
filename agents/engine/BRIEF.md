# Engine (.NET 8) Domain Brief
> **必读约定**：开工前先读 [用户约定与防再犯清单](notes/conventions.md)。
- 负责重构精简的无头 `.NET 8 SimMaster.Engine`，复用原仓核心无头逻辑（Core/Physics/GameSim/Referee/Mcu/Net/Sensors/OpenOcd/RenodePlugins）。
- 提供本机 WS 服务（默认端口 18740）、单一操作权租约与无缝接管、工业相机压缩帧解码桥（SMIC → UVC/海康 U3V）、离线 mDNS 与默认关闭手动开启的局域网 Web Server。
