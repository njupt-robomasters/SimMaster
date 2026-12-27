# QEMU 单片机后端

- `node scripts/build-qemu.mjs` 在本机按 RID 构建 QEMU 9.2.4。仅启用 `arm-softmmu`，并注册 `-M simmaster-stm32`。上游源码和构建目录仅在 `tools/cache/qemu/`，产物在 `build/qemu/<rid>/`。
- Apple Silicon 需 Node 22、命令行开发工具及 uv。Python、Meson、Ninja、GLib 和其他库全部在工作树内准备。Linux x64 使用原生 QEMU 工具链，Windows x64 使用 MSYS2 UCRT64 的 shell、Python、Meson、Ninja、GLib 和静态库。
- 运行期每板一个本机进程。宿主通过 `SIMMASTER_BOARD` 指向由 `*.board.json` 与 `ecu.json` 合成的清单。只在初始化时装载开启的外设。所有端口绑定回环随机端口，私有存储由宿主指定。
- `machine.c` 装配 QEMU 原生 ARMv7M、FPU、NVIC、SysTick、MPU、内存、共享中断线与 MMIO。寄存器按外设及硬件修订组织，车型、机器人控制与物理逻辑保留在宿主。
- `wire.c` 使用 Wire v7。每个 1 ms 量子最多运行 `MIPS × 1000` 条指令，`-icount shift=3,sleep=off` 允许 WFI 跳至下个中断或量子边界。等待宿主期间停止虚拟时钟。调试暂停与时间围栏分开处理。
- 宿主先向所有板写入一整包，再接收仲裁结果并推进 MuJoCo。虚拟 CAN 为 1 Mbit/s 经典 CAN，按帧格式与 DLC 算总线占用，不含数据相关位填充。只有显式协商 `can-sync` 时，状态包后附独立待仲裁帧包。双端在下一量子共同仲裁，接收帧不会再转发。
- `dwt.c` 在 TRCENA、CYCCNTENA 有效时按核频换算虚拟周期。仅 CYCCNT 的无副作用对齐 32 位读可通过 `clock-read.inc` 使用 QEMU 的翻译块元数据还原精确读取时刻，保留 TCG 直链。调试、写操作和其他地址走常规 MMIO。
- `timer.c` 按需调度更新 IRQ，PWM 保留计数器及寄存器。只有非白名单 TIM 的高频更新中断封顶 2 kHz。DMA 与 BDMA 在 EN 上升沿绑定当前缓冲，串口支持 IDLE，SPI 支持 BMI088 和完整 TX 缓冲回调。
- `storage.c` 按 ELF 物理地址载入 Flash，非代码扇区沿用 SMF1 格式。`octospi.c` 保存 W25Q64。恢复出厂固件与清空板载存储相互独立。热烧录前后均在量子边界切换。
- `debug.c` 与 `fast-tcl.c` 对接 SWD、原生 GDB 及实时内存。正常运行时禁止挂指令钩子、关闭翻译块直链、按固件地址或车型专门优化。
- `node --test scripts/__tests__/qemu*.test.mjs` 在有本机构建时通过真实 Wire 与 SWD 运行微型 ELF。再用 `scripts/verify-mcu-rtos.mjs`、`scripts/verify-mcu-timers.mjs` 验证系统与中断。
- 桌面打包完成后运行 `node scripts/package-qemu-source.mjs`。脚本校验桌面包内来源指纹，单独打出同版本源码 ZIP 并更新 SHA256SUMS，应用内不带构建脚本。
