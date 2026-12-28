# 单片机仿真、SWD 调试与算法外设桥接指南

连接本地无头引擎 `SimMaster.Engine`（桌面客户端自动拉起，亦可独立运行）后，即可使用真单片机硬件在环仿真（QEMU 9.2.4 或 Renode 1.17.1 与原生 MuJoCo 3.17.0 以 1 kHz 锁步）、OpenOCD 虚拟 SWD 调试、WSL2 / 原生 Linux 算法外设桥接以及可选的本地原生 `Render` 渲染器。

## 本地引擎连接与单一操作权租约

- **通信端点**：`SimMaster.Engine` 默认监听回环 `127.0.0.1:18740`（端口占用时自动顺延至 `18740..18744`，支持 `--port <N>` 指定端口），WebSocket 路径 `/ws`，并下发 `Access-Control-Allow-Private-Network: true` 响应头，支持桌面壳与本机浏览器直接连接。
- **命令行常用参数**：
  ```text
  SimMaster.Engine --port 18740 --assets-dir <assets> --web-dist-dir <web> \
                   [--renode-dir <renode>] [--qemu-dir <qemu>] [--render-path <render>] \
                   --config-dir <config> --log-dir <logs> [--loopback-only]
  ```
- **单一操作权租约**：允许桌面端与多个浏览器标签页同时连接引擎。任意时刻仅一个活跃控制器拥有写入权限，其余连接自动处于只读跟随态；任意跟随端可发起一键接管（`control.takeover`），原子获得最新现场快照，接管期间仿真单片机、OpenOCD、WSL 外设与联机会话均保持不中断。

## 单片机仿真与后端切换

在「战车与操控」选择「单片机仿真」。首次使用优先选择 **QEMU**，缺少 QEMU 时自动使用 **Renode 1.17.1**。手动选择的后端会保存在本机。临时回退不会覆盖这项偏好。

切换后端会重启当前车的固件。调试会话会断开，板载存储与自定义固件按车和板保留。切换前先结束烧录，切换后等待板卡运行，再按需连接 GDB。仅有一个后端时隐藏选择器。

macOS arm64 的双后端包支持原生 MuJoCo、虚拟 SWD、GDB 和实时示波器。场景由 WebGPU / WebGL2 绘制。板内 CDC 可由固件和仿真端收发，挂载到外部系统的 USB/IP 设备需要 Windows 或 Linux。参见[桌面组装](specs/MCU-DESKTOP.md)和[自动验证](specs/MCU-BENCHMARK.md)。

双固件包默认使用 [rmpp 内置 2027 协议头构建的版本](specs/MCU-FIRMWARE.md)，原版 ELF 位于 `runtime/firmware/original/`。原版裁判状态包长度与 2027 不同，会影响自绘 UI 和自主巡航。过洞车的自主射击还取决于 CDC1 视觉许可。

### 快速上手出厂固件

1. 进入「平地实验室」并登录步兵席位，在右上角「战车与操控」切换控制源为「单片机仿真」，按 `F10` 展开虚拟 VT13 遥控器。
2. 保持 `C` 档等待主板就绪后切到 `N` 档（顶部指示显示实时度：`>= 0.95×` 绿色、`0.75×–0.95×` 黄色、`< 0.75×` 红色）。
3. **轮腿（`wheel_leg`）**：按遥控器 `Pause` 或吸附鼠标后按 `V` 起身，平衡后推右摇杆行驶；`Z/X/C` 切换低/中/高腿长，`Fn1` 或 `E` 跳跃。
4. **过洞哨兵（`tunnel_sentry`）**：以炮口为正前方，切 `N`/`S` 档按 `Fn1` 进入哨兵自主测试，`Pause` 退出，`Fn2` 开启视觉辅助。
5. 切 `S` 档等待摩擦轮起转后按住左键或拨动扳机发射；按 `1` 切回第一人称查看官方准星与自定义 UI（`0x0301` 遵循 30 Hz 合法帧尾节流）。

