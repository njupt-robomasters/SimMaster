# Engine (.NET 8) Domain Brief
> **必读约定**：开工前先读 [用户约定与防再犯清单](notes/conventions.md)；历史归档见 [archive/](archive/2026-12-engine-mcu-and-sensors.md)。
- 负责极薄无头 `.NET 8 SimMaster.Engine`（严格仅绑定 `127.0.0.1` 回环，**无 mDNS / 无内嵌局域网 Web 服**），复用精选无头逻辑（Core / 单车 HIL Physics / Mcu / Sensors / OpenOcd / RenodePlugins）。
- 提供本机回环 WS 服务（首选 `127.0.0.1:18740`）、单一操作权租约与原子接管、完整便携 Renode 1.17.1 单车 1 kHz HIL 锁步、OpenOCD 虚拟 SWD/GDB、工业相机压缩帧解码桥（SMIC → UVC/海康 U3V）、WSL2/Linux 回环 USB/IP（`resources/runtime/scripts/usbip_attach.py`）与 MID-360 UDP 雷达。
