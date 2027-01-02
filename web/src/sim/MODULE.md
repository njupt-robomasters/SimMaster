# web/src/sim

TypeScript 无头仿真核心。[WebLocalSession](WebLocalSession.ts) 实现 `ISimulationSession`，输出纯数据 `RenderFrameState` 与 `WebMatchSnapshot`。逻辑采用右手 Z-up、SI 单位与 2027 官方 ID（**迁移前现状**：当前资产与物理仍为中心原点且 `Red = +X`，直至 `#112` 全栈迁至红方左下角 `0..28 m`）。

## 会话与帧顺序
- [session/](session/)：`SessionRuntime`（循环与故障上报，生产禁静默回退运动学）、`SessionVehicles`（换包与校验）、`SessionRoster`/`FormationPlan`/`roomPresence`（阵型与席位）、`SessionAuthority`（房主帧单调校验）、`SessionDrive`（直控/MCU 与远车采样，本机慢仅降本车）、`SessionMatch`、`SessionProps`、`SessionCombat`、`SessionProjectiles`、`SessionFrames`。
- [sessionFrameAssembler.ts](sessionFrameAssembler.ts)、`frame/combat.ts`、`coreArm/`：组装视口/比赛快照、弹道瞄准目标与科技核心机械臂净空。
- `stepFrame` 依次消费输入 → 物理 → 裁判/道具 → 镜头/战斗 → 发布快照；暂停期保留相机操作。

## 相机、物理、裁判与车型包
- `SessionView`、[CameraStateMachine](CameraStateMachine.ts) 与 [camera/](camera/)：1–5 视角、菜单环绕、观战附着与挂点解算（仅驾驶席 1/2 允许直控）。
- `control/McuHilControlProvider.ts`：采样本机 HIL 位姿、能量与 `0x0301` 自绘；过功率与发射逐包处理。
- [physics/](physics/MODULE.md)：`PhysicsBridge` 桥接 Worker `mujoco-js`、`LocalClockIsolator` 与 `KinematicFallbackWorld`（仅无头测试）；`ArenaBallisticsCollider` 与 `PropColliderKinematics` 负责墙体/动态道具射线求交。
- [referee/](referee/MODULE.md)：`RefereeEngine2027`、`RuleSet2027`、`ChassisEnergy2027` 实现 2027 赛制规则、4 位逐字段单车覆写与 `65535 W` 真实上限封顶（非无限、不免超功率断电）。
- [ArenaPropController.ts](ArenaPropController.ts) 与 [props/](props/MODULE.md)：驱动 7V7 五大场地道具与 `coreIk.ts` 六自由度逆解。
- `combat/` 与 `autoaim/`：`BallisticsEngine`、`ProjectileSweep`、`WebSimpleAutoAim` 共用 1 ms 阻尼弹道、`111×96 mm` 切角装甲面与 `armorMounts.json`；未并入主链的 905 nm 反射率原型已迁出至 `experiments/calibration/mid360-905nm/`。
- `RobotManifestRegistry.ts`、`RobotZipLoader.ts` 与 [robotZip/](robotZip/)：按车体清单校验归档、挂点、关节与 MJCF（流式解压强制 25 MiB/128 MiB 熔断）；可选 `local/ecu.json` 与 `local/controller.js` 严格隔离，纯车体可独立工作。

## 边界与测试
- **依赖**：`@/contracts`、`@/logging`、`@/store`、`mujoco-js`、`fflate`。不依赖 `render/`、Three.js、DOM 或 React。
- **测试**：`pnpm --filter @simmaster/web test` 覆盖 `src/sim/**/__tests__/`（含 `DirectBody` 离线 WASM 纯车体校验与 `2027-RULES-AUDIT` 规则对拍）。详见 [2027 正赛核查](../../../docs/specs/2027-RULES-AUDIT.md)。
