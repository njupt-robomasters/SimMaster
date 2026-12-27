# 本地引擎、电控与算法外设域历史归档 · 2026-12（极薄回环引擎、1.00× Renode 与 WSL2 保活收口）

> 归档自 `agents/TODO.md` Wave 1–7D 及 2026-12-27 收口波次（已全部合入主线并实机验图）。当前有效引擎约定见 [conventions.md](../notes/conventions.md)。

## 2026-12-28 Windows 成品随包复查

01:21–01:24，耗时和 Token 计入[合流](../../REPORT.md)。`aad6456` 中文空格解压路径，1097 项脚本树一致。EmberProbe 预检、F407 / H723 仿真烧写、波形 3569 / 1839 点与并发 GDB、离线拒写、转发和清理共 90 项，见 `tmp/openocd-e2e/desktop-1798392090127868600/evidence.json`。真板到原生配置。Win → WSL2 仅注入回环选路，UVC / U3V / CDC 分别 2.886 / 2.097 / 2.869 s 恢复。MID-360 本地 UDP 20 帧和 400 包，另经测试管道跨系统后回环复验。生产网卡直发按代码推演。见 `tmp/sensor-qa/all-4upiuv72/report.json` 与 `tmp/final-qa/aad6456-wsl.jpg`。

## 2026-12-28 WSL OpenOCD 与 Windows、Linux 两条外设路径

00:17–01:01 · 44m / 55m · 14.6M / 17M，含 14m 会话等待。提交 `b745f6d`。Ubuntu 24.04.1 的 OpenOCD 0.12 仅接受 ST-Link 的 `dapdirect_*`，按命令能力适配 EmberProbe 的 SWD、JTAG 参数。Windows、Ubuntu 各用原生 OpenOCD 载入 F4、H7 脚本。Linux x64 自包含 Release 零警告，原参数复验 90 项，ST-Link、J-Link、CMSIS-DAP 在 noinit 下完成配置，硬件烧录待接实板。Renode F407 / H723 运行中用 EmberProbe 代码预检、烧录校验、控制、Tcl 连续采样，与 GDB 多架构版同时读写并恢复内存，分别采样 4836 / 2435 点，3920 / 1824 个不同值。见 `tmp/openocd-e2e/linux4.log` 和 `linux-1798390568391739186/evidence.json`。

复盘。WSL 从挂载盘大仓启动时，ASP.NET 遍历工作目录并监听用户工程。13.045 s 时 3612 个监听尚未就绪。固定应用目录后 2.052 s 就绪，182 个监听。工作目录含坏配置的两项测试先复现，修复后 6/6。见 `tmp/sensor-qa/boot-before.log`、`boot_probe.log`。首轮 GDB 缺 Python 数据目录，补齐同版本工具数据后复测通过。

同一 Ubuntu 内运行 Linux 引擎并挂给本机 Linux，原生 vhci 路径 UVC、U3V、CDC 复挂 0.816 / 0.897 / 0.906 s，串口两次写 64 读 144 B。Windows → WSL2 仅注入回环选址，用原样挂载脚本复挂 2.101 / 1.979 / 2.200 s，写 64 读 144 / 216 B。画面同向，蓝 3、地面完整，UVC 平均绝对误差 0.563，U3V 逐像素一致。退出回收完成。见 `tmp/sensor-qa/linux-all-9itist7x/`、`all-qvaj3k65/`、`wsl-rerun.jpg`。

MID-360 两端分别本地 UDP 实收点云 20 帧和 IMU 400 包。WSL2 NAT 下跨系统直发回环 0/10。将 Windows UDP 原包经测试管道交给 Ubuntu 后在 Linux 回环验证，420 包摘要、时间戳和 SimSensors CRC 均匹配。产品的虚拟网卡直发为代码核验，`SensorRoute` 选路及 `SensorsBridgeCoordinator` 临时同网段地址走独立链路。见 `tmp/sensor-qa/lidar-x32ukmdk/report.json`。

