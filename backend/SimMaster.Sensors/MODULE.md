# SimMaster.Sensors

- 依赖 Core、Physics、Mcu。Shell 的 SensorSession 按清单挂点和 `ecu.json` 声明的串口通道订阅，默认关闭。UI 内嵌于「战车与操控 → 算法外设」与 3 页签综合调试面板。
- USB/IP 1.1.1 按设备独占导入，1-1 为 UVC 1.1 或 USB3 Vision 1.2，1-2 为单路或复合 CDC-ACM（从 `Stm32OtgDwc2` 经 EP0 `GET_DESCRIPTOR` 读取固件真实 USB 描述符，留空自动跟随，支持手填覆写）。切换协议或非预设尺寸时先等待 `vhci_hcd` 归空闲与 sysfs 节点消失再重挂。
- CameraStream 从工业相机借用 BGRA，仅保存最新帧。UVC 协商 MJPEG / YUY2 并支持 4 档预设及自定义宽高；U3V 提供压缩 GenApi XML、控制、事件、流和 GenCP 寄存器，支持 `64..1440 × 64..1080` 自定义分辨率与 BayerRG8、Mono8、RGB8、BGR8。曝光对外分别为 100 µs 单位或 µs，面板用 ms。
- MID-360 按挂点建立独立 UDP 源，点云和 IMU 共享仿真时钟，支持全量 Livox SDK2 / Viewer 2 参数键、广播发现与子网主动通告。协议与配置见[雷达说明](../../agents/algo/notes/mid360-lidar.md)。
- `SensorTrafficMeter` 无头统计相机帧率、串口上下行速率与累计字节及雷达点云/IMU 频率。WSL2 路由在 Core/Platform 探测；明文运行时挂载脚本位于[usbip_attach.py](runtime/usbip_attach.py)（随构建拷入 `runtime/sensors/`），面向 Linux 用户的独立调试脚本位于根目录 [SimSensors.py](../../SimSensors.py)。退出时限时同步卸载并回收端口。
- 用公共入口 `test --module sensors` 与 `tests/smoke/test_sensor_attach.py` 跑协议与挂载专项，真固件闭环和性能由 HIL 分档验证。
