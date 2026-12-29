# SimMaster.Sensors

- 仅依赖 `SimMaster.Core` 与 `SimMaster.Mcu`（与物理引擎完全解耦）。提供前端浏览器无法实现的原生算法外设桥接能力。
- USB/IP 1.1.1 按设备独占导入：1-1 为 UVC 1.1 或 USB3 Vision 1.2，1-2 为单路或复合 STM32 CDC-ACM 串口（保留 `UvcDevice`、`U3vDevice`、`SerialDevice`、`UsbIpServer`）。
- `CameraStream` 接收统一 SMIC 解码后的工业相机帧，仅保存最新 BGRA，供 UVC / U3V 编码输出。
- `Mid360Feed` + `Mid360BinaryFrameParser`（32 字节小端 `SMLD` 二进制点云帧）与 `Mid360Bridge` 完全解耦物理引擎：接受前端 WebSocket 点云或可选本地点云源，按 Livox Ethernet v0 协议封包发送真实 MID-360 UDP 点云与 IMU 数据，并实时统计真实发送点频（`MeasuredPointsPerSec`、`PointPackets`、`PointsSent`）。
- `SensorTrafficMeter` 统计串口速率与雷达发包频率；WSL2 发行版探测与路由在 `SimMaster.Core/Platform/SensorRoute.cs`，挂载脚本位于 `runtime/usbip_attach.py`。
