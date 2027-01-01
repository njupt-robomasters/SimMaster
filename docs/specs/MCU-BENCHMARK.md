# MCU 闭环与调试验收

先用同一车体分别导入纯车体和带本机扩展的 ZIP。纯车体能直控，且不显示板卡操作。带扩展时，`local/ecu.json` 声明的每块板都应使用 `local/firmware/` 下对应的出厂镜像。启用单片机仿真后再做下列闭环测试。

## 重编与复测

在具备桌面工具链的原生构建机上关闭其他仿真会话，在仓库根目录运行以下命令。Windows 使用现有 MSYS2 UCRT64 和支持原生文件符号链接的构建目录。若安装目录不是 `C:\msys64`，将当前终端的 `MSYS2_ROOT` 指向它。脚本只在编译 QEMU 的子进程中设置 MSYS2 搜索路径。

```sh
node scripts/bench-mcu-suite.mjs
```

脚本重新配置并编译本机 QEMU，运行全部原生测试，构建 Engine、Web 与 Desktop，同时构建光追渲染器。随后用新解包的桌面包和仓内出厂固件各跑三轮 10,000 步，串行测量 7V7 WebGPU，Windows 另测高画质硬件光追（均衡）。复用已有成品可加 `--package latest`。只复测单一路径可用 `--renderer three-webgpu` 或 `--renderer render-shm`。结果在 `tmp/mcu-suite/run-*/summary.md`，同目录保存分项日志与桌面原始读数。

每组由静音无头的成品应用登录席位、驱动 VT13，切回第三人称并预热到至少 10 个仿真秒。画面上限设为 60 FPS，连续记录 60 墙钟秒。探针每 500 ms 读取最新状态，保留每 10 秒 RTF。首次位姿从匹配车型、机器人和后端的启动请求算到首个非零板卡时刻。光追场景按同一条渲染通道核对 `session.init` 和 `settings.apply` 请求的画质、`session.ready` 报告的显卡、`surface.ready` 确认的共享内存画面与实际渲染后端。通道关闭、显卡或光追回退、共享画面未就绪或 Windows 未运行 D3D12 时，本轮失败。

整机 CPU 取应用遥测，Windows 使用 GetSystemTimes。应用各进程 CPU 取窗口两端的累计进程时间差，单位为逻辑核。应用占比为核数之和除以机器逻辑核数。两种 CPU 口径在变频时不可直接相减。位姿 P95/P99 为 WebSocket 到达间隔。

## 从打包目录复测

在仓库根目录执行。桌面程序独立运行。自动化脚本需要 Node.js 22+，调试使用 Arm GNU Toolchain 的 `arm-none-eabi-gdb`。脚本优先查找仓内工具。固件来源和包内路径见[固件](MCU-FIRMWARE.md)与[桌面包](MCU-DESKTOP.md)。

```sh
./SimMaster.sh desktop
node scripts/verify-mcu-debug.mjs --package latest --both-firmware
node scripts/bench-mcu.mjs --package latest --both-firmware --repeat 3
```

Windows 用 `.\SimMaster.ps1 desktop` 启动。`--package latest` 选择本机 RID 最近解包的产物。也可指定解包目录，macOS 可直接指向 `SimMaster.app`。建议关闭游戏再跑基准，避免 GPU 和 CPU 争用。脚本不结束其他用户的进程。每次测试在 `tmp/native/` 新建子目录，标准输出的第二行给出路径。

- `factory` 使用包中实际出厂镜像，默认来自仓内资产。显式指定 `--firmware-dir build/rmpp-2027/<platform>` 打包时才换成重编的 2027 镜像。`--extra-firmware-dir build/rmpp/<platform>` 另存保留全部符号的上游 `original`，单测原版可用 `--firmware-dir original`。
- `--profile <profile>` 选择战车。`--board <boardId> --mips <n>` 指定单板预算，其他板按清单运行。`--steps` 默认 10,000，`--repeat` 指定重复次数。

## 统一输入与观测

`bench-mcu.mjs` 在 `lab_flat` 启动真实宿主，借助 `sim.refereeSync` 发送比赛状态，在 WS 上订阅 100 Hz 示波器。每 10 ms 的原始采样时间必须连续。通过 USB/IP `1-2` 连接固件 CDC，读取所有接口，并在模拟时间 7.4 至 9.2 秒向场景指定的视觉口发送[测试帧](MCU-FIRMWARE.md)。测试包含 VT13 三挡、轮腿起身、哨兵巡航、转动、发射事件、落地与自绘图形。

