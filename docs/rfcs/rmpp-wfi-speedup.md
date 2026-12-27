# 未来优化备忘：`rmpp` 固件引入 `__WFI()` 休眠提速方案

> **状态**：暂存方案（尚未分配，待后续有空立项实施）  
> **适用对象**：`E:\rm\code\potential\rmpp`（C 板 STM32F407 / 达妙 MC02 STM32H7）与 SimMaster Renode HIL 仿真

---

## 1. 为什么要做这项改动

在当前裸机主循环中，控制算法算完本拍（1 ms）任务后，CPU 一直在空转死等：

```cpp
if (app_timer.elapsed() < 0.001f)
    continue;
```

- **真板视角**：MCU 一直满载空转（仅略增功耗，无功能问题）。
- **Renode 仿真视角**：`app_timer.elapsed()` 每次调用都要执行 `CPSID I / CPSIE I`（打断 JIT 块链）并跨 C ↔ C# 边界读取 `DWT->CYCCNT` 外设模型。实测 `50 MIPS` 下上板 **31%**、下板 **61%** 都在空转；若把虚拟芯片拉回接近真板的 `168 MIPS`，下板空转高达 **93%**，把大量宿主算力浪费在无意义轮询上。
- **引入 `__WFI()` 后**：算完本拍控制即进入 Normal Sleep 休眠，Renode 会直接跳过整个空转期的虚拟时间，不仅有望突破 `1.0×` 实时，还能在不掉速的前提下将 `cpuMips` 提高到更接近真板的水平。

---

## 2. 实施前必须避开的两个陷阱

### 陷阱 1（真板致命坑）：`DWT->CYCCNT` 在真板 `__WFI()` 期间会停走

- 当前 `boards/c_board/bsp/timer.cpp` 与 `boards/mc02/bsp/timer.cpp` 全工程所有 `Timer`（含 PID、IMU 姿态解算、超时检测、`Monitor`）都以 `DWT->CYCCNT` 作为时基。
- 真 STM32F407 / H7 执行 `__WFI()` 进入 Sleep 模式后，CPU 核心时钟被门控，**独立上电（拔掉调试器）时 `DWT->CYCCNT` 会停止计数**。
- 危险之处在于：**插着 ST-Link / DAPLink 调试时调试时钟可能强行保活，桌面测试看似正常，一拔线装车即翻车**（所有 `Timer::restart()` 算出的 `dt` 缺失睡眠时间，PID/IMU 积分严重失真，`Monitor` 误报近 100% 占用）。
- **结论**：若要在真车固件里启用 `__WFI()`，**必须同步把 `Timer` 时基从 `DWT->CYCCNT` 迁移到 Sleep 期间不停走的硬件定时器**。

### 陷阱 2（周期抖动坑）：不能把未对齐的 `app_timer` 直接套 `__WFI()`

- 若 `app_timer` 起点未对齐 1 ms `SysTick` 边沿，写成 `while (app_timer.elapsed() < 0.001f) __WFI();` 会出现：SysTick 唤醒时 `elapsed()` 恰好 `0.92 ms`，程序再次 `__WFI()` 睡到下一拍 SysTick，单拍周期抖动到 `1.92 ms`（掉成 500 Hz）。
- **结论**：主循环 1 kHz 节拍必须直接对齐到 `SysTick`（`HAL_GetTick()`）。

---

## 3. 两条可选实施方案

### 路线 A（正式推荐）：真板与仿真继续共用同一份 ELF

#### 步骤 1：主循环改为 `SysTick` 节拍 + `__WFI()`

修改 `app/leg/leg_up/app.cpp` 与 `app/leg/leg_down/app.cpp` 的 `app_main()`（其余 1 kHz app 同理）：

```cpp
extern "C" void app_main() {
    setup();
    uint32_t last_tick = HAL_GetTick();
    while (true) {
        // 对齐 1 kHz SysTick；中途被 CAN/UART/DMA 中断唤醒后会继续休眠本拍剩余时间
        while (HAL_GetTick() == last_tick)
            __WFI();
        last_tick = HAL_GetTick();

        static Monitor app_monitor;
        app_monitor.begin();
        loop();
        app_monitor.end();
    }
}
```

