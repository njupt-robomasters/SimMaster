# web/src/input

键鼠、手柄和移动触控共用输入适配器。每帧输出纯数据 `ExtendedDirectControlInput`，离散操作通过回调通知上层。

## 入口和分工
- `index.ts` 导出 `InputAdapter` 和原生输入模型。`InputTypes.ts` 声明设备事件、驾驶上下文与配置。
- `InputAdapter.ts` 管理视口连接、挂起、玩家权限、视角、热键分发、触控注入和 `poll()` 顺序。
- `KeyboardBindings.ts` 统一键位归一化、左右修饰键与玩家快捷键。`KeyboardSampler.ts` 跟踪按键顺序和 VT13 位图。
- `GamepadSampler.ts` 采样双摇杆和按键边沿。`RobotActionState.ts` 维护脚本导出的动态按键与触控动作，`RobotActionLatchState.ts` 管理能量机关长按。
- `TouchSampler.ts` 分离触控按住态与帧间短按，发布驾驶、视角及挂起权限。撤销时同时清触控位移，保留鼠标增量。
- `ControlFrameSampler.ts` 合并多设备采样，区分驾驶与相机控制，消费当帧位移和按键边沿。
- `PointerCaptureController.ts` 管理原生锁定、逻辑捕获、拖拽归属与两段式 Esc。`PointerDomEvents.ts` 负责浏览器订阅和原始鼠标请求回退。
- `PointerMouseButtons.ts` 同步完整按键掩码及首击抑制。`PointerMotion.ts` 过滤合并采样中的异常位移，累积像素、弧度、滚轮和俯视平移。
- `NativeInputModels.ts` 提供官方灵敏度曲线、驾驶捕获策略与鼠标边沿状态机。

## 不变量
- 机器人操作由能力清单驱动，禁止按车型 ID 分支。输入框聚焦和界面挂起时抑制驾驶热键。
- 驾驶视角的首次鼠标点击只申请捕获，浏览器须确认锁定。多键掩码先于零位移判断，失焦和撤销驾驶权限时清除按键。
- VT13 按物理键编码。F 键先上报位图再处理长按。相反方向以后按下且仍按住的键为准。
- `poll()` 先采键盘，再处理手柄回调，最后读取当前视角与触控状态。手柄回调可能切换视角或清空输入。

## 依赖和验证
- 生产代码只依赖 `@/contracts` 和浏览器 API，保持无头注入可测。会话与移动布局联测限定在 `__tests__/`。
- `InputEventOrder`、`InputAndTouch` 覆盖时序与多设备采样。`PointerLockFireGate`、`PointerInteractions` 覆盖锁定与拖拽。
- `SessionFiring` 联测会话开火门控，`ui/mobile/__tests__/` 验证统一触控布局与持久化。
- 能量机关按实际持键时长判定，键盘、手柄和触控松开或失焦时终止蓄时。补给、买活和复活共用裁判资格。