RTF 为首末位姿的仿真时间差除以接收墙钟时间差。物理以 1 kHz 限速，短窗口受网络批量投递影响。`summary.md` 列每轮启动时间、负载、进程工作集、发射数。`summary.json` 与每轮 `result.json` 含板卡和动作数据。设备性能测试独占机器，分别记录桌面 FPS、相机客户端实收 FPS 与传输延迟。

## 独立验证

`verify-mcu-debug.mjs` 拉起成品引擎，在隔离配置目录逐板测量。目标为出厂镜像时在运行中打开 SWD，目标为用户镜像时在启动时打开。两种情况都校验烧录后遥测指向用户目录的镜像。指定 `--both-firmware` 时目标板先启动另一套固件，其余板保持目标版本。按 ELF 的 PT_LOAD 物理地址在共同覆盖区域寻找不同字节，烧录前后分别执行全段核对与同址读回，再比对持久化文件的 SHA-256。若没有可区分的共同字节，报告会明确标注。调试服务仅使用 `127.0.0.1:0`，第二个代理从 SWD 文件发现端点，随后验证 `halt`、`mdw`、`resume`、带空格路径的 `program ... verify reset`、独立 `verify_image`、GDB 硬件断点、内存读写与还原。FastTcl 每 10 ms 读取 `uwTick` 和 DWT，1 秒内采 101 点，以首尾墙钟计算实测频率。另以 DWT 周期增量除以 `uwTick` 增量核对虚拟时钟，允许两个毫秒边界与 1% 散读偏差。界面示波器使用独立的仿真时间轴，CSV 按 WS 样本逐点复核。

每次 GDB 连接均要命中硬件断点，将实际 PC 对照本次 ELF 的第 15 号异常向量并去掉 Thumb 状态位。有符号表时额外按名称核对 `SysTick_Handler` 与 `uwTick`。随仓出厂镜像已剥离符号，探针只识别这套 HAL 的 Thumb 跳转与计数器加载序列，核对地址属于板上 RAM，要求连续两次硬件命中间增量为 1，再测试写入和恢复。无法识别时直接报错。`--gdb-repeat N` 在同一块运行中的板卡上重复连接、设置断点和分离，N 取 1 至 100，默认为 1。复测完整 DWARF 与 C++ 内联栈可用以下命令。

```sh
node scripts/verify-mcu-debug.mjs --package latest --firmware-dir original --profile tunnel_sentry --gdb-repeat 100
```

握手后每个 WebSocket 连接可发 `mcu.scopeSubscribe`，载荷为 `{"enabled":true}` 或 `{"enabled":false}`，无需等待回包。最后一个订阅者关闭或断开后停止采样。跟随连接可独立订阅，其他配置要求控制租约。接管时复用当前 HIL 会话。

```sh
node scripts/verify-mcu-desktop.mjs --package latest
node scripts/verify-mcu-rtos.mjs --package latest
node scripts/verify-mcu-timers.mjs --package latest
node scripts/verify-mcu-usb.mjs --package latest
```

随包附有原版 ELF 时，可给第一条命令增加 `--both-firmware`。此时还会使用独立存档逐板输入原版路径，核对实际导入文件、面板标签和遥测，在抽屉打开时还原默认固件。

为第一条命令增加 `--live-fire` 可独立核验实弹。探针切换到第一人称，用 VT13 的 S 挡、Trigger 和左摇杆驱动实际机构，检查新发射事件与初速。对发送 0x0301 的出厂镜像，还要比对自绘画布与板卡的图元数，并检测非透明像素。若与 `--steady-seconds 60` 同用，实弹环节在该场景的性能采样结束后进行。

后三项使用 Arm 交叉编译器编译独立探针。首次运行会获取校验过的上游依赖。覆盖裸机、FreeRTOS、RT-Thread、两芯片 TIM 更新频率与 PWM DMA、STM32Cube 单路与双路 CDC 回环。裸机在运行中重装 SysTick，用 DWT 测量重装至首次中断的周期，再用中断计数、CVR 与 ICSR 还原连续时钟，检查 8 ms 忙等和相邻读数。CherryUSB 由真实 rmpp 固件覆盖。外设边界与低层测试见 [QEMU 模块](../../backend/qemu-mcu/MODULE.md)。
