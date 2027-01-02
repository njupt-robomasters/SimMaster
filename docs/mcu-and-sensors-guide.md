# 单片机仿真、SWD 调试与算法外设桥接指南

本地引擎 `SimMaster.Engine` 使用 QEMU 9.2.4 运行单片机固件，与原生 MuJoCo 3.17.0 以 1 kHz 锁步。连接后可使用 OpenOCD 虚拟 SWD、算法外设和光追渲染器。

## 连接本地引擎

**桌面端**自动连接内置引擎，使用随机回环端口和私有凭据，与独立引擎互不干扰。

**浏览器**可连接[独立引擎](engine-cli.md)。首次使用时，在解压目录双击 `SimMaster.Engine.exe`（Windows）、`SimMaster.Engine`（Linux）或 `SimMaster Engine.app`（macOS），登记当前路径并打开网页版。也可在终端使用 `.\SimMaster.Engine.exe serve` 或 `./SimMaster.Engine serve` 单独启动服务。

在网页主菜单点「连接本地引擎」。已登记的引擎可由网页唤起。若浏览器阻止打开应用，手动启动后点「重新检测引擎」。

- 默认仅监听 `127.0.0.1`，从 `18740` 到 `18744` 顺次尝试。通过 `--port` 指定其他端口或范围时，在「手动连接引擎」中填写 `127.0.0.1:实际端口`，本机回环无需配对。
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
2. 在另一台电脑用尚未连接引擎的浏览器点击主菜单「连接本地引擎」，展开「手动连接引擎」，填入显示的 `IPv4:端口` 和完整口令，点击「连接」。需要控制时先接管。使用 OpenOCD 或 USB/IP 时，保留该机网页连接，并使用已启用的对应外设端口。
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

在运行中的目标板卡打开「SWD · OpenOCD」开关，引擎为该板开启 QEMU 虚拟 SWD 端口并将端口号写入 `user_data/swd`（每次选中一块板）。引擎本身不拉起 OpenOCD，也不占用 3333/6666 端口，所有烧录与调试均由 IDE / EmberProbe 或命令行直接拉起 `openocd_proxy` 完成。

### IDE 与 EmberProbe

独立版与桌面版的 `openocd_proxy/` 均位于解压/安装目录**根部**（桌面端 `resources/engine/` 内不重复放置）。源码开发构建产物位于 `build/<平台>/openocd_proxy/`。

| 配置项 | 相对根目录路径或端口 |
| --- | --- |
| Windows 可执行文件 | `openocd_proxy/bin/openocd.exe` |
| Linux / macOS 可执行文件 | `openocd_proxy/bin/openocd` |
| 脚本目录 | `openocd_proxy/scripts` |
| 接口脚本 | `interface/simmaster.cfg` |
| STM32F407 | `target/stm32f4x.cfg` |
| STM32H723 | `target/stm32h7x.cfg` |
| 默认调试端口 | GDB `127.0.0.1:3333`、Tcl `127.0.0.1:6666` |

将 `emberprobe.openocdPath` 设为上表可执行文件的绝对路径。EmberProbe 从可执行文件旁的 `../scripts/` 查找接口和芯片配置。仿真时选择 `simmaster.cfg` 及对应芯片，`openocd_proxy` 会通过 `user_data/swd` 连接当前开启 SWD 的目标板，并经 SWD 获取板卡元信息后启动 GDB 与 Tcl 服务，支持烧录、调试及 `emberprobe_read_scatter` 波形采样。关闭开关或切换目标板后，原调试连接断开。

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

- **Windows → WSL2** 在「算法外设」选择目标发行版并开启设备。引擎唤醒发行版，按需加载 `vhci-hcd`、`cdc-acm` 和 `uvcvideo`，退出时自动卸载。反向挂载使用发行版中的 `systemd-socket-activate`、`sh`、`timeout`、`od`、`awk` 和按需调用的 `modprobe`。无需将 systemd 配为 PID 1。手动正向挂载另需发行版的 `usbip` 命令。
- **原生 Linux** 首次自动挂载外设（USB 相机、USB 串口或 MID-360 虚拟回环 IP 对）时通过 `pkexec` 授权，无图形环境使用 `sudo -n`。一次引擎运行只需授权一次，相机、串口与 MID-360 虚拟回环地址的重挂、HIL 启停、卸载和退出清理共用这次授权。未挂载时不会弹窗。取消授权或助手异常退出后，重新打开外设开关即可再次授权。普通用户读写串口与视频设备时请检查 `dialout` 和 `video` 组。手动挂载、状态查询与卸载参数见 `./SimMaster.Engine usbip --help`。
- **Docker 容器**：WSL2 各发行版与 Docker Desktop 共享同一内核，宿主机/WSL 挂载完成后容器可直接通过 `--device=/dev/ttyACM0`、`--device=/dev/video0`、`--privileged -v /dev:/dev` 或 `--network=host` 访问全部虚拟传感器。

## 引擎内置外设诊断

