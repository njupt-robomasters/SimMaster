# QEMU 单片机后端

- `node scripts/build-qemu.mjs` 在本机按 RID 构建 QEMU 9.2.4。仅启用 `arm-softmmu`，并注册 `-M simmaster-stm32`。上游源码和构建目录仅在 `tools/cache/qemu/`，产物 `qemu(.exe)` 输出在 `build/<rid>/qemu/`。
- Apple Silicon 需 Node 22、命令行开发工具及 uv。Python、Meson、Ninja、GLib 和其他库全部在工作树内准备。Linux x64 使用原生 QEMU 工具链。Windows x64 使用系统 tar.exe 和 MSYS2 UCRT64，构建进程的 PATH 依次前置 ucrt64/bin、usr/bin。安装 GCC、Meson、Ninja、pkgconf、GLib 和静态库时一并安装 `mingw-w64-ucrt-x86_64-python-distlib`。
- QEMU 上游 configure 要求构建路径无空白或冒号（MSYS2 盘符除外）。Windows 还需当前构建用户可建立原生文件符号链接。脚本在下载前校验，保留系统权限与配置。
- 运行期每板一个本机进程。宿主通过 `SIMMASTER_BOARD` 指向由 `manifests/board-*.json` 与 `local/ecu.json` 合成的清单。只在初始化时装载开启的外设。所有端口绑定回环随机端口，板载存储目录与出厂 ELF 文件名只经 Wire v7 传输 UTF-8 字符串，安装路径及固件路径允许中文和空格。
- `machine.c` 装配 QEMU 原生 ARMv7M、FPU、NVIC、SysTick、MPU、内存、共享中断线与 MMIO。寄存器按外设及硬件修订组织，车型、机器人控制与物理逻辑保留在宿主。
- `wire.c` 使用 Wire v7。每个 1 ms 量子最多运行 `MIPS × 1000` 条指令。量子边界由运行状态阻止继续执行及虚拟时钟推进，调试停机仍由 QEMU 执行。常驻读监听在分段读取、写背压或 SWD 单步时暂时移交 socket，经 QEMU 的跨平台接口取消 Winsock 事件选择并恢复阻塞模式。
- `rr-loop.inc` 在单 vCPU、`-icount shift=3,sleep=off` 下用 QEMU 原生时钟推进 WFI，按原序运行虚拟定时器。单步、回放及连续未唤醒时交回主循环。只对空 AIO 虚拟定时器表略去时钟广播，首个新表头独立唤醒，主时钟和 I/O 仍走原路径。
- 宿主先向所有板写入一整包，再接收仲裁结果并推进 MuJoCo。虚拟 CAN 为 1 Mbit/s 经典 CAN，按帧格式与 DLC 算总线占用，不含数据相关位填充。只有显式协商 `can-sync` 时，状态包后附独立待仲裁帧包。双端在下一量子共同仲裁，接收帧不会再转发。
- 同总线排队先比较标准或扩展仲裁字段，时间相同且 ID 相同的同源分片必须保序。Wire 允许不同长度的相邻分片落在同一时刻，按 DLC 或数据重排会破坏字节流。跨进程相同 ID 的同时发送按双方队首确定次序，不模拟碰撞错误帧。
- `bxcan.c` 实现共享滤波器和可容纳 3 帧的 RX FIFO。`mcan.c` 通过单块 10 KiB 消息 RAM 提供双 FIFO、高优先级过滤、专用接收缓冲和 TX 事件队列。未分配 TX 事件槽时发送置 TEFL。线上负载符合 Wire v7 的经典 CAN 0–8 字节范围。
- `clock-read.inc` 按 TCG 翻译块元数据还原 DWT CYCCNT 与 SysTick 当前值的精确读取时刻。只复用同代宿主指令的块内位置，代码区刷新即失效。SysTick 用原有 ptimer 计数与回绕逻辑，ICSR 的 ISRPENDING 与 RETTOBASE 在 NVIC 状态重算或复位时失效。只有已检查权限且无副作用的对齐 32 位读可在块内取值，读清、FIFO 弹出、写、单步和 SWD 走常规 MMIO。
- `timer.c` 按需调度更新 IRQ，PWM 保留计数器及寄存器。只有非白名单 TIM 的高频更新中断封顶 2 kHz。DMA 与 BDMA 在 EN 上升沿绑定当前缓冲，串口在 UE、TE、DMAT 就绪后触发 DMA 发送，IDLE 按时钟、预分频、BRR、OVER8、字长和停止位确定，SPI 支持 BMI088 和完整 TX 缓冲回调。
- `storage.c` 按 ELF 物理地址载入 Flash，非代码扇区沿用 SMF1 格式。`octospi.c` 保存 W25Q64。首次修改时预约一次提交，同量子写入合并，空闲时没有写回定时事件。恢复出厂固件与清空板载存储相互独立。热烧录前后均在量子边界切换。
- `usb.c` 以位图跟踪待收发与中断端点。无连接且已完成描述符探测时只解析必要的 Wire 字段，连接后主机帧继续计数。
- `debug.c` 与 `fast-tcl.c` 对接 SWD（含只读 `opcode 14` 返回板卡调试元信息）、原生 GDB 及实时内存。正常运行时禁止挂指令钩子、关闭翻译块直链、按固件地址或车型专门优化。
- `SIMMASTER_QEMU_PROFILE=1` 开启按板诊断，每 1,000 步向 stderr 输出一行 JSON。时段为 [调用数, 累计纳秒]，`io.*` 为 [读, 写, IRQ 拉高]。poll 含等待和分发，exec 含 TCG 内 MMIO 及回退，idle 为 WFI 推进或等待，wake 为通知后到 vCPU 继续的间隔。各项墙钟有重叠，正式测速关闭此开关。
- `node --test scripts/__tests__/qemu*.test.mjs` 在有本机构建时通过真实 Wire 与 SWD 运行微型 ELF，验证同一时刻的仲裁和保序、跨毫秒时序、所有引出串口和 SPI、Flash、GPIO、DMA 和 NVIC 的中断行为，以及不同指令预算下的 DWT 回绕。再用 `scripts/verify-mcu-rtos.mjs`、`scripts/verify-mcu-timers.mjs` 验证系统与中断。
- 桌面打包完成后运行 `node scripts/package-qemu-source.mjs`。脚本校验桌面包内来源指纹，打出一份跨平台源码 ZIP，按指纹归档至 `qemu-sources` 并更新 SHA256SUMS，应用内不带构建脚本。
