# 本地引擎、电控（Renode）与算法外设域 · 用户约定与防再犯清单

> 汇总原 `SimMaster` 与当前重构电控（`MCU-1 ~ MCU-1.4`、`hardware-pitfalls.md`）、算法外设（`Algo-1 ~ Algo-5`、`mid360-lidar.md`）与极薄 `.NET 8` 回环引擎架构的全部约定。跨模块硬契约见 [ARCHITECTURE-CONTRACT.md](../ARCHITECTURE-CONTRACT.md)，全站缺陷样本库见 [LIVE-BUG-DOSSIER.md](../LIVE-BUG-DOSSIER.md)。

---

## 一、Renode 1 kHz HIL 锁步与极薄后端边界

1. **1 kHz 原生单车 HIL 归属后端 + 本机慢速隔离**
   - 真单片机（Renode）1 kHz 物理闭环留在后端极薄单车原生 MuJoCo HIL 内核（规避浏览器 Win11 EcoQoS 后台节流与 JS 定时器 ~395 ms 长尾冻结），前后端 WS 仅 `60–120 Hz` 同步位姿/遥测；宿主机算力不足导致 Renode `< 1.00×` 时**仅放慢本机单车推进速率，绝不拖慢全场时钟**。
   - **极简瘦后端（严禁双裁判/双直控脑裂）**：前端是全端唯一 2027 裁判与直控真源；后端彻底清除直控/弹道/裁判重复代码，真单片机所需裁判串口帧由前端推轻量状态给后端封装进 Renode UART/CAN；MID-360 射线由前端计算经二进制 WS 推给后端封包发 UDP（切断 `SimMaster.Sensors` 对 `SimMaster.Physics` 的依赖）。
   - 前后端共享 XML 保持自动化 `< 2 mm` 落地与力矩对拍护栏；MCU HIL 模式下前端低频（10–30 Hz）同步场地动态道具与远端车位姿到后端单车世界防撞空气墙。
2. **隔离、固件存储与进程生命周期**
   - 每车独立 Renode 进程、每板独立 ELF；资产包出厂 ELF 已 `strip` 瘦身（`< 500 KB`）且只读；OpenOCD 覆写固件、还原默认与清空板载存储按 `<车型>/<板ID>` 隔离在用户目录——**还原不擦板载存储，清空存储不删覆写固件**。
   - 预编译 `SimMaster.RenodePlugins.dll` 跳过运行时 Roslyn 编译；1 kHz 热循环严禁打 `Info` 日志；切回直控或退出时异步后台强杀 Renode 进程树（**绝不在主线程同步 `WaitForExit(5000)` 卡死**）。
   - **便携 Renode 1.17.1 随包完整保留不裁剪**：严禁为了瘦身裁剪 Renode 运行时组件；允许精简 `.NET 8` 引擎调试诊断库并去重 `runtime/{mujoco,render}` 共享副本（统一由 `resources/runtime/{engine,mujoco,renode,render,scripts}/` 解析）。
   - **MCU HIL 实时入参、热更新与裁判透传**：接通无限功率/超电/弹速散布实时入参；电气参数滑块热更新不杀重启 Renode；重置比赛清超电过载缓冲；`sim.refereeSync` 容忍浮点反序列化零 `JsonException`；`0x0301` 自定义 UI 图元全量透传前端实绘。
   - OS 级父亡子灭：Renode / OpenOCD / `render` 子进程绑定 Windows `JobObject (KILL_ON_JOB_CLOSE)` 或 Linux `PR_SET_PDEATHSIG`。