## 2026-12-28 OpenOCD 硬件转发、SWD 开关与 EmberProbe

23:40–00:17，37m / 50m，20.4330M / 24M。`219153f` 原生脚本与查询、端口就绪后公布 SWD、恢复命令读取即时状态。原生 3 探针 × 2 目标，仿真两板烧录和波形调试 90 项。过程、口径与实测见 [REPORT](../../REPORT.md) 及 `tmp/openocd-e2e/source-1798387914132529700/evidence.json`。

## 2026-12-27 反向挂载随包脚本复验

21:14:51–21:16:49，1m58s / 0.639621M，外设合计 11m51s / 3.983183M。`41f69fb` 中文空格目录解压，随包原样脚本与仓库 SHA-256 相符。测试进程加载包内 EngineServer，仅指定 SensorRoute.Local，经本机 WSL NAT 的 localhost 转发连接 Ubuntu vhci，原生 NAT 网卡选址由单测覆盖。UVC、U3V、Renode CDC 复挂 2.637 / 1.981 / 2.205 s，前后各取 5 / 3 帧，串口前后均写 64、读 144 B。MID-360 点云 20/20、IMU 400/400 校验通过。禁用、退场卸载、端口回收通过，两个引擎退出 0，vhci 空闲，子进程残留 0。目检低曝光画面，原图、UVC 复挂前后及 U3V 的蓝 3 装甲、轮底与平台边界一致。证据 `tmp/sensor-qa/all-3gex1puz/{report.json,contact.png}`。

## 2026-12-27 WSL 反向挂载与断线复挂

20:57:45–21:07:38，9m53s / 3.343562M（预算 20m / 6.0M，含后续解压包复测）。反向脚本现随预期宿主选择本机接口。镜像模式绑定 127.0.0.1:0，NAT 模式取到 Windows 网关的出口地址，Python 2/2。此机 WSL 为 NAT，实测通过测试进程仅注入 SensorRoute.Local，加载 425650a 解压包的引擎组件与新版脚本，经 localhost 转发走真实反向握手和 Ubuntu vhci。UVC / U3V / CDC 强制断开后分别 2.535 / 2.045 / 2.846 s 自动复挂，重新配置次数均为零。UVC 前后各 5 帧，U3V 前后各 3 帧像素逐字节一致，曝光回传 4100 μs。Renode CDC 前后写 64 / 64、读 144 / 168 B。主动禁用与退出释放通过，vhci 占用归零。目检低曝光蓝 3、平台与朝向一致，见 `tmp/sensor-qa/camera-newxm0a_/contact.png` 和 `tmp/sensor-qa/cdc-qlx9g9cy/report.json`。复核结果见上节。

## 2026-12-27 全链路攻坚

分时归属按工单切换估算，域内重叠时段取并集。Token 含缓存，分列依次为命中输入、未命中输入、输出。详见[完工报告](../../REPORT.md)与[实测矩阵](../../review/E2E-VERIFICATION-MATRIX.md)。

- **ARCH-DRIVE / MCU 增益 / MCU-OPENOCD** · 07:00:26–09:43:40 内累计 91m26s · 198.870270M（197.043929M / 1.607346M / 0.218995M）。`6e16748`、`f0a03ae` 按控制源和席位租约隔离迟到帧。双跳落地 z=0.484 m，基地 50% 到期，高地金盾 25%。`dddee7e`、`7d07701` 源码和解压包实跑原生 openocd_proxy，双板连通、烧录、离线及透传 65 项。切席复查启动序列和停止次数。
- **外设重连及 Renode 完整性** · 08:27:23–09:41:23 内累计 56m07s · 80.366409M（79.890147M / 0.371962M / 0.104300M）。`055a08b`、`8f4c8dd`。采集随租约释放，隔离回环接入 WSL vhci。断开前后 UVC 各 5 帧、U3V 各 3 帧，CDC 各写 64 读 144 字节，雷达 5 个 UDP 端口回收。回归另走随包脚本。

