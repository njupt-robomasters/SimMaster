# MCU 闭环与调试验收

[2026-12-28 性能报告](MCU-PERF-20261228.md)记录了出厂固件在 macOS 上的核心和 7V7 桌面对照、逐步计时、指令差异与 Windows 和 Linux 的原生验证。

## 重编并比较两种后端

在具备桌面工具链的原生构建机上关闭其他仿真会话，在仓库根目录运行以下命令。Windows 使用现有 MSYS2 UCRT64 和支持原生文件符号链接的构建目录。若安装目录不是 `C:\msys64`，将当前终端的 `MSYS2_ROOT` 指向它。脚本只在编译 QEMU 的子进程中设置 MSYS2 搜索路径。

```sh
node scripts/bench-mcu-suite.mjs
```

脚本重新配置并编译本机 QEMU，运行全部原生测试，构建 Engine、Web 与 Desktop，在 Windows 还构建光追渲染器。随后用新解包的双后端桌面和仓内出厂固件各跑三轮 10,000 步，串行测量 7V7 WebGPU，Windows 另测高画质硬件光追（均衡）。复用已有成品可加 `--package latest`。只复测单一路径可用 `--renderer three-webgpu` 或 `--renderer render-shm`。结果在 `tmp/mcu-suite/run-*/summary.md`，同目录保存分项日志与桌面原始读数。

每组由静音无头的成品应用切换后端、登录席位、驱动 VT13，切回第三人称并预热到至少 10 个仿真秒。画面上限设为 60 FPS，连续记录 60 墙钟秒。探针每 500 ms 读取最新状态，保留每 10 秒 RTF。首次位姿从匹配车型、机器人和后端的启动请求算到首个非零板卡时刻。光追场景按同一条渲染通道核对 `session.init` 和 `settings.apply` 请求的画质、`session.ready` 报告的显卡、`surface.ready` 确认的共享内存画面与实际渲染后端。通道关闭、显卡或光追回退、共享画面未就绪或 Windows 未运行 D3D12 时，本轮失败。

整机 CPU 取应用遥测，Windows 优先使用 PDH 利用率。应用各进程 CPU 取窗口两端的累计进程时间差，单位为逻辑核。应用占比为核数之和除以机器逻辑核数。两种 CPU 口径在变频时不可直接相减。位姿 P95/P99 为 WebSocket 到达间隔，单步分位数另见独立基准。

一键复测还会在正式计时后单独跑一轮 QEMU 分段诊断。可用 `node scripts/bench-mcu.mjs --package latest --qemu-profile` 单独重跑核心和诊断。每块板每千步写一次增量，逐板校验步数、连续性和指令总数。`All` 包含初始 Wire 握手，`Steady` 排除首个千步，比较每步收发应看后者。事件循环含休眠，执行含 MMIO，等待命令含宿主工作。它们在不同线程上重叠，不能加总。诊断轮不参与速度排名，结果在 `summary.json` 的 `profiles` 和各板 `profile/emulator.log`。

## 从打包目录复测

在仓库根目录执行。桌面程序独立运行。自动化脚本需要 Node.js 22+，基准使用 .NET 8 SDK 编译验收工具，调试使用 Arm GNU Toolchain 的 `arm-none-eabi-gdb`。脚本优先查找仓内工具。固件来源和包内路径见[固件](MCU-FIRMWARE.md)与[桌面包](MCU-DESKTOP.md)。

```sh
./SimMaster.sh desktop
node scripts/verify-mcu-debug.mjs --package latest --both-firmware
node scripts/bench-mcu.mjs --package latest --both-firmware --repeat 3
```

Windows 用 `.\SimMaster.ps1 desktop` 启动。`--package latest` 选择本机 RID 最近解包的产物。也可指定解包目录，macOS 可直接指向 `SimMaster.app`。建议关闭游戏再跑基准，避免 GPU 和 CPU 争用。脚本不结束其他用户的进程。每次测试在 `tmp/qemu-mcu-macos/` 新建子目录，标准输出的第二行给出路径。