3. **11 项电控底层硬坑（绝不再犯）**
   - **DMA 重载**：Renode 原生 `DMA.STM32DMA` 重启 `CR.EN` 不重载 `M0AR`，必须用 `Stm32F4Dma.cs`（F4/H7 共用）。
   - **H7 USART**：原生 `STM32F7_USART` 丢失 `CR1.IDLEIE`，必须用 `Stm32H7Usart.cs` 且同时实现 8/16/32-bit 总线接口。
   - **F4 bxCAN**：原生 `STMCAN` 与 HAL `INRQ/SLEEP` 死锁，须由自研 CAN 插件接管并在 `.repl` 屏蔽原生 `can1/can2`。
   - **CherryUSB DWC2 & EP0 描述符**：上电 FIFO 非零（`GRXFSIZ`/`DIEPTXF`/`GRSTCTL.AHBIDL`），读完末字再置 OUT 完成位；EP0 完整响应 `GET_DESCRIPTOR`（Device + String）提取真实固件 `VID:PID`/产品名/序列号。
   - **位带区与 BMI088**：F4 `.repl` 保留 `bitbandPeripherals` / `bitbandSram`；MC02 在 `SPI2` 挂 `Bmi088SpiSensor` 防 84 ms 复位空等。
   - **VT13 CRC16 勘误**：官方 PDF 正文误写无反转 CCITT-FALSE，实机与固件实际为**反射多项式 `0x8408`、初值 `0xFFFF`、无终异或（`CRC-16/MCRF4XX`）**。
   - **Windows `%TEMP%\renode-<PID>` 闪退**：启动 Renode 必用 `--disable-gui --plain --port -1` + `CREATE_NO_WINDOW`，启动前必须清理非存活 `renode` 进程对应的 `%TEMP%\renode-*` 目录（防 PID 复用引发 `Win32Exception (5) 拒绝访问`），退出清理自身目录。
   - **热烧录 / ELF LMA / GDB 停机**：热烧录在 `machine.Reset()` 后**严禁再调 `cortexM.Reset()`**（会清 VTOR 致首拍 HardFault）；提 Flash 必用 **LMA（`p_paddr`）** 非 VMA；`GdbStub` 建连先吸收初始 `$S05#b8`；软件断点订阅 `CortexM.Halted`；F4 修正 `0xE000ED00 CPUID = 0x410FC241`；单板停核走从时钟门控，恢复按代次接入当前世界步并丢弃停机期过期串口/CAN。
   - **OpenOCD 原生入口与离线语义**：项目根目录与桌面包根目录统一 `openocd_proxy/bin/openocd.exe`（Linux/macOS 为 `openocd`）。原生 apphost 复用引擎 .NET 8，EmberProbe 通过 `../scripts/{interface,target}/` 查找配置。未启动或断 SWD 必报 `Error: Error connecting DP: cannot read IDR` + `Error: DP initialisation failed`。
   - **供电、电池与五连杆执行器**：电池（$V_{oc}\in[18,26]\text{ V}$ 默认 `25.2 V`，$R_{int}\in[0,100]\text{ m}\Omega$ 默认 `40 mΩ`）与超电共用同一母线电压解析解；轮腿仅左右驱动轮计入 `chassis` 限功，4 颗 DM8009 归 `gimbal` 并计入整车总负荷；五连杆经 $J^T$ 映射后须解除 MuJoCo 执行器 `ctrllimited` 上限防起跳后仰甩头；`mj_step` 后刷新姿态防 IMU 错拍；上行 `0x0301` 严格按合法帧尾计时 `30 Hz` 限频丢帧。
   - **已证伪性能死胡同**：固件 `__WFI()` 启用后调高 MIPS（168→336）零收益；`DOTNET_gcServer=1` Renode 默认已开无增益。

---

## 二、算法外设桥（UVC / 海康 U3V / USB CDC / MID-360）铁律

1. **零内核驱动、零系统权限持久化侵入**
   - Windows 侧严禁写任何内核驱动；面向 WSL2 与原生 Linux 统一走纯用户态 **USB/IP**（Windows 侧 USB/IP 严格回环防防火墙弹窗；Windows→WSL2 用 `wsl.exe -d <distro> -u root`，原生 Linux 按需 `pkexec`，**严禁自动安装免密 sudoers 或 udev 规则**）+ 原生 UDP（MID-360）。
   - **WSL2 保活、陈旧挂载自愈与秒速卸载（WT-59）**：持续检测 WSL2 链路保活，遇异常断连自动清理陈旧 `vhci_hcd` 挂载并自愈恢复；卸载采用 socket-first 快速停流避免阻塞卡顿。
   - **避开 `3240` 端口冲突**：Windows `usbipd-win` 独占 `TCP 3240`，SimMaster 首选 **`3241`** 起顺延（`3241..3259` → `0`）。
   - **淘汰免特权 PTY**：串口统一走真内核 `/dev/ttyACM*`；WSL 枚举过滤 `docker-desktop*`，解析 `wsl.exe -l -v` 兼容 UTF-16LE 与 `WSL_UTF8=1` 及中英文状态词。
2. **USB/IP 安全热重挂（绝不再犯 `device firmware changed`）**
   - 切换 UVC ↔ 海康 U3V 或改描述符/自定义分辨率重挂时，向 `/sys/devices/platform/vhci_hcd.0/detach` 写入后，**必须轮询等待 `status` 恢复空闲 `004`、`local_busid == '0-0'` 且旧 sysfs 彻底消失并留 ~80 ms 稳定间隔**，绝不可 0 ms 立即重挂同一 `rhport`。
   - 退出程序时限时同步等待 `vhci_hcd` 卸载与临时软链清理零残留；固定软链路径若恰与内核已分配真实节点一致（如 `/dev/video0` / `/dev/ttyACM0`）安全跳过不报错。