## 1. 极薄 `.NET 8` 回环引擎与单车 1 kHz HIL 锁步（Wave 1–7C）
- **去重瘦身与租约控制**：删除旧 `SimMaster.GameSim` 与重复裁判代码，由前端承担全端唯一 2027 裁判真源；后端收口为极薄无头 `.NET 8 SimMaster.Engine`（本机 WS 默认 `127.0.0.1:18740` + 顺延、单一 `ActiveControllerClientId` 租约与 `control.takeover` 原子接管）。
- **真单片机仿真 1.00× 实时全链路验通（Wave 7C / `E2E-VERIFICATION-MATRIX` 模块四）**：
  - 清场实测双板 `wheel_leg`（F407+H723）稳态 `0.998–1.004×`、`tunnel_sentry`（H723 6 kHz CAN）稳态 `1.000–1.003×`，均达 `1.00×` 实时且 GDB 开关全通；
  - 修复 `ArenaViewportController` 对 `mouseY` 二次取负导致的云台反转；修复浮点 `sim.refereeSync` `JsonException`；全量接通裁判串口 `0x0001..0x0301`、发射热量/弹量与真固件 45 图元 `0x0301` 自定义 UI 前端实绘；
  - WT-43 接通 MCU HIL 无限功率/超电/弹速散布实时入参、电气滑块热更新不杀重启 Renode 及重置比赛清超电过载缓冲。

## 2. 运行时去重、保留完整 Renode 与回环零防火墙（WT-52, 53→`be610bb`, 58, 59, 60, 64, `c9f497f`, `158d447`）
- **WT-52（`d56d38c`）& `be610bb`（精简引擎、去重运行库且完整保留便携 Renode）**：
  - `MujocoNative` 增加 `runtime/mujoco` 解析路径，消除 `engine/mujoco.dll` 与 `engine/runtime/render` 重复拷贝，精简 `.NET 8` 调试诊断库；
  - 在 `WT-53` 评估裁剪 Renode 后，于 `be610bb` 拍板定案：**随包完整保留未裁剪的 Portable Renode 1.17.1**，同时保留资产与运行库去重瘦身红利。
- **WT-58（`cd0eb89`）& WT-60（`b256e2b`）& `c9f497f`（零 Windows 防火墙弹窗加固）**：
  - 移除 mDNS（`0.0.0.0:5353`）与内嵌局域网 Web 服（`0.0.0.0:18088`），使引擎严格绑定 `127.0.0.1` 回环；
  - Windows 侧 USB/IP 改回环绑定杜绝防火墙弹窗；为 `SimMaster.Engine.exe` 补齐 `icon.ico` + `SimMaster` / `SimMaster Contributors` PE 元数据。
- **WT-59（`e664618`）& `c872e8f` & `158d447`（WSL2 外设全链路稳定与 CI 无冲突）**：
  - 实机验通 WSL2 `Ubuntu` UVC `/dev/video0`（5/5 MJPEG 帧）、海康 U3V `2bdf:0001` USB 3.0 枚举、STM32 CDC `/dev/ttyACM0` 真固件双向收发、MID-360 UDP 点云（10 Hz）+ 200 Hz 批量 IMU 及退场 `vhci_hcd` 零残留；
  - 新增 WSL2 长连保活、陈旧挂载自愈与 socket-first 快速卸载（WT-59）；
  - 精简 `SimSensors.py` 移除 Livox Viewer 2 探测项（`c872e8f`）；WSL 生命周期单测改用随机临时 MID-360 UDP 端口避免 CI 端口冲突（`158d447`）；
  - WT-64（`3b5e1aa`）将运行时挂载脚本唯一归口至 `resources/runtime/scripts/usbip_attach.py`。