- `factory` 使用包中实际出厂镜像，默认来自仓内资产。显式指定 `--firmware-dir build/rmpp-2027` 打包时才换成重编的 2027 镜像。`--extra-firmware-dir build/rmpp` 另存保留全部符号的上游 `original`，单测原版可用 `--firmware-dir original`。
- `--backend renode|qemu`、`--profile <profile>`、`--board <boardId>` 可筛选。基准的 `--board` 断开同车其他板，`--mips <n>` 会替换指令预算，两种结果仅供诊断。
- `--include-repository` 额外复测当前树 `assets/robots/` 中随仓分发的 ELF，逐板从 `ecu.json` 解析路径并复制到本次 `inputs/`。这一组标为 `repository`，不改变默认固件。轮腿随仓版本使用 WFI 等待下一拍。对照最新 rmpp 时应同时查看实际指令数和稳态 RTF。
- `--steps` 默认 10000。`--repeat` 每轮颠倒仿真器顺序。正式对比建议奇数次重复，报告取 RTF 居中的完整一轮，保留所有轮次和范围。

## 统一输入与观测

在 `lab_flat` 加载同一车的物理模型和 ECU，比较时校验 ELF 的 SHA-256、板卡、MIPS 和物理步数。验收进程使用本工作树的 `SimMaster.Mcu.Bench`、包内资产、原生 MuJoCo 及两个包内仿真器。两板并发，同一台主机上的 A/B 组串行。桌面帧率和实时限速不进入基准。

| 仿真时间 | 输入与检查 |
| --- | --- |
| 0–1.8 s | C 档冷启，记录首个来自固件的 CAN 批次 |
| 1.8–4.4 s | 切 N 档，2.2–2.34 s 按 Pause。检查起身高度变化、稳定性及自主巡航 |
| 4.5–5.2 s | 依次给 VT13 两轴输入。5 s 向每路 CDC 写入 64 字节 |
| 5.5–10 s | 切 S 档。7.4–9.2 s 持续扳机并向视觉端点送 90 个数据包。统计触发前后的实际发弹、反馈、电量、裁判和串口 |

触发前的发弹单独列出。每 10 ms 对齐姿态时，按相邻点的最短带符号角差处理 ±π 跨越。巡航用 3–4 s 的偏航累计行程衡量。原版 13 字节裁判状态结构与仿真端 17 字节载荷不匹配，不能据此要求 2027 自绘 UI 或哨兵自主巡航。`factory` 额外检查这两项。阈值只在 [测试场景](../../scripts/fixtures/mcu-scenarios.json) 中声明，仿真器不读取场景表。

## 报表口径

| 指标 | 计算方式 |
| --- | --- |
| RTF | 仿真秒数除以整个无节流循环的墙钟秒数，含输入、采样和物理。加速倍数为同组 QEMU RTF 除以 Renode RTF |
| 单步 | 生产 `RobotHardware.Tick` 前后取单调时钟。按最近秩计算 P50、P95、P99，抖动用总体标准差，另列超过 1 ms 的比例 |
| 分段 | 全程和前 1,000 步之后分别列出每块板的指令总数、等 CAN、物理回调、等状态的每步均值。宿主回调与仿真器并行，等状态包含尚未完成的固件执行。计时区间内不查进程表 |
| 首帧 CAN | 物理世界加载完毕，启动仿真器前开始计时，收到第一批固件 CAN 时结束。另列板名、总线、ID 和仿真时间 |
| RSS 起点和终点 | 计时区间外各采集一次仿真进程常驻内存之和。共享页可能重复计数，不含宿主与 Electron。两次观测无法推断峰值 |
| CPU 与分配 | 仿真器逐进程及宿主总 CPU 秒数除以循环墙钟秒数。宿主分配取步进线程累计分配字节差除以步数，另列宿主各代 GC 次数 |
| 运行时体积 | 各自 `runtime/<backend>/` 目录的常规文件逻辑长度之和，不含共用引擎、固件、MuJoCo 及单独的源码 ZIP。内存与体积用 MiB |
| 可复现性 | `runs.json` 含每轮读数，`summary.json` 含代表轮和轨迹误差，`summary.md` 为对照表。每轮 `trace.json` 保留全部步时与 100 Hz 姿态 |

### 定位倍率差异

先比较两份 `environment.json` 和 `summary.json` 中的仿真器版本、固件散列、板数、每板 MIPS 及实际指令数。MCU 核频决定周期计数，MIPS 决定每个量子能执行多少条指令。改变后者可能改变控制行为。桌面稳态读数有实时上限，需同时对照不限速的整段 `rtf` 和去掉首个仿真秒的 `steadyRtf`。

逐轮的 `result.json` 含三个连续时间段。`waitForCanMs` 从发起步进到接收已仲裁 CAN，`physicsMs` 覆盖外设和物理回调，`waitForStateMs` 从回调结束到板状态收齐。处理器仿真和物理重叠，第三段只能说明宿主仍需等待多久。可用 `--board` 分别测每块板的执行成本，断开其他板后的姿态与输出不能作为整车效果。