### 内置战车板卡与总线接线

| 车型 | 控制板 | 芯片与默认预算 | 遥控器 | 裁判链路 | 算法虚拟串口 |
| --- | --- | --- | --- | --- | --- |
| 轮腿 `wheel_leg` | 上板 (`up`) / 下板 (`down`) · 双 C板 | STM32F407（168 MIPS） | `up.USART6` | `down.USART1`（115200 8N1，CAN1 转发上板） | 上板 `CDC1`（`up.CDC1`，`/dev/ttyACM0`） |
| 过洞 `tunnel_sentry` | `main` 单 MC02 | STM32H723（45 MIPS） | `main.USART1` | `main.FDCAN1` 中继（收 `0x000` / 发 `0x001`） | `main.CDC1` + `main.CDC2` |

板卡每 `1 ms` 与进程内原生 MuJoCo 锁步同步，VT13 每 `14 ms` 投递 21 字节遥控帧。可在面板实时调节轮地摩擦（默认 `0.90`）、电池开路电压（默认 `25.2 V`）、电池内阻（默认 `40 mΩ`）、超电开关、无限功率模式及弹速极差/弹道散布。

### 100 Hz 调试示波器

登录机器人后，在右上角「战车与操控」面板中点击「实时示波器」可开启独立浮窗，以 `10 ms`（100 Hz）仿真时间采样电机、裁判报文（如 `0x0201`/`0x0202`/`0x0207`/`0x0301`）、电池供电与超级电容变量；可选择 5、10、30 秒时间窗，暂停回看并导出 CSV。引擎每 10 个物理步记录一次，界面按原始采样时刻显示。报文类信号按各自发送周期保持。OpenOCD 也可独立按墙钟 100 Hz 读取固件变量。

## OpenOCD 虚拟 SWD、烧录与板载存储

在运行中的目标板卡打开「SWD · OpenOCD」。每次选中一块板。引擎自动启动调试桥，IDE 可以直接连接已启用的 GDB 和 Tcl 端口。同一 SWD 端点、芯片及端口组合下，第二次启动会提示复用并退出，原服务继续运行。需要自行管理代理进程的 IDE 请使用独立端口。

### IDE 与 EmberProbe

桌面版从解压根目录使用 `openocd_proxy/`。源码版在项目根目录运行 `node scripts/build-engine.mjs` 后，使用同名目录。启动器与引擎共用 .NET 8 运行时，移动桌面版时请保留完整目录。

| 配置项 | 相对根目录路径或端口 |
| --- | --- |
| Windows 可执行文件 | `openocd_proxy/bin/openocd.exe` |
| Linux / macOS 可执行文件 | `openocd_proxy/bin/openocd` |
| 脚本目录 | `openocd_proxy/scripts` |
| 接口脚本 | `interface/simmaster.cfg` |
| STM32F407 | `target/stm32f4x.cfg` |
| STM32H723 | `target/stm32h7x.cfg` |
| 默认调试端口 | GDB `127.0.0.1:3333`、Tcl `127.0.0.1:6666` |

将 `emberprobe.openocdPath` 设为上表可执行文件的绝对路径。EmberProbe 从可执行文件旁的 `../scripts/` 查找接口和芯片配置。仿真时选择 `simmaster.cfg` 及对应芯片。目标板的 GDB 和 Tcl 端口都就绪后，即可烧录、调试并通过 `emberprobe_read_scatter` 采样波形。关闭开关或切换目标板后，原调试连接断开。

### 连接实体探针

选择 `stlink.cfg`、`jlink.cfg` 或 `cmsis-dap.cfg` 等接口及匹配的芯片。代理优先使用 `SIMMASTER_REAL_OPENOCD` 指定的可执行文件，默认从 `PATH` 查找系统 OpenOCD。驱动列表、调试和烧录由系统 OpenOCD 处理，可独立于 SimMaster 运行。随包 `stlink.cfg` 会识别 Ubuntu OpenOCD 0.12 的 `dapdirect_swd` 和 `dapdirect_jtag`。在 EmberProbe 中选择 `swd` 或 `jtag` 即可。

