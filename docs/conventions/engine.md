# 本地引擎、电控与算法外设

[硬契约](../specs/ARCHITECTURE-CONTRACT.md) · [引擎模块](../../backend/engine/MODULE.md) · [QEMU 机器](../../backend/qemu/MODULE.md)

## 一、1 kHz HIL

- **车体可独立使用**。直控、渲染与安装位读取只依赖 `robots/<profileId>/robot.json` 及其模型、材质和物理文件。电控专用配置放在 `local/`，包括 `local/ecu.json`、`local/firmware/*.elf` 及自定义 `local/drivers/*.js`。出厂固件路径相对车体根，必须指向可装入所选板卡 Flash 的小端 ARM ELF32。发射轮半径和每转弹数由车体提供，电控以执行器名绑定发射机构。传动关节与镜像方向须和车体一致。
- **设备脚本**。板卡主频由 ECU 的 `clockMHz` 指定。QuickJS-NG 按实例加载本机或共享驱动，外设协议与传动解算由脚本实现。电源、缓冲能量、超功率保护和刚体求解由 C++ 管理。裁判图形按独立的 33 ms 窗口计数，车间通信不占图形名额，换局和复位时清空图层与解析缓存。
- **按需同步**。`POST /v1/assets/plan` 与 `POST /v1/assets/commit` 使用相同的 `files` 与可选 `localRobotIds` 数组。数组元素是本机需要电控的车型 ID，缺省或空数组只同步车体。`imports/<profileId>.zip` 遵循相同规则，直控包不含 `local/`，电控包须包含完整 ECU 和引用的 ELF。缓存按文件清单及所选车型集合区分。内置目录无需上传，叠加自定义包时只把明确选中的电控投影到缓存视图。
- **按需绑定**。`sim.startArena` 只选择车体。启动 HIL、烧录或操作板卡时才实例化本车电控。结束 HIL 释放运行时板卡，保留本机用户存储。联机只共享车体和位姿。
- C++20 宿主每毫秒派发全部板卡，使用 Wire v7、CAN 仲裁和原生 MuJoCo。单车慢速与房主时钟隔离。前端负责直控和裁判，向引擎同步裁判快照、场地道具与其他机器人位姿。板载传感器、己方受控机器人物理和 MCU 按 1 kHz 仿真时间轴闭环运行，外部算法外设与其余子系统严格按真实实时时钟独立解耦（见第二节）。
- 每板一个 QEMU 进程和 ELF。只读出厂固件低于 500 KB。用户存储按车型、板 ID 隔离。恢复固件保留板载存储，清空存储保留用户固件。退出时收回 QEMU、调试器与 render，避免在 1 kHz 内记录逐步日志。
- 电气参数、限功、超电和弹速散布可热更新。`0x0301` 图元按合法帧尾限频并透传。VT13 使用反射多项式 `0x8408`、初值 `0xFFFF` 的 CRC-16/MCRF4XX。
- DMA 每次 EN 上升沿重装缓冲。USART 测 IDLEIE 和不同字宽。bxCAN 验证 HAL 的 INRQ/SLEEP。DWC2 上电 FIFO 与 OUT 完成时序、EP0 设备和字符串描述符均用真实固件核对。CPU 暂停时继续推进其他板，恢复时丢弃过期输入。ELF 加载使用物理地址。
- SWD/GDB/FastTcl 代理位于包根 `openocd_proxy/bin/`，脚本路径相对可执行文件为 `../scripts/`，完全解耦于 `SimMaster.Engine`（仅由外部 IDE / EmberProbe 拉起，通过 `user_data/swd` 与 QEMU SWD `opcode 14` 通信）。`--config-dir` 覆盖时外部调试器使用同一 `SIMMASTER_CONFIG_DIR`。
- **供电、电池与五连杆执行器**：电池（$V_{oc}\in[18,26]\text{ V}$ 默认 `25.2 V`，$R_{int}\in[0,100]\text{ m}\Omega$ 默认 `40 mΩ`）与超电共用同一母线电压解析解；轮腿仅左右驱动轮计入 `chassis` 限功，4 颗 DM8009 归 `gimbal` 并计入整车总负荷；五连杆经 $J^T$ 映射后须解除 MuJoCo 执行器 `ctrllimited` 上限防起跳后仰甩头；`mj_step` 后刷新姿态防 IMU 错拍；上行 `0x0301` 严格按合法帧尾计时 `30 Hz` 限频丢帧。

## 二、全局实时时间域解耦铁律（MCU 慢放隔离与跨时间域零队列）