3. **外设身份标准化与查看器实战坑**
   - **海康 U3V**：默认 `Hikrobot / MV-CS016-10UC / DA0000001`，`VID:PID` 固定只读 `2bdf:0001`，上报真实 usbfs `/dev/bus/usb/BBB/DDD`，支持自定义偶数宽高与 GenICam 反控；MVS 5.1 关闭引导页路径为 **`/opt/MVS/bin/Cfg/LocalConfig.ini`**（非 `Temp/Data/`！）；WSL2 Aravis 启动附 `GST_PLUGIN_FEATURE_RANK=gtkglsink:NONE,glimagesink:NONE,xvimagesink:NONE` 避开 Mesa ZINK/EGL 空白画面。
   - **标准 UVC**：默认对齐常见免驱摄像头 `0c45:6366 / Generic / USB Camera / 200901010001`，支持自定义偶数宽高热重挂。
   - **USB CDC 串口**：身份解析优先级 **用户手填 > 固件 EP0 实报 > STM32 官方兜底（`0483:5740` / `STM32 Virtual ComPort`）**；仅映射 `ecu.json` 声明通道；GDB 断停固件时不踢掉 Linux `/dev/ttyACM*`。
4. **Livox MID-360 纯 UDP 虚拟雷达**
   - 标准 5 端口族：`56000` 发现、`56100` 控制、`56200` **1 Hz `0x0102` 状态推送**、`56300` 10 Hz 点云、`56400` 200 Hz 同源纳秒时钟 IMU（冲突静默整体平移 10；自动化测试使用随机临时 UDP 端口避免 CI 冲突）。
   - **WSL2 NAT 同 `/24` 副地址自动增删**：启用雷达时经 `wsl.exe -d <distro> -u root` 自动挂载同 `/24` 副地址（优先 `<雷达前三段>.2`），关闭/切发行版/退出时自动 `ip addr del` 零残留——**严禁在 Linux 跑常驻后台中继进程，也不强制用户改 `.wslconfig` 镜像模式**。术语统一「雷达 IP / 主机 IP」。

---

## 三、工具链、严格回环租约与打包边界

- **便携工具链复用**：构建引擎优先查找 `tools/<platform>/{renode,mujoco}`（缺失时由 `scripts/build-engine.mjs` 自动从官方源下载并校验 SHA-256），兼顾回退本机 `../SimMaster/tools/`，禁止修改宿主机全局工具；后端中间产物按 RID 隔离于 `build/backend/<rid>/`。
- **严格回环 WS 与单一操作权租约（无 mDNS / 无内嵌局域网服）**：本机 WS 严格仅绑定 **`127.0.0.1:18740`**（遇占顺延），彻底移除 mDNS 与内嵌局域网 Web Server 避免 Windows 防火墙弹窗，同时保留 `SimMaster.Engine.exe` 官方 `icon.ico` + `SimMaster` / `SimMaster Contributors` PE 元数据；同一时刻仅 1 个 `ActiveControllerClientId` 可写，支持 `control.takeover` 原子接管且接管期间 MCU/WSL/联机不断开。
- **挂载辅助脚本**从 `backend/SimMaster.Sensors/runtime/usbip_attach.py` 复制一份到桌面包 `resources/runtime/scripts/`（Windows、Linux）或独立引擎 `runtime/scripts/`。Windows 宿主无需安装 Python。根目录单文件纯标准库 `SimSensors.py` 面向用户（先 MVS 后 Aravis，不含 Livox Viewer 2 探测项，执行前打印最简底层命令，零开发纠偏文案）。仓库级 `scripts/` 严禁进入发布 ZIP。

---

## 四、绝不再犯（高频踩坑清单）

- **绝不再犯 1**：把 1 kHz Renode 物理闭环放进浏览器/WebSocket 被 Win11 EcoQoS 后台节流打穿。
- **绝不再犯 2**：USB/IP `detach` 后 0 ms 同口 `attach` 引发 `device firmware changed` 踢掉设备，或写死 `3240` 与 `usbipd-win` 冲突。
- **绝不再犯 3**：MVS 5.1 引导配置错写 `Temp/Data/` 或 WSL2 Aravis 漏关 `glimagesink`。
- **绝不再犯 4**：在后端重复维护裁判/直控造成前后端脑裂，或给 `SimMaster.Sensors` 留死依赖与写死假 `200_000` 点/秒占位。
- **绝不再犯 5**：忽略 `%TEMP%\renode-<PID>` 清理或漏解五连杆 `ctrllimited` 导致闪退或起跳甩头。