以下示例使用 ST-Link 调试实体 F407。需要烧录时，在命令末尾加上 `-c "program {D:/Robot Project/build/firmware.elf} verify reset exit"`。

```powershell
& ".\openocd_proxy\bin\openocd.exe" -s ".\openocd_proxy\scripts" -f interface/stlink.cfg -c "transport select swd" -f target/stm32f4x.cfg
```

### 仿真板命令行

从桌面版解压根目录或项目根目录运行。以下 PowerShell 示例连接 F407，使用默认端口。

```powershell
& ".\openocd_proxy\bin\openocd.exe" -s ".\openocd_proxy\scripts" -f interface/simmaster.cfg -f target/stm32f4x.cfg
```

如需独立端口，可追加 `-c "gdb_port 3334" -c "tcl_port 6667"`。烧录 H723 的完整 ELF 时，用花括号包住固件路径，保留其中的空格。Linux 和 macOS 使用 `./openocd_proxy/bin/openocd`，参数相同。

```powershell
& ".\openocd_proxy\bin\openocd.exe" -s ".\openocd_proxy\scripts" -f interface/simmaster.cfg -f target/stm32h7x.cfg -c "program {D:/Robot Project/build/firmware.elf} verify reset exit"
```

- 自定义配置目录时，将调试器的 `SIMMASTER_CONFIG_DIR` 设为引擎的 `--config-dir` 路径。出现 `TARGET_NOT_CONNECTED` 时，核对仿真运行状态、目标板 SWD 开关与配置目录。
- 持久化板载文件位于 `user_data/robots/<profileId>/boards/<boardId>/`：`firmware.elf`（用户烧录固件）、`flash_nv.bin`（片上非易失参数扇区）、`w25q64.bin`（MC02 外挂 8 MiB SPI Flash，JEDEC ID `EF 40 17`）。面板提供「重启」「还原默认固件」与「清空板载存储」操作。

## 算法外设桥接（Windows → WSL2 / 原生 Linux / Docker）

本地引擎通过 `SimMaster.Sensors` 向 Linux 内核暴露标准虚拟硬件设备，使自瞄、导航与通信算法无需修改即可按真机方式读写外设：

### 1. 工业相机（USB/IP `1-1`）

- **画面来源**：支持前端 Three.js 副相机低曝光实时推流（32 字节小端 `SMIC` `0x534D4943` 二进制 WebSocket 帧，支持 MJPEG / H.264 / RGBA8）或本地 `Render` 离屏目标；主界面可一键切换预览自瞄相机画面并独立调节曝光（默认 `-4.0 EV`）与对比度。
- **标准 UVC 1.1 模式**：默认标识 `0c45:6366`，映射为 `/dev/video*`，支持自定义分辨率、帧率及固定软链（如 `/dev/video0`）。
- **海康 USB3 Vision 1.2 模式**：默认型号 `MV-CS016-10UC`、序列号 `DA0000001`（`2bdf:0001`），挂载为标准 `/dev/bus/usb/BBB/DDD`，兼容海康官方 Linux MVS 与开源 Aravis（`arv-viewer-0.8` / `arv-tool-0.8`）。

### 2. USB 虚拟串口（USB/IP `1-2`）

- 对应 `ecu.json` 声明的板端 `CDC1` / `CDC2` 端点，经 Linux `cdc-acm` 驱动映射为 `/dev/ttyACM*`。
- 默认自动透传当前固件的 USB 设备描述符（固件未提供时回退为 `0483:5740` / `STM32 Virtual ComPort`），支持覆写 VID/PID/序列号与自定义固定软链。

### 3. Livox MID-360 激光雷达（标准 UDP 协议）

