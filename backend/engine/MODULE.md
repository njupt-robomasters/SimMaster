# SimMaster.Engine

## 入口与生命周期
- `cli/entry.cpp` 分派命令，`cli/config.cpp` 管理监听范围、空闲时间与同级 `user_data/engine.json`；`main.cpp` 管单实例与服务生命周期，默认绑定 `127.0.0.1:18740..18744`。
- `cli/registration.cpp` 管用户级协议注册，`cli/launch.cpp` 区分双击与命令行；双击启动并开网页，`simmaster-engine://launch` 仅唤起引擎；macOS 的 `SimMaster Engine.app` 与 `SimMaster.Engine` 同目录。
- 桌面内置版传 `--session-token-stdin`（匿名管道传 64 位令牌）与 `--port 0`、`--exit-on-stdin-eof`；测试传 `--headless --loopback-only --port 0 --config-dir <临时目录>`，禁真实注册、唤起、挂载或提权。
- `server/http.cpp` 用 CivetWeb 提供 HTTP/WS、Origin/PNA 校验与鉴权；`session.cpp` 串行交接控制权与资产凭据，`lan.cpp` 管显式配对与转发，`render.cpp` 一次性票据绑定本机 `render` 会话。
- `core/` 管进程监管、指标、日志、文件锁、SHA-256 资产事务（`assets.cpp` 按 `files` + 可选 `localRobotIds` 建视图）与战车校验（`robot.cpp`）。引擎禁从外网拉资产。

## 仿真与外设
- `manifests/` 含板卡清单（`board-stm32f407.json`、`board-stm32h723.json`）与海康 GenICam（`camera-hikvision-u3v.xml`），安装至展平的 `runtime/manifests/`。
- `mcu/wire.cpp` 与 `mcu/hil.cpp` 协调 1 ms 量子、CAN 仲裁、QEMU 9.2.4 与 MuJoCo 步进；WS 传遥测/事件/100 Hz 示波器，桌面可读 SMP1 双槽位姿；`mcu/driver.cpp` 用 QuickJS-NG 跑 `local/drivers/` 与 `robots/shared/drivers/`。
- `motor.cpp`、`power.cpp`、`drive.cpp` 与 `physics/` 执行三路供电、电气钳制、能量熔断、雅可比映射与刚体仿真；仅启动 HIL/刷机时读 `local/ecu.json` 与出厂 ELF，纯车体独立可用。
- `referee.cpp`、`downlink.cpp` 处理 VT13、裁判快照及 `0x0301` 自绘（跨局/单板复位清空）。`openocd/` 独立构建至 `build/<rid>/openocd_proxy/`，由外部 IDE / EmberProbe 拉起经 QEMU SWD `opcode 14` 通信；引擎不拉起代理也不占听 `3333`/`6666`。
- **[sensors/MODULE.md](sensors/MODULE.md)**：USB/IP 1.1.1（UVC/海康 U3V/多 CDC 串口）、Linux/WSL2 提权挂载（`platform/elevation*.cpp`、`platform/wsl/elevation.cpp`）、`cli/doctor.cpp` 外设自检，以及真实实时线程驱动的 MID-360（先发 200 Hz IMU 再发 10 Hz 批量射线）。

## 构建和验收
- `node scripts/build-engine.mjs --test` 运行 USB/IP、诊断、`0x0301` 自绘、QuickJS 驱动与成品 CLI 测试；已装配 QEMU 时另测真实 HIL、调试、相机与 UDP。
- `node scripts/engine-hil.mjs <引擎路径> --shm` 经 Electron 读端验证 SMP1；详见 [MCU 验收](../../docs/specs/MCU-BENCHMARK.md)。