在解压目录运行 `./SimMaster.Engine doctor` 做只读检查，`check` 是同义入口。Linux 会列出调试包、用户组与查看器状态。Windows 会列出 WSL2 发行版，并在首个可用发行版内检查调试包、用户组、挂载工具和内核模块。只想列出发行版时用 `doctor wsl`。macOS 支持 MID-360 检查。其他命令与外部调用示例见[独立引擎命令行](engine-cli.md)。

- 加 `--menu` 打开交互菜单。加 `--help` 查看选项。
- 在命令后加 `--dry-run` 只预览计划，不访问设备、启动 WSL2 或修改配置。检查与预览均可加 `--json`。退出码 `0` 表示完成，`1` 表示检查或操作失败，`2` 表示参数错误。
- Windows 可在 PowerShell 选择目标发行版。下面以 `Ubuntu` 为例，名称含空格时请加引号。

```powershell
.\SimMaster.Engine.exe doctor wsl
.\SimMaster.Engine.exe doctor --wsl Ubuntu wsl
.\SimMaster.Engine.exe doctor --wsl Ubuntu uvc check
.\SimMaster.Engine.exe doctor --wsl Ubuntu --menu
```

从 Windows 转发 `serial hex` 或 `lidar check` 时，目标发行版需有 `socat`。也可直接在 WSL2 内运行 Linux 版引擎，使用与原生 Linux 相同的内置串口与 UDP 收发功能。

### 调试工具与相机

在 Linux 或 WSL2 内，先检查环境。Debian / Ubuntu 上的 `install-deps` 会安装缺失的调试包，按需将当前用户加入 `dialout` 和 `video` 组，并在已装 MVS 时关闭其引导页。更改用户组后请重新登录。需要时自行安装海康 Linux MVS 或可选的 `aravis-tools`。

```sh
./SimMaster.Engine doctor
./SimMaster.Engine doctor install-deps --dry-run
./SimMaster.Engine doctor install-deps
```

在「算法外设」中开启对应相机。UVC 可用 `-d /dev/video0` 指定节点或固定软链，手动曝光以 100 μs 为单位，增益以 0.1 dB 为单位。

```sh
./SimMaster.Engine doctor uvc check
./SimMaster.Engine doctor uvc config --width 1440 --height 1080 --fps 120 --format MJPG --exposure 20 --gain 0
./SimMaster.Engine doctor uvc view
```

海康模式先检查 `2bdf:0001` 与 usbfs 权限，再用 MVS 或 Aravis 预览。`hik fix-mvs` 会把 `/opt/MVS/bin/Cfg/LocalConfig.ini` 的 `[GuidePage]` 段设为 `ShowPage=false`。默认目录需要写权限时会提示使用 `sudo`。也可用 `--config <路径>` 指定当前用户可写的配置文件。`hik view` 启动前会尝试关闭引导页，无法写入时仍可预览。

```sh
./SimMaster.Engine doctor hik check
./SimMaster.Engine doctor hik fix-mvs
./SimMaster.Engine doctor hik view
./SimMaster.Engine doctor hik aravis
```

安装 Aravis 后，另可运行 `arv-tool-0.8 control Width Height ExposureTime Gain` 查看分辨率、曝光与增益。预览 BayerRG8 时需要 GStreamer 的 `bayer2rgb` 插件。

### 串口和雷达

串口终端接受 `AA 55 01 02`、`0xAA,0x55` 或连续十六进制字节。输入 `:stats` 查看统计，`:quit` 退出。加 `--duration 3` 可采样 3 秒后退出。

```sh
./SimMaster.Engine doctor serial check
./SimMaster.Engine doctor serial hex -d /dev/ttyACM0 -b 115200 --send "AA 55 01 02"
./SimMaster.Engine doctor lidar check --duration 3
./SimMaster.Engine doctor lidar check --host 127.0.0.101 --port 56000 --dry-run --json
```

MID-360 检查默认通过本机回环、广播和可用的 WSL2 网关发现设备，读取目标端口，统计点云、IMU 与 CRC32 校验结果。多台雷达可用 `--host` 指定一台，并按面板中的实际发现端口设置 `--port`。

若端口被占用，可先停止订阅，或明确加 `--redirect` 暂时把点云和 IMU 切换到诊断端口。原订阅会暂时中断。程序会在结束、采样报错或收到 Ctrl+C 后尝试恢复。若进程被强制终止或控制应答丢失，请重新开启雷达并核对目标端口。

## 热切换光追渲染器

桌面端或连接独立引擎的主控网页可在「画质与光追」中切换 Three.js（WebGPU / WebGL2）与光追渲染器。新视口收到匹配当前场景和相机的首帧后才显示，切换失败时保留原画面。切换渲染器无需重启固件。

- Windows 使用 D3D12，Linux 使用 Vulkan，Apple Silicon 使用 Metal（macOS 14+）。硬件光追是否可用取决于显卡与当前画质设置。
- 引擎托管 `render`（Windows 为 `render.exe`）。两端均通过 [Render Protocol v2](../proto/render-v2.md) 的 `/render` WebSocket 控制。浏览器优先用 WebCodecs 解码 H.264 或 HEVC，硬件编解码不可用时回退到 BGRA8，桌面端通过 SMFB 双槽共享内存读取画面。
- 桌面端可在系统设置中导出合并诊断 ZIP。
