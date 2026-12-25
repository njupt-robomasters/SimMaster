# web/src/sim

纯 TypeScript 无头仿真核心，涵盖浏览器端 MuJoCo WASM 物理、2027 官方裁判引擎、弹道命中、网页简化自瞄、视角状态机与自定义战车 `.zip` 校验。

## 关键入口文件
- `WebLocalSession.ts`：实现 `ISimulationSession`，协调物理步进、2027 裁判规则、弹道、自瞄与相机生成纯数据 `RenderFrameState` 和 `MatchSnapshot`。
- `physics/`：`PhysicsBridge.ts`（主线程桥接与错误上报）、`mujoco.worker.ts` & `MujocoDirectCore.ts`（Web Worker `mujoco-js` 步进）、`LocalClockIsolator.ts`（慢机仅降速本车隔离器）、`KinematicFallbackWorld.ts`（无头单测运动学环境）。
- `referee/`：`RefereeEngine2027.ts`、`RuleSet2027.ts`、`ChassisEnergy2027.ts` 与子模块 `referee{ZonesAndRfid,PowerRune,Snapshots,InternalTypes}.ts`（7V7/3V3/1V1/平地完整 2027 赛规、功率缓冲、热控、RFID、能量机关、增益、判罚与结算）。
- `combat/BallisticsEngine.ts` & `autoaim/WebSimpleAutoAim.ts`：17mm/42mm 弹道物理、装甲板命中判定与网页简化自瞄预测。
- `RobotManifestRegistry.ts` / `RobotZipLoader.ts` / `CameraStateMachine.ts` / `math3d.ts` / `types.ts`：战车清单注册、`.zip` 战车包全套 Schema/MJCF/GLB 校验、1–5 视角与主菜单环绕相机状态机。

## 契约与不变量
- 逻辑真源严格为右手 Z-up、SI 国际单位与 2027 官方实体 ID；默认生产模式下物理 WASM 加载失败显式报错，绝不静默降级假运动学。

## 依赖边界与测试
- **上游依赖**：`@/contracts`、`@/logging`、`@/store`、`mujoco-js`、`fflate`。
- **禁止依赖**：不依赖 `render/`（Three.js）或任何 DOM / React 视图。
- **测试**：`__tests__/{BallisticsAndClock,CameraAndAutoAim,PhysicsBridgeFailure,RefereeEngine2027,RobotZipLoader}.test.ts` 与 `physics/__tests__/`。