1. **两条独立时间域的硬边界**
   - **MCU 仿真慢放域（唯一允许 `RTF < 1`）**：仿真中唯一允许慢放的，只有受单片机（MCU/QEMU）仿真慢放影响的**己方控制机器人物理引擎**（含板载传感器/执行器闭环），以及由该单片机驱动的**虚拟串口（USB CDC）**。虚拟串口输出频率随单片机实时度等比放慢（例如固件标称 `100 Hz` 发送，在单片机 `0.9×` 实时度下自然输出 `90 Hz`）。
   - **严格真实实时域（Real-Time Wall Clock）**：除此之外的任何子系统一律严格按宿主真实实时单调时钟独立推进，特别是算法仿真中的**雷达（MID-360 10 Hz 点云及其内置 200 Hz IMU）**和**视频流（副相机 / 工业相机 UVC & 海康 U3V）**、裁判/联机与渲染视图，**绝不允许随单片机或物理仿真慢放、降频或拉伸时间尺**。
2. **跨时间域严禁任何队列与缓冲区（零队列铁律）**
   - 不同步时间域之间（例如 1 kHz HIL 仿真步进线程与实时雷达/内置 IMU 线程、视频流采集/编码/USB-IP 推流线程、渲染线程之间）**严禁存在任何 FIFO 队列、环形缓冲区（ring buffer）或帧缓冲池**。
   - 跨时间域只允许无队列的**最新状态快照 / 双槽覆写读取**（如原子双槽 SMP1、互斥保护的单一最新状态结构体，写端直接覆写最新态、读端按自身真实实时节拍无阻塞消费此刻快照），严禁排队积压、反压拖慢另一时间域或跨时间域重放历史旧帧。
3. **唯一允许的慢放可见现象**
   - 单片机实时度不足（`RTF < 1`）所造成的唯一允许现象，只能是己方机器人的物理运动与单片机虚拟串口节奏变慢；**绝不允许导致雷达、雷达内置 IMU 或视频流的时间基失真、频漂、积压、延迟攀升或丢步撕裂**。
4. **工程反模式（红线禁止）**
   - **严禁跨时间域环形队列 / FIFO 缓冲**：在 HIL sim-tick 与实时雷达/内置 IMU/视频流线程间使用 ring buffer 传递位姿、IMU 采样或图像帧，导致慢放时读空停顿/追赶抖动或消费滞后时积压重放旧帧。
   - **严禁仿真步长/计数污染实时外设**：用 MCU 仿真 tick 触发雷达点云/内置 IMU/相机出帧，或把固定 `sim_dt` 硬编码进与真实 wall-clock 时间戳配对的加速度/角速度换算与采样节拍，引发 `RTF < 1` 下的频漂、时间基失真或位姿/IMU 尺度撕裂。
   - **严禁跨时间域阻塞等待**：让实时相机或雷达线程等待 MCU 单步或 CDC 报文完成，或让实时外设发送反压阻塞 1 kHz HIL 闭环。

## 三、算法外设桥（UVC / 海康 U3V / USB CDC / MID-360）铁律

1. **零内核驱动、零系统权限持久化侵入**
   - Windows 侧严禁写任何内核驱动；面向 WSL2 与原生 Linux 统一走纯用户态 **USB/IP**（Windows 侧 USB/IP 严格回环防防火墙弹窗；Windows→WSL2 用 `wsl.exe -d <distro> -u root`，原生 Linux 按需 `pkexec` 或 `sudo`，**严禁自动安装免密 sudoers 或 udev 规则**）+ 原生 UDP（MID-360）。
   - **原生 Linux 挂载授权**。首次自动挂载 USB/IP 外设或配置 MID-360 虚拟回环 IP 对时经 `pkexec`（无图形会话用 `sudo -n`）启动引擎私有助手，一次运行共用一次授权。匿名管道逐行传 JSON，固定用户和状态文件，挂载限本机，回环别名限规范 `/32` 非回环单播地址且卸载/删别名均校验本会话归属。HIL 启停重绑保留未变雷达路由；退出、断管或父进程终止时自动清理端口、软链和回环别名。取消授权或助手异常退出后仅在用户重新开启外设时再请求（取消前已排队的自动挂载指令不再补弹）。
   - **WSL2 保活、陈旧挂载自愈与秒速卸载（WT-59）**：持续检测 WSL2 链路保活，遇异常断连自动清理陈旧 `vhci_hcd` 挂载并自愈恢复；卸载采用 socket-first 快速停流避免阻塞卡顿。
   - **避开 `3240` 端口冲突**：Windows `usbipd-win` 独占 `TCP 3240`，SimMaster 首选 **`3241`** 起顺延（`3241..3259` → `0`）。
   - **淘汰免特权 PTY**：串口统一走真内核 `/dev/ttyACM*`；WSL 枚举过滤 `docker-desktop*`，解析 `wsl.exe -l -v` 兼容 UTF-16LE 与 `WSL_UTF8=1` 及中英文状态词。
2. **USB/IP 安全热重挂（绝不再犯 `device firmware changed`）**
   - 切换 UVC ↔ 海康 U3V 或改描述符/自定义分辨率重挂时，向 `/sys/devices/platform/vhci_hcd.0/detach` 写入后，**必须轮询等待 `status` 恢复空闲 `004`、`local_busid == '0-0'` 且旧 sysfs 彻底消失并留 ~80 ms 稳定间隔**，绝不可 0 ms 立即重挂同一 `rhport`。
   - 退出程序时限时同步等待 `vhci_hcd` 卸载与临时软链清理零残留；固定软链路径若恰与内核已分配真实节点一致（如 `/dev/video0` / `/dev/ttyACM0`）安全跳过不报错。
