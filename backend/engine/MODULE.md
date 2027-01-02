# SimMaster.Engine

## 入口与生命周期

- `cli/entry.cpp` 分派命令，`cli/config.cpp` 管理监听范围、空闲时间与同级 `user_data/engine.json`。`main.cpp` 负责单实例和服务生命周期。默认绑定 `127.0.0.1:18740..18744`，无客户端或活跃外设时按空闲期限退出。
- `cli/registration.cpp` 管理用户级注册。`cli/launch.cpp` 区分双击与命令行。双击启动并打开网页，`simmaster-engine://launch` 仅唤起引擎。macOS 的 `SimMaster Engine.app` 与 `SimMaster.Engine` 必须同目录。
- 桌面端传 `--session-token` 和 `--port 0`。`--exit-on-stdin-eof` 跟随父进程退出。测试传 `--headless --loopback-only --port 0 --config-dir <临时目录>`，禁真实注册、唤起、挂载或提权。
- `server/http.cpp` 用 CivetWeb 提供 HTTP、WebSocket、Origin/PNA 校验与会话鉴权。`session.cpp` 串行交接控制权和资产凭据，`lan.cpp` 单独管理显式配对与端口转发。`render.cpp` 用一次性票据绑定本机 render 会话。
- `core/` 处理进程监管、指标、日志、文件锁、SHA-256 按需同步和自定义战车校验。引擎不从外网拉取资产。
- `core/assets.cpp` 将 `files` 与可选的 `localRobotIds` 一起作为资产事务和缓存视图的键。官方文件与导入 ZIP 共用 `core/robot.cpp` 的车体、安装位和电控校验。未选电控的车体独立可用。

## 仿真与外设

- `manifests/` 存放板卡清单（`board-stm32f407.json`、`board-stm32h723.json`）与相机 GenICam 描述（`camera-hikvision-u3v.xml`），安装至展平的 `runtime/manifests/`。`mcu/wire.cpp` 将各板 `clockMHz` 转为 QEMU 时钟。`mcu/hil.cpp` 协调 1 ms 量子、CAN 仲裁与 MuJoCo 步进。WS 传遥测、事件与 100 Hz 示波器，桌面可同时读 SMP1 双槽位姿。
- `mcu/driver.cpp` 为每个设备创建独立 QuickJS-NG 实例。ES 模块仅取自本车 `local/drivers/` 或 `robots/shared/drivers/`。`create(parameters, mirror)` 读取脚本声明的 `parameters` 和 ECU `params` 覆写。
- `onCanRx(frame)` 收到所在总线的全部帧。电机返回接收状态，`effort` 计算目标力矩，`feedback` 生成反馈帧。超电返回使能和目标功率。中继使用 `onRefereeTx` 把裁判串口数据拆帧。传动 `sample` 返回轴角和雅可比行。
- `motor.cpp` 与 `power.cpp` 执行三路供电、电气钳制、能量积分和熔断。`drive.cpp` 用同一组雅可比行映射转速与力矩，`physics/` 持有实际刚体与传感器。
- 进入赛场只绑定车体。启动 HIL、刷机或显式操作板卡时才读取 `robots/<profileId>/local/ecu.json`，按车体根相对路径定位出厂 ELF。停止 HIL 释放板卡，用户固件与板载存储保留。
- `referee.cpp`、`downlink.cpp` 处理 VT13、裁判快照及自绘图层，跨局和单板复位清空图元与在途解析。`openocd/` 独立构建至 `build/<rid>/openocd_proxy/`，由外部 IDE / EmberProbe 拉起并通过 QEMU SWD `opcode 14` 获取板卡元信息；引擎仅维护 QEMU SWD 端口与 `user_data/swd`，不拉起代理也不占听 `3333`/`6666`。
- `sensors/bridge.cpp` 在外设线程配置和重挂。`usb.cpp`、`device.cpp` 驱动 USB/IP。`mount.cpp` 与 `usbip` 子命令共用 `sensors/usbip_*.cpp` 的 Linux 和 WSL2 挂载、节点与状态管理。
- `platform/elevation.hpp` 统一提权计划解析：`platform/wsl/elevation.cpp` 隔离 WSL2 原生互操作提权，`platform/elevation_linux.cpp` 在不可用时回退标准 Linux `pkexec` / `sudo -n`。
- `uvc.cpp` 和 `u3v.cpp` 按设备读流或 GenICam 采集状态开关相机，CDC 只连接清单声明的接口。`cli/doctor.cpp` 与 `cli/peripheral*.cpp` 提供 `doctor` / `check` 外设自检，预览用 `--dry-run --json`。
- `camera.cpp` 消费 render 的共享槽或 Three.js 的 SMIC。libjpeg-turbo 负责 MJPEG。图像与串口均统计单调采样到 USB/IP 发完的时间。`scanner.cpp` 通过无锁三槽最新快照在独立 MuJoCo 场景拆分 `readImu` 与 `castRays`（同快照复用运动学并按实测 RTF 换算 IMU），`lidar.cpp` 按真实实时时钟先发 IMU 再发射线 Livox UDP。

## 构建和验收

- `node scripts/build-engine.mjs --test` 运行 USB/IP、诊断与 `0x0301` 自绘、QuickJS 驱动单测及成品 CLI 测试，验证来源、私有端、租约、日志、资产事务和空闲退出。已装配 QEMU 时另测真实 HIL、调试、相机与 UDP。
- `node scripts/engine-hil.mjs <引擎路径> --shm` 通过 Electron 的实际读端验证 SMP1。更多用例见 [MCU 验收](../../docs/specs/MCU-BENCHMARK.md)。
