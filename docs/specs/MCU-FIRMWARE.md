# MCU 实测固件与复现

## 来源与构建

车体目录下的 `local/ecu.json` 通过 `boards[].firmwarePath` 选择 `local/firmware/<文件名>.elf`。该路径相对于车体根目录。构建工具在输出目录中继续按 `<profileId>/<文件名>.elf` 存放镜像，打包时只按已登记的本机扩展选择文件。车体不依赖固件。

实测基线为 [rmpp fd0314d](https://github.com/njupt-robomasters/rmpp/tree/fd0314d14509086b780d5dd86db61353366b5585)。[场景表](../../scripts/fixtures/mcu-scenarios.json) 选择目标和视觉串口。输出文件名与端点取自各车 `local/ecu.json`。

| 目标 | rmpp 应用 | MCU | 输出 |
|---|---|---|---|
| 轮腿上板 | `leg/leg_up` | STM32F407 | `wheel_leg/gimbal.elf` |
| 轮腿下板 | `leg/leg_down` | STM32F407 | `wheel_leg/chassis.elf` |
| 过洞哨兵 | `jelly_sentry` | STM32H723 | `tunnel_sentry/main.elf` |

开发机使用 Node.js 22+、Git、Arm GNU Toolchain 14.3.Rel1（GCC 14.3.1）、CMake 3.31.10、Ninja 1.13.2。构建脚本优先搜索 `tools/arm-none-eabi/<平台>/bin`、`tools/rmpp-tools/<平台>/cmake/data/bin`、`tools/rmpp-tools/<平台>/bin`，再搜索 PATH。可在独立目录复现基线。

```sh
git clone https://github.com/njupt-robomasters/rmpp ../rmpp-baseline
git -C ../rmpp-baseline switch --detach fd0314d14509086b780d5dd86db61353366b5585
node scripts/build-rmpp.mjs --source ../rmpp-baseline --protocol original --clean
node scripts/build-rmpp.mjs --source ../rmpp-baseline --protocol 2027 --clean
```

已有干净的 `../rmpp` 时可省略克隆、切换与 `--source`。可用 `--profile wheel_leg --board gimbal` 仅编译一块板，用 `--jobs 4` 控制并行度。CMake 以 Ninja 生成器、`-DCMAKE_BUILD_TYPE=Release` 和对应的 `-DRMPP_APP` 编译。原版直接读取检出目录。2027 版本只读取该目录的 HEAD，在 `build/rmpp-2027/<platform>/src` 重建快照。两者都将对象、构建日志和 ELF 写在工作树的 `build/` 下。

## 2027 协议差异

[构建脚本](../../scripts/build-rmpp.mjs) 仅在快照中修改三处。调度、控制参数、发弹条件、UI 逻辑与 USB 协议栈保留上游实现。

1. 用上游的 `lib/referee/packet2027.hpp` 完整替换 `lib/referee/packet.hpp`。
2. `app/leg/leg_up/referee.cpp:75` 按字段名读取 `hurt_data.armor_id` 与 `hurt_data.HP_deduction_reason`。新版结构体增加了成员，原来的二元结构化绑定无法编译。
3. `app/jelly_sentry/referee.cpp:51` 同样改用字段名。

两套固件分别在 `build/rmpp/<platform>` 和 `build/rmpp-2027/<platform>` 下生成 `firmware-build.json`，记录工具版本、提交 ID、快照内修改前后的文件散列、ELF 和物理映像 SHA-256。指定单车或板卡时报告文件名追加对应后缀。桌面打包传入 `--firmware-dir build/rmpp-2027/<platform> --extra-firmware-dir build/rmpp/<platform>`，工厂固件随车存放在 `web/assets/robots/<车型>/local/firmware`，原版保存在 `firmware/original/<车型>`。

## SHA-256

以下完整 ELF 在 macos-arm64 的同一工作树执行两次干净构建，结果一致。调试信息包含编译路径，换目录或宿主后需优先比较物理映像。物理映像由 `arm-none-eabi-objcopy -O binary input.elf image.bin` 导出。

| 协议 | ELF | 完整 ELF SHA-256 | 物理映像 SHA-256 |
|---|---|---|---|
| 原版 | gimbal | `a95406dc3ef7cb455990309b5b04341e725e2f7899d1c74b43de714508e7ec9b` | `44cdc793716e974009106d3f8b78d222f588caa9e2e6ffe35ab712cf706f705a` |
| 原版 | chassis | `645a62db233d156ff2c9082466fa00894dacb0f5ec084b2ccb40f74676324938` | `2b10f1ee276a16e5c22f59160c4528cd263582be5651b4c6ceeaef8abd86d26d` |
| 原版 | main | `98f5d4258560594baea6ea27feba42f2c60d90777bc362246cc67666f9297b22` | `f6b02215ed24be2ee830c0874b98279b217ddc7d367a484ce050c49f9b156c9d` |
| 2027 | gimbal | `028240ad60f9f6af8ed1178889d2053ba9953bc24a079edd0d0b48fd5f67eedb` | `9fc779fff94670a800cd6472025f8327d7f5ba3050b7ac89dfcacd909c8d588b` |
| 2027 | chassis | `56b071222f176b8c31f1483634fbccacc1666f3ba46c5e9513c0196ea9ae87c7` | `0debf34e211966366877d78597af566e9cf0cdd2a038b2fccc229a9a5a4601f6` |
| 2027 | main | `337326a45b03abfffa0801cb0864b1f1fd54d9e83cc79294ebac8837c4cab505` | `286a8f350bc6845136a0aaf72cb5b80490ed73302648632c2a3c01a4463ed67a` |

[打包脚本](../../scripts/desktop-firmware.mjs) 对 2027 工厂副本执行 `arm-none-eabi-strip --strip-debug`，保留函数符号。对相同物理地址的多个 NOLOAD 段，GNU strip 可能扩展 `p_memsz`，脚本恢复原始零填充范围并验证入口地址、每个 PT_LOAD 的位置、尺寸、标志、对齐及内容。三份副本的物理映像散列均与上表一致。源码级调试应向 GDB 加载同版本完整 ELF。

| 工厂固件 | 字节 | 打包副本 SHA-256 |
|---|---:|---|
| gimbal.elf | 164464 | `2d3bbad574a5c4b9df52816008573b55f42400b6ff6892bfe3a5916f73e96ebc` |
| chassis.elf | 142476 | `048cda60d0c80114389f664595f8f0a6833a1f250a29b8099a38e985bc76a663` |
| main.elf | 228388 | `8cf11fcc01d5ce29364a03af4b95b798d29db9e5a2c11e11182d1e030caf444f` |

## 识别闭环差异

- **裁判身份与图形**。原版 `lib/referee/referee.hpp:78` 严格检查载荷长度。其 `RobotStatus` 长 13 字节，[模拟裁判下行](../../backend/engine/mcu/downlink.cpp) 的 2027 命令 `0x0201` 长 17 字节，增加单精度 `exit_speed_limit`。原版因此无法从该帧取得本机 ID。`lib/referee/referee_sender.cpp:152–165` 要求先取得 ID，且仅编号 1、3–6 有本机选手端图形。编号 7 的哨兵不应以图形数量验收。
- **轮腿 UI 频率**。`lib/referee/referee_sender.hpp:13` 限制交互起发间隔为 50 ms。上板 `app/leg/leg_up/app.cpp:19–26` 用至多 400 Hz 的 CAN 时隙分片，下板经 `lib/referee/referee_relay.cpp` 转发到 UART。[裁判接收端](../../backend/engine/mcu/referee.cpp) 按合法图形帧的末字节间隔执行 30 Hz 门限，接受 33 ms 周期。一次 QEMU 跟踪中，120 与 60 字节两帧分别于 331.946 和 363.624 ms 到达，间隔 31.678 ms，第二帧被限频。核查同类差异应同时记录分片、帧尾与拒收计数。
- **哨兵发弹**。`app/jelly_sentry/app.hpp:44` 对比赛中的红 7、蓝 107 启用自主逻辑。`sentry.cpp:101–120` 要求展开、未返航且视觉许可。单独的 VT13 触发无法验证连续发弹。[测试输入](../../scripts/bench-mcu.mjs) 按 `lib/minipc/vision.hpp:25–35` 封装 17 字节帧，前缀 `A1 01 01`，小端 float32 的 yaw、pitch、距离为 −20°、0°、3 m，末尾为前 15 字节的 CRC16/MODBUS 小端值。两车都在 7400 至 9180 ms 每 20 ms 向声明的视觉 CDC 发送一帧，共 90 帧。
- **姿态与俯仰**。上游 `app/jelly_sentry/gimbal.hpp:51–96` 的折叠关节、俯仰轴展开与折叠状态的 PID 均待整定，第 145 行补偿也为零。应分开观察 yaw 响应、pitch 实测角和运动限制。电机在线或有发弹记录无法证明俯仰闭环已经整定。

## 供弹计数与控制观察

[供弹器](../../backend/engine/mcu/drive.cpp) 从两侧摩擦轮就绪时的分度起算，记录拨盘带符号的净转角。每正向越过一个新齿位扣一发。反转再回到已空的齿位时保持计数。断电且不允许滑行、摩擦轮转速不足时清除余量。

MC02 的 [HSE 晶振](../../backend/engine/manifests/board-stm32h723.json) 为 24 MHz，固件在 `boards/mc02/Core/Src/main.c:164–192` 选择 HSE ÷ 3 × 65 ÷ 1，内核为 520 MHz。HAL 以 519999 作为 SysTick 重装值。每个 HAL 毫秒应对应约 520,000 个周期。用 `verify-mcu-debug.mjs` 对照 DWT 与 HAL 毫秒计数。

## USB 兼容性复验

三份 rmpp 固件均链接上游自带的 CherryUSB 设备栈。运行 `node scripts/bench-mcu.mjs --firmware-dir build/rmpp-2027/<platform>` 可复验真实串口流量和发弹。独立的 STM32Cube 回归使用相同板卡工程内的 CubeMX 启动文件、USB 初始化、HAL PCD 与 DWC2 驱动。

```sh
node scripts/verify-mcu-usb.mjs --source ../rmpp-baseline
node scripts/verify-mcu-usb.mjs --source ../rmpp-baseline --package latest
```

首条命令使用已构建的开发运行时，第二条使用最新解包桌面运行时。默认从 `../rmpp` 读取 HAL。脚本将 ST 官方 [USB Device v2.11.7](https://github.com/STMicroelectronics/stm32-mw-usb-device/tree/v2.11.7) 源码归档缓存到 `tools/cache/usb-cdc`，校验 SHA-256 `eacfb4433c79f403b2b01aec19033a3956a009fbdfd51caaa177862ae8243515`，使用 CDC 类和 CompositeBuilder 编译[回环固件](../../scripts/fixtures/mcu/usb/echo.c)。

[验收脚本](../../scripts/verify-mcu-usb.mjs) 通过临时用户槽装入回环固件，经 USB/IP 读取设备描述符，在 F407 的 CDC1 与 H723 的 CDC1、CDC2 上验证二进制数据逐字节往返。