单独定位 QEMU 可为 `node scripts/bench-mcu.mjs --package latest --backend qemu` 设置进程环境变量 `SIMMASTER_QEMU_PROFILE=1`。每板每 1,000 步输出一行 `SIMMASTER_QEMU_PROFILE` 到本轮 `emulator.log`，字段见 [QEMU 模块](../../backend/qemu-mcu/MODULE.md)。计数器和日志本身消耗 CPU，正式测量前撤销该变量。

## 独立验证

`verify-mcu-debug.mjs` 拉起成品引擎，在隔离配置目录逐板测量。目标为出厂镜像时在运行中打开 SWD，目标为用户镜像时在启动时打开。两种情况都校验烧录后遥测指向用户目录的镜像。指定 `--both-firmware` 时目标板先启动另一套固件，其余板保持目标版本。按 ELF 的 PT_LOAD 物理地址在共同覆盖区域寻找不同字节，烧录前后分别执行全段核对与同址读回，再比对持久化文件的 SHA-256。若没有可区分的共同字节，报告会明确标注。调试服务仅使用 `127.0.0.1:0`，第二个代理从 SWD 文件发现端点，随后验证 `halt`、`mdw`、`resume`、带空格路径的 `program ... verify reset`、独立 `verify_image`、GDB 硬件断点、内存读写与还原。FastTcl 每 10 ms 读取 `uwTick` 和 DWT，1 秒内采 101 点，以首尾墙钟计算实测频率。另以 DWT 周期增量除以 `uwTick` 增量核对虚拟时钟，允许两个毫秒边界与 1% 散读偏差。界面示波器使用独立的仿真时间轴，CSV 按 WS 样本逐点复核。

每次 GDB 连接均要命中硬件断点，将实际 PC 对照本次 ELF 的第 15 号异常向量并去掉 Thumb 状态位。有符号表时额外按名称核对 `SysTick_Handler` 与 `uwTick`。随仓出厂镜像已剥离符号，探针只识别这套 HAL 的 Thumb 跳转与计数器加载序列，核对地址属于板上 RAM，要求连续两次硬件命中间增量为 1，再测试写入和恢复。无法识别时直接报错。`--gdb-repeat N` 在同一块运行中的板卡上重复连接、设置断点和分离，N 取 1 至 100，默认为 1。复测完整 DWARF 与 C++ 内联栈可用以下命令。

```sh
node scripts/verify-mcu-debug.mjs --package latest --firmware-dir original --profile tunnel_sentry --gdb-repeat 100
```

握手后每个 WebSocket 连接可发 `mcu.scopeSubscribe`，载荷为 `{"enabled":true}` 或 `{"enabled":false}`，无需等待回包。最后一个订阅者关闭或断开后停止采样。订阅跟随连接跨后端保留，其他配置仍要求控制租约。同席位跟随窗口显示活动后端，接管时沿用当前会话，用户主动切换时才修改本地启动偏好。

```sh
node scripts/verify-mcu-desktop.mjs --package latest
node scripts/verify-mcu-ranges.mjs --package latest
node scripts/verify-mcu-rtos.mjs --package latest
node scripts/verify-mcu-timers.mjs --package latest
node scripts/verify-mcu-usb.mjs --package latest
```

随包附有原版 ELF 时，可给第一条命令增加 `--both-firmware`。此时还会使用独立存档逐板输入原版路径，核对实际导入文件、面板标签和遥测，在抽屉打开时还原默认固件。

为第一条命令增加 `--live-fire` 可独立核验实弹。探针切换到第一人称，用 VT13 的 S 挡、Trigger 和左摇杆驱动实际机构，检查新发射事件与初速。对发送 0x0301 的出厂镜像，还要比对自绘画布与板卡的图元数，并检测非透明像素。若与 `--steady-seconds 60` 同用，实弹环节在该场景的性能采样结束后进行。

后三项使用 Arm 交叉编译器编译独立探针。首次运行会获取校验过的上游依赖。覆盖裸机、FreeRTOS、RT-Thread、两芯片 TIM 更新频率与 PWM DMA、STM32Cube 单路与双路 CDC 回环。裸机在运行中重装 SysTick，用 DWT 测量重装至首次中断的周期，再用中断计数、CVR 与 ICSR 还原连续时钟，检查 8 ms 忙等和相邻读数。CherryUSB 由真实 rmpp 固件覆盖。外设边界与低层测试见 [QEMU 模块](../../backend/qemu-mcu/MODULE.md)。
