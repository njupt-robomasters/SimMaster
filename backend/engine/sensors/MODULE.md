# backend/engine/sensors

## 模块分层与文件索引

- **协调与配置**：`bridge.{hpp,cpp}` 为薄协调器（指令队列、250 ms 状态快照发布、设备就绪探测）；`sensor_config.{hpp,cpp}` 为纯值对象与无副作用校验/多串口总线规划（`1-2..1-8`，零旧单串口兼容回退）。
- **USB/IP 相机与多串口**：`usb_manager.{hpp,cpp}` 管 `UsbServer`、摄像头槽位与每串口 `SerialSlot::Traffic`（随槽生命周期防下溢）；`usb.{hpp,cpp}` 实现 USB/IP 1.1.1 服务端与事件驱动 `Import::notify()`（仅原生 SHM 活跃推流短轮询）；`device.cpp` 实现多 CDC 串口；`uvc.cpp`、`u3v.cpp` 与 `genicam.{hpp,cpp,xml}` 实现 UVC 1.1 / 海康 USB3 Vision（保留 `BalanceWhiteAuto` SDK 兼容节点，成像热更新不丢帧、不触发 10 Hz 全量广播）。
- **图像与延迟**：`camera.{hpp,cpp}` 实现不可拷贝的 `Image`（管理 SHM 槽位释放）、`Converter` 显式像素格式转换、`CameraStream` 邮箱/SHM 双路采样，以及与上层 JSON 解耦的按串口隔离延迟统计 `Timing`。
- **挂载与提权**：`mount.{hpp,cpp}` 协调挂载生命周期；`usbip.{hpp,cli.cpp,protocol.cpp,state.cpp,nodes.cpp}` 共享事务回滚、代次校验与多 CDC 模块加载；`usbip_linux.cpp`、`usbip_session_linux.cpp` 实现 Linux 单提权会话（`PKEXEC_UID`/`SUDO_UID` 与目录属主校验、捕获 `stderr`、超时可回收且不阻塞 6 s）；`usbip_wsl.{cpp,scripts.hpp}` 实现 Windows↔WSL2 反向挂载。
- **MID-360 雷达**：`lidar_manager.{hpp,cpp}` 管幂等重绑与路由生命周期；`scanner.cpp` 以无锁三槽最新快照按 `hostRootBody` 排除本车并拆分 `readImu`/`castRays`（暂停/恢复及 RTF 变化零伪加速度尖峰）；`lidar.cpp`、`lidar_route.cpp`、`livox*.{hpp,cpp}`、`scan_input.cpp` 处理 200 Hz IMU / 10 Hz 点云 UDP、子网冲突校验与外部 SMLD 输入。

## 线程模型与硬红线

- **时间域零队列**：HIL 1 kHz 线程仅通过无锁三槽覆盖写 `Scanner`，原生渲染经三槽 SHM 写 `CameraLink`；`Lidar` 200 Hz 线程与 `Import` 读写双线程严格按宿主单调时钟独立推进，严禁跨时间域队列或阻塞。
- **锁序与清理**：`Cdc::mutex` 与 `CameraStream::gate` 必须在触发 `Import::notify()` 前释放；Linux 提权会话失败后非自动重试模式不清空 `lastError`、不循环重试，仅在用户重新配置时重连。
- **测试入口**：`ctest -R "^engine_"` 自动覆盖 `engine_lidar_imu`（`tests/scanner_test.cpp`）、`engine_sensors_unit`（`tests/sensors_unit.cpp`）、`engine_usbip`、`engine_usbip_session` 与 `engine_doctor`；端到端契约由 `node scripts/ci-check.mjs --only engine-contract` 验证。
