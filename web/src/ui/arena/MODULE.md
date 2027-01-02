# web/src/ui/arena

赛场顶栏胶囊、房间管理、画质/光追选择、战车操控、P 键官方面板与算法外设交互子域。

## 关键入口
- `GlobalTopChromeView.tsx`：右上角画质/音频/帮助胶囊与快捷浮层宿主；`ViewportSurfaces.ts` 管理切图前后台画布与上一帧冻结图；`RenderProgressOverlay.tsx` 与 `RayTracingStartupOverlay.tsx` 负责非阻塞进度与光追启动提示。
- `HudRoomPanel.tsx` 与 `room/`：左上角房间面板、房名与密码、房主/代理/管理员徽章、成员路径/RTT/UID 悬停复制、唯一「辅助信息增强」公平性规则及 7V7/3V3/1V1 出生排布。
- `PlayerSettingsPanelView.tsx` 与 `playerSettings/`：1:1 对齐官方的 `P` 键四栏登录与设置面板及底部图传状态栏（术语统一「自定义客户端」）。
- `QuickGraphicsPopover.tsx`、`GraphicsGpuControls.tsx` 与 `quickGraphics/`：后端热切（WebGPU / WebGL2 / 光追渲染器）、选卡、帧率上限与直播/图传/海康成像预设。
- `QuickSimPopover.tsx`、`McuBoardCard.tsx`、`McuRuntimeBadge.tsx` 与 `quickSim/`：车型切换、游戏直控参数与动态改键、单片机 HIL 板卡与 ELF 刷写（纯车体自动隐藏 MCU 入口）。
- `AlgorithmPeripheralsSection.tsx` 与 `peripherals/`：USB 串口、海康/UVC 相机与 MID-360 雷达配置卡片与挂载进度。
- `HudConsole.tsx` 与 `console/`：裁判操作栅格与 7V7 场地道具调试台（非 7V7 自动隐藏）；`HandheldDrawers.tsx` 与 `theme/` 服务移动端抽屉及统一控件样式。

## 契约与不变量
- 仿真后端、SWD、光追与外设入口全部由 `EngineCapabilities` 驱动，禁止按平台硬编码；`McuBoardCard` 不直接访问本地进程。
- 点击外部或视口捕鼠自动关闭房间/画质/操控浮层，但绝不关闭 `P`/`O`/`H` 官方面板；聚焦输入框时屏蔽赛场快捷键。
- 遥测变色仅限画质 FPS 与单片机倍率，GPU/负载/CPU 读数统一青蓝 `#7CE6FC`；全端文案走 `zh-CN`/`en-US` 词典。

## 依赖与测试
- **上游**：`@/contracts`、`@/store`、`@/i18n`、`@/app`（命令钩子）、`@/ui/common`。
- **测试**：`__tests__/`、`room/__tests__/`、`quickSim/__tests__/`、`peripherals/__tests__/`、`console/__tests__/`。
