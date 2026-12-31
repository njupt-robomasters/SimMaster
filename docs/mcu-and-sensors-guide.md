# 单片机仿真、SWD 调试与算法外设桥接指南

本地引擎 `SimMaster.Engine` 使用 QEMU 9.2.4 运行单片机固件，与原生 MuJoCo 3.17.0 以 1 kHz 锁步。连接后可使用 OpenOCD 虚拟 SWD、算法外设和光追渲染器。

## 连接本地引擎

**桌面端**自动连接内置引擎，使用随机回环端口和私有凭据，与独立引擎互不干扰。

**浏览器**可连接[独立引擎](specs/MCU-DESKTOP.md#浏览器配合独立引擎)。先打开网页版，再从解压目录运行 `.\SimMaster.Engine.exe`（Windows）或 `./SimMaster.Engine`（Linux / macOS）。点击网页主菜单的「连接本地引擎」，看到「引擎已连接」后继续在当前页操作。

- 默认仅监听 `127.0.0.1`，从 `18740` 到 `18744` 顺次尝试。指定 `--port <N>` 时只尝试该端口。网页仅在上述五个端口查找本机引擎。
- 终端显示的本机地址可查看连接数或退出引擎。连续 30 秒没有客户端和活跃外设时自动退出。需要长时间等待时，启动命令加 `--keep-alive`。
- 同一引擎只有一个主控。其他网页可跟随或接管。看到「请升级本地引擎」时，请下载与网页匹配的新版本。

### 离线使用与资产同步

桌面包已包含网页和资源。独立包包含 QEMU、MuJoCo、OpenOCD 代理和 `render`，需另备网页与资产。

- **断网前**，在「系统设置 → 常规与缓存 → 资源缓存」点击「下载全部」，等到「已全部缓存」。断网后保持该网页打开。若要离线重新打开网页，可提前在源码仓库构建 Web，保留仓库的 `assets/`，在仓库根目录用 `./SimMaster.sh web --dir build/web`（Windows 用 `.\SimMaster.ps1 web --dir build/web`）启动。
- **已有完整资产时**，启动前将同版本的完整 `assets/` 放到 `SimMaster.Engine` 旁，或用 `--assets-dir <目录>` 指定。检测到 `manifest.json` 后引擎直接读取官方资产，请保留清单中的文件。浏览器仍需自己的网页资源。
- **没有本地资产时**，主控浏览器按需同步当前赛场和车体。启用单片机仿真时才同步自己驾驶车型的电控配置和固件。引擎按 SHA-256 列出缺失文件，浏览器从缓存读取并上传。未缓存的文件需先从网页的资源来源获取。

「下载全部」会缓存官方本机扩展。默认预热、预览、直控和观战都不主动下载它。工业相机与雷达使用车体挂点。

导入[自定义战车 ZIP](robot-package-guide.md) 后，直控只向引擎同步车体。需要单片机仿真时，选择带 `local/ecu.json` 和 `local/firmware/` 的包，此时所连接的引擎会收到完整 ZIP。房间成员不接收战车文件。引擎与渲染器共用已校验的本地资源，不从外网下载资产。

### 局域网配对

仅在可信网络中使用，调试流量为明文。默认关闭，桌面内置引擎不提供此入口。

1. 在引擎所在电脑用网页版连接独立引擎。主控在主菜单打开「引擎已连接」，在「局域网配对」中点击「开启配对」，查看地址和配对口令。也可启动时加 `--allow-lan`，在本机主控网页读取。
2. 在另一台电脑用尚未连接引擎的浏览器点击主菜单「连接本地引擎」，展开「手动连接局域网引擎」，填入显示的 `IPv4:端口` 和完整口令，点击「连接」。需要控制时先接管。使用 OpenOCD 或 USB/IP 时，保留该机网页连接，并使用已启用的对应外设端口。
3. 调试结束后，在引擎所在电脑点击「关闭配对」。即使已让出控制权也能关闭。关闭会断开跨机连接并撤销口令。

浏览器若限制 HTTPS 页面连接局域网明文服务，可在第二台电脑用本机 HTTP 预览打开网页。自建网页来源需在引擎启动时用 `--allow-origin <来源>` 明确允许，来源应包含协议、主机和非默认端口。本机回环来源与官方站点已获允许。`SimMaster.sh web --lan` 只开放网页预览，不开启引擎配对。

## 单片机仿真

在「战车与操控」选择「单片机仿真」，引擎按战车清单启动 QEMU。板载存储与自定义固件按车和板保留。换车前先结束烧录，等待新板卡运行后连接调试器。

macOS arm64 的桌面包支持原生 MuJoCo、虚拟 SWD、GDB 和实时示波器。可使用 WebGPU / WebGL2 或 Metal 渲染。板内 CDC 可由固件和仿真端收发，挂载到外部系统的 USB/IP 设备需要 Windows 或 Linux。参见[桌面组装](specs/MCU-DESKTOP.md)和[自动验证](specs/MCU-BENCHMARK.md)。

双固件包默认使用 [rmpp 内置 2027 协议头构建的版本](specs/MCU-FIRMWARE.md)，原版 ELF 位于 桌面资源根的 `firmware/original/`。原版裁判状态包长度与 2027 不同，会影响自绘 UI 和自主巡航。过洞车的自主射击还取决于 CDC1 视觉许可。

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

遥控器按键用途显示在 `F10` 窗口相应控件旁，固件键盘操作只列于左下底栏。两处均按随车 `local/ecu.json` 的 `firmwareControls` 更新。切回游戏直控后底栏恢复个人键位。按默认键位，`R` 同时受房间的扶正规则控制。单独测试固件掉头时先关闭「允许一键扶正」。

### 100 Hz 调试示波器

登录机器人后，在右上角「战车与操控」面板中点击「实时示波器」可开启独立浮窗，以 `10 ms`（100 Hz）仿真时间采样电机、裁判报文（如 `0x0201`/`0x0202`/`0x0207`/`0x0301`）、电池母线与超级电容变量；可选择 5、10、30 秒时间窗，暂停回看并导出 CSV。引擎每 10 个物理步记录一次，界面按原始采样时刻显示。报文类信号按各自发送周期保持。OpenOCD 也可独立按墙钟 100 Hz 读取固件变量。

电机按底盘、云台与发射机构分组，转速单位为 `rad/s`。电池母线直接显示电压、电流、功率和内阻压降，超级电容直接显示电量、能量、电压和目标功率。打开「3D 位置指示」后，在画面上按名称定位，在面板中读取六自由度位姿。

## OpenOCD 虚拟 SWD、烧录与板载存储

在运行中的目标板卡打开「SWD · OpenOCD」。每次选中一块板。引擎自动启动调试桥，IDE 可以直接连接已启用的 GDB 和 Tcl 端口。同一 SWD 端点、芯片及端口组合下，第二次启动会提示复用并退出，原服务继续运行。需要自行管理代理进程的 IDE 请使用独立端口。

### IDE 与 EmberProbe

以下路径以引擎根目录为准。独立版用解压目录，桌面版用 `resources/engine/`，macOS 用 `SimMaster.app/Contents/Resources/engine/`。源码构建用 `build/engine/<平台>/engine/`。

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

以下 PowerShell 示例连接 F407，使用默认端口。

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

本地引擎通过 USB/IP 和 Livox UDP 向 Linux 内核暴露标准虚拟硬件设备，使自瞄、导航与通信算法无需修改即可按真机方式读写外设：

### 1. 工业相机（USB/IP `1-1`）

- **画面来源** 选择原生光追渲染器时，副相机按最新物理位姿独立采样，直接写入引擎共享内存。场景、画质、光追、阴影和反射跟随主相机，工业相机独立设置成像与外参。使用 Three.js 时通过 `SMIC` 提交 MJPEG 或 BayerRG8。
- **采集状态** 挂载后打开相机流才开始采集。图像与 IMU 延迟表示最近一秒内从物理采样到 USB/IP 发完的平均耗时，Δt 等于图像延迟减 IMU 延迟。面板在有对应采样时间时显示。
- **标准 UVC 1.1 模式**：默认标识 `0c45:6366`，映射为 `/dev/video*`，支持自定义分辨率、帧率及固定软链（如 `/dev/video0`）。
- **海康 USB3 Vision 1.2 模式**：默认型号 `MV-CS016-10UC`、序列号 `DA0000001`（`2bdf:0001`），挂载为标准 `/dev/bus/usb/BBB/DDD`，兼容海康官方 Linux MVS 与开源 Aravis（`arv-viewer-0.8` / `arv-tool-0.8`）。

### 2. USB 虚拟串口（USB/IP `1-2`）

- 对应 `local/ecu.json` 声明的板端 `CDC1` / `CDC2` 端点，经 Linux `cdc-acm` 驱动映射为 `/dev/ttyACM*`。
- 默认自动透传当前固件的 USB 设备描述符（固件未提供时回退为 `0483:5740` / `STM32 Virtual ComPort`），支持覆写 VID/PID/序列号与自定义固定软链。

### 3. Livox MID-360 激光雷达（标准 UDP 协议）

- 采用标准 Livox Ethernet v0 端口族：发现 `56000`、控制 `56100`、状态推送 `56200`、点云 `56300`、IMU `56400`，原生线程以 MuJoCo 几何和物理位姿采样，每秒发 10 批点云、200 包 IMU 和 1 次状态。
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

## 热切换光追渲染器

桌面端或连接独立引擎的主控网页可在「画质与光追」中切换 Three.js（WebGPU / WebGL2）与光追渲染器。新视口收到匹配当前场景和相机的首帧后才显示，切换失败时保留原画面。切换渲染器无需重启固件。

- Windows 使用 D3D12，Linux 使用 Vulkan，Apple Silicon 使用 Metal（macOS 14+）。硬件光追是否可用取决于显卡与当前画质设置。
- 引擎托管 `render`（Windows 为 `render.exe`）。两端均通过 [Render Protocol v2](../proto/render-v2.md) 的 `/render` WebSocket 控制。浏览器优先用 WebCodecs 解码 H.264 或 HEVC，硬件编解码不可用时回退到 BGRA8，桌面端通过 SMFB 双槽共享内存读取画面。
- 桌面端可在系统设置中导出合并诊断 ZIP。
