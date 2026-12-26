# web/src/input

跨设备统一输入适配层，将键鼠、Gamepad 手柄与移动端触控归一化为纯数据 `ExtendedDirectControlInput` 及玩家操作回调。

## 关键入口文件
- `InputAdapter.ts`：`InputAdapter` 类，统一管理键盘热键（`NATIVE_KEY_BINDINGS`）、1–5 视角切换、俯视拖拽、移动端触控状态注入及聚合输出 `poll()`。
- `PointerCaptureController.ts`：Pointer Lock 申请/释放/回退（两段式 `Esc` 释放/开菜单）、鼠标按键与开火门控、DPI 与帧率补偿灵敏度及滚轮缩放处理。
- `NativeInputModels.ts`：官方鼠标灵敏度曲线 `OfficialMouseSensitivity`、视口指针捕获策略 `ViewportMouseCapturePolicy` 与按键消抖状态机 `ViewportPointerButtonState`。
- `GamepadSampler.ts` & `RobotActionLatchState.ts`：Gamepad 摇杆径向死区轮询、轮腿三档腿高/折叠锁存与能量机关长按进度（`RUNE_HOLD_DURATION_MS`）。
- `index.ts`：统一导出输入适配器与辅助函数（`isTouchEnvironment`、`isEditableElement`、`createIdleDirectControlInput`）。

## 契约与不变量
- 依据机器人数据驱动能力（`canJump` / `hasFold` / `hasLegs`）处理 `E`/`Q`/`Z`/`X`/`C`，严禁硬编码车型 ID。
- 输入框聚焦或界面挂起时自动抑制驾驶键位；支持纯编程注入（`injectKeyDown` / `injectMouseDelta` / `setTouchState`）以便无头测试。

## 依赖边界与测试
- **上游依赖**：仅依赖 `@/contracts`。
- **禁止依赖**：不依赖 `sim/`、`render/`、`net/` 或 React 组件。
- **测试**：`__tests__/InputAndTouch.test.ts`、`__tests__/PointerLockFireGate.test.ts`。