3. **外设身份标准化与查看器实战坑**
   - **海康 U3V**：默认 `Hikrobot / MV-CS016-10UC / DA0000001`，`VID:PID` 固定只读 `2bdf:0001`，上报真实 usbfs `/dev/bus/usb/BBB/DDD`，支持自定义偶数宽高与 GenICam 反控；MVS 5.1 关闭引导页路径为 **`/opt/MVS/bin/Cfg/LocalConfig.ini`**（非 `Temp/Data/`！）；WSL2 Aravis 启动附 `GST_PLUGIN_FEATURE_RANK=gtkglsink:NONE,glimagesink:NONE,xvimagesink:NONE` 避开 Mesa ZINK/EGL 空白画面。
   - **标准 UVC**：默认对齐常见免驱摄像头 `0c45:6366 / Generic / USB Camera / 200901010001`，支持自定义偶数宽高热重挂。
   - **USB CDC 串口**仅映射 `local/ecu.json` 声明的通道。身份依次采用用户填写值、固件 EP0 实报值和 STM32 默认值（`0483:5740` / `STM32 Virtual ComPort`）。GDB 断停固件时保留 Linux `/dev/ttyACM*`。
4. **Livox MID-360 纯 UDP 虚拟雷达**
   - 标准 5 端口族：`56000` 发现、`56100` 控制、`56200` **1 Hz `0x0102` 状态推送**、`56300` 10 Hz 点云、`56400` 200 Hz 同源纳秒时钟 IMU（冲突静默整体平移 10；自动化测试使用随机临时 UDP 端口避免 CI 冲突）；点云、状态与内置 IMU 均按真实实时单调时钟独立推进并仅读取无队列最新位姿快照，绝不随 MCU 慢放降频。
   - **WSL2 NAT 同 `/24` 副地址自动增删**：启用雷达时经 `wsl.exe -d <distro> -u root` 自动挂载同 `/24` 副地址（优先 `<雷达前三段>.2`），关闭/切发行版/退出时自动 `ip addr del` 零残留——**严禁在 Linux 跑常驻后台中继进程，也不强制用户改 `.wslconfig` 镜像模式**。术语统一「雷达 IP / 主机 IP」。

---

## 四、工具链、严格回环租约与打包边界

- 工具链按 `tools/<工具>/<平台>/` 安装并校验下载摘要，原生构建按平台隔离在 `build/<平台>/<模块>/`（Web 位于 `build/web/`）。
- **回环和单一操作权租约**。本机 HTTP 和 WS 默认在 `127.0.0.1:18740–18744` 选用空闲端口。[独立引擎](../engine-cli.md)支持自定义范围。局域网监听须显式开启并使用独立配对口令，禁止 mDNS 和局域网静态站。同一时刻只有主控可写，`control.takeover` 接管时 MCU、WSL 和联机保持连接。
- **Windows 资源**。保留 `SimMaster.Engine.exe` 官方 `icon.ico` 和 `SimMaster` / `SimMaster Contributors` PE 元数据。
- **外设入口**。`SimMaster.Engine usbip` 由 C++ 管理挂载、软链、状态和卸载。WSL2 仅使用内置的短 shell 命令和系统工具。`SimMaster.Engine doctor` 与 `check` 共用自检、预览和显式配置入口，海康相机优先 MVS 再选 Aravis。运行时禁用 Python、外置挂载脚本或仓库级 `scripts/`。

---

## 五、绝不再犯（高频踩坑清单）

- **绝不再犯 1**：把 1 kHz QEMU 物理闭环放进浏览器/WebSocket 被 Win11 EcoQoS 后台节流打穿。
- **绝不再犯 2**：USB/IP `detach` 后 0 ms 同口 `attach` 引发 `device firmware changed` 踢掉设备，或写死 `3240` 与 `usbipd-win` 冲突。
- **绝不再犯 3**：MVS 5.1 引导配置错写 `Temp/Data/` 或 WSL2 Aravis 漏关 `glimagesink`。
- **绝不再犯 4**：在后端重复维护裁判/直控造成前后端脑裂，或给 传感器模块 留死依赖与写死假 `200_000` 点/秒占位。
- **绝不再犯 5**：挂载与实际采集分开验收。相机停流或失去消费者时清空旧帧和延迟，测试后台时同时核对雷达与 CDC 收发。
- **绝不再犯 6**：在 1 kHz HIL 仿真步进与实时雷达/内置 IMU/视频流线程之间放置环形队列或缓冲区，或用 sim-tick / 硬编码 `sim_dt` 驱动与真实 wall-clock 时间戳配对的传感器输出与加速度/角速度缩放，导致 MCU `RTF < 1` 时外设时间基失真、频漂、积压或丢步撕裂。