- **外设不受影响**：Normal Sleep（`SCB->SCR.SLEEPDEEP = 0`，默认）只暂停 CPU 核心，CAN1/2、SPI1、USART1/3/6、DMA1/2、TIM4/5/10 PWM、USB OTG 全部继续全速工作。
- **超时不堆积**：若某拍 `loop()` 超过 1 ms，下一轮 `HAL_GetTick() != last_tick` 会直接进入下拍，不会突发补帧。
- **可选的理论零竞态写法**：在读取 `HAL_GetTick()` 与 `__WFI()` 之间存在极短（纳秒级）竞态窗口；如需彻底消除，可写为：
  ```cpp
  __disable_irq();
  while (HAL_GetTick() == last_tick) {
      __WFI();        // Cortex-M 硬件保证 PRIMASK=1 时挂起中断仍可唤醒 WFI
      __enable_irq(); // 立刻响应唤醒中断（SysTick / CAN / UART）
      __ISB();
      __disable_irq();
  }
  __enable_irq();
  ```
  > 注意：采用此写法前，需在 **Renode 中实测确认 `PRIMASK=1` 下 `WFI` 能正常被 SysTick 唤醒**。

#### 步骤 2：`Timer` 时基从 `DWT->CYCCNT` 迁移至 32 位通用定时器

- **C 板（STM32F407）**：目前 CubeMX 只用了 `TIM4`（蜂鸣器）、`TIM5`（RGB LED）、`TIM10`（IMU 加热），**32 位定时器 `TIM2` 完全空闲**。
- **配置建议**：
  - 将 `TIM2`（APB1 84 MHz）分频为 **1 MHz（PSC = 83，ARR = 0xFFFFFFFF）**，1 tick = 1 µs，32 位约 71.5 分钟溢出一次。
  - 在 `HAL_IncTick()` 里按现行模式把 `TIM2->CNT` 增量累加到 64 位 `microseconds`（或采用无锁读取/seqlock，同时去掉多余 `IrqLock`）。
  - MC02（STM32H7）同样选用板卡空闲的 32 位通用定时器（`TIM2` 或 `TIM5`）配成 1 MHz。
- **调试不断连**：在 `bsp_init()` 中增加 `HAL_DBGMCU_EnableDBGSleepMode()`，避免真板接入 ST-Link / DAPLink / EmberProbe 采样波形时因 CPU 休眠导致 SWD 访问超时。
- **Renode 侧核对**：确认板卡 `.repl` 中 `timer2` 的时钟频率与 32 位计数行为和真板一致。

---

### 路线 B（零真板风险过渡）：仅仿真构建开启 `__WFI()`

如果暂不想改动真车底层 `Timer` 时基，可在 `rmpp` 的 CMake 中增加一个可选编译开关（如 `-DSIM_WFI=1`）：

- **真车默认编译**：完全保持现状一字不变。
- **仿真专用编译**：仅在 `app_main()` 启用步骤 1 的 `while (HAL_GetTick() == last_tick) __WFI();`。
- **可行性**：SimMaster 的 Renode DWT 插件按虚拟时间推进、休眠期间不停走，因此不改 `Timer` 也能立刻在仿真中验证并享受 `__WFI()` 提速效果。

---

## 4. 验收检查清单

- **真板独立上电验收（路线 A 必做，务必拔掉调试器！）**
  - CAN 抓包确认上板 `0x002` 稳定 500 Hz、下板 `0x003` 稳定 250 Hz。
  - `Monitor` 的 `freq_lpf ≈ 1000 Hz`，`cpu_lpf` 与改前一致（不能变成接近 `1.0`）。
  - 手持静态与晃动测试 IMU 姿态解算无漂移、PID 响应正常。
  - 插上调试器用 EmberProbe 连续采样波形 60 秒不断连。
- **Renode 仿真验收（路线 A / B 均适用）**
  - 跑通 `verify_m1.py`、`verify_m2.py --replay`、`verify_m3.py --jump` 与 `verify_telemetry.py`。
  - 确认 8 路 CAN FIFO `FOVR = 0`、`app_monitor.freq_lpf ≈ 1000 Hz`、`cpu_lpf` 合理无 `NaN`。
  - 记录相同 `cpuMips` 与更高 `cpuMips`（如 `100` / `168`）下的 RTF 前后对比。