- 采用标准 Livox Ethernet v0 端口族：发现 `56000`、控制 `56100`、状态推送 `56200`、点云 `56300`、IMU `56400`，按 `1 Hz` 广播发现通告并接收前端或本地 `SMLD`（`0x534D4C44`）点云帧封包发送。
- **WSL2 自动子网配置**：Windows → WSL2 环境下开启雷达开关时，引擎自动为目标 WSL2 网卡配置与雷达 IP 同 `/24` 的临时副地址，在 Livox SDK2 / ROS2 MID-360 驱动中绑定面板显示的「主机 IP」，关闭开关或退出程序时自动清理。WSL2 的 NAT 模式下，Windows 与 Linux 的 `127.0.0.1` 各自独立。将 Linux 版引擎和算法都运行在同一发行版时，可直接使用本机回环。

### 4. 挂载机制与 Docker 透传

- **Windows → WSL2**：在「算法外设」面板选择目标 WSL2 发行版并打开对应开关，引擎自动唤醒发行版、加载 `vhci-hcd` / `cdc-acm` / `uvcvideo` 并挂载设备，退出时自动卸载。
- **原生 Linux**：开启开关时通过 `pkexec` 授权调用随包 `runtime/scripts/usbip_attach.py`；普通用户读写串口与视频设备需加入 `dialout` 与 `video` 组（`sudo usermod -aG dialout,video $USER` 后重新登录）。
- **Docker 容器**：WSL2 各发行版与 Docker Desktop 共享同一内核，宿主机/WSL 挂载完成后容器可直接通过 `--device=/dev/ttyACM0`、`--device=/dev/video0`、`--privileged -v /dev:/dev` 或 `--network=host` 访问全部虚拟传感器。

## 使用 `SimSensors.py` 诊断与预览

仓库根目录提供零第三方依赖的 Linux / WSL2 外设排查脚本 [`SimSensors.py`](../SimSensors.py)（每次执行均先打印等效底层命令，无参运行打开交互菜单）：

```bash
# 检查或安装 v4l-utils / ffmpeg / gstreamer / usbutils 并核对用户组
python3 SimSensors.py install-deps --dry-run
python3 SimSensors.py install-deps

# 标准 UVC 相机：节点检测 / 参数配置 / 实时预览
python3 SimSensors.py uvc check
python3 SimSensors.py uvc config --width 1440 --height 1080 --fps 120 --format MJPG --exposure 20 --gain 0
python3 SimSensors.py uvc view

# 海康 USB3 Vision：检测 / 关闭 MVS 引导弹窗 / 启动 MVS 或 Aravis 预览
python3 SimSensors.py hik check
python3 SimSensors.py hik fix-mvs
python3 SimSensors.py hik view
python3 SimSensors.py hik aravis

# USB 虚拟串口：节点与权限检测 / 交互式 16 进制收发终端
python3 SimSensors.py serial check
python3 SimSensors.py serial hex -d /dev/ttyACM0 -b 115200 --send "AA 55 01 02"

# MID-360 激光雷达：发现、点云/IMU 速率与 CRC32 校验
python3 SimSensors.py lidar check --duration 3
```

## 可选本地原生 `Render` 渲染热切

桌面端包含 `render`（Windows D3D12 / Linux Vulkan，支持硬件光线追踪）时，可在画质设置中热切至原生渲染后端：

- `SimMaster.Engine` 通过 4 字节长度前缀 JSON-RPC 2.0 托管 `render` 子进程。
- Electron 壳通过 `koffi` 直接只读映射 64 字节 v2 `SMFB` 双缓冲共享帧内存并同步至主视口，零重启即可与 Three.js WebGPU/WebGL2 双向切换。
- 在系统设置中可随时导出包含前端日志、桌面壳日志、`SimMaster.Engine`、MCU（`logs/mcu.log`）与 `render` 日志的合并诊断 `.zip` 包。
