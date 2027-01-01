# web/src/sim

TypeScript 无头仿真核心。逻辑使用右手 Z-up、SI 单位和 2027 官方实体 ID。[WebLocalSession](WebLocalSession.ts) 实现 `ISimulationSession`，对外提供纯数据 `RenderFrameState` 和 `WebMatchSnapshot`。

## 会话与帧顺序
- [session/](session/) 按职责保存状态。入口负责切场和换席，等待清单和场景后校验请求序号。复用场景时同步激活并发布新视角。
- `sessionFrameAssembler` 组装视图和比赛快照。`frame/combat.ts` 投影弹道目标和瞄准输入，`coreArm/` 提供逆运动学所需几何与碰撞间隙检测。
- `SessionRuntime` 管理动画调度和物理错误。生产模式下 WASM 加载失败必须显式上报，禁止静默切到运动学驱动。
- `SessionVehicles` 管理换包和场景复用。同型号仍校验清单、MJCF 和碰撞网格摘要，原席位换包保留裁判状态和位姿。
- `SessionRoster`、`FormationPlan` 和 `roomPresence` 维护阵型、席位、出生点及碰撞体。`SessionAuthority` 接收房主帧，保证复位序号单调。
- `stepFrame` 依次消费输入、驱动物理、推进裁判和道具、更新镜头及战斗，最后发布快照并通知订阅者。暂停期间保留相机操作。
- `SessionDrive` 选择直控或 MCU，单独采样远车。本机慢仅降低本车步速，裁判、远车、道具和弹道沿用世界时钟。
- `SessionMatch` 处理玩家与裁判指令、阶段切换和重生。`SessionProps` 回写道具控制结果，对动画面板通知限频。
- `SessionCombat` 协调自瞄和命中。`DirectTrigger` 以本车时间计算扳机和冷却，以世界时间等待机关飞行弹。`SessionProjectiles` 先推进已有弹，再发布本帧直控弹，远端发射不回传。
- [sessionFrameAssembler.ts](sessionFrameAssembler.ts) 组装帧、灯效和战斗目标。`matchProjection` 叠加观察席和房主数据，`SessionFrames` 分别缓存比赛与渲染快照，合并连续遥测和联机战斗更新。

## 相机、物理与规则
- `SessionView` 协调观察目标、菜单切镜和轮询输入。[CameraStateMachine](CameraStateMachine.ts) 切换 1–5 视角及菜单环绕。仅驾驶席 1、2 允许直控。
- [camera/](camera/) 中 `robotMounts` 解算挂点，`cameraPresets` 生成菜单和道具预设。`ThirdPersonCamera` 驾驶时随网格同步，观战时独立阻尼。
- `OverviewCamera` 分别保存转播距离和俯视高度，`FreeFlyCamera` 继承切换前位姿。`SpectatorCameraStateMachine` 处理附着、轮换和切场。
- `control/McuHilControlProvider.ts` 在物理投影前采样本机位姿，合并能量和自绘图元。过功率与发射逐包处理，事件与示波器保留 WS 时钟。
- [physics/](physics/MODULE.md) 由 `PhysicsBridge` 桥接 Worker 和 `MujocoDirectCore`。`LocalClockIsolator` 隔离时钟，`KinematicFallbackWorld` 提供无头测试环境。直控 Worker 仅在代理变化时刷新障碍。
- `ArenaBallisticsCollider` 和 `ArenaColliderXmlParser` 按 MuJoCo 几何与凸包半空间检查墙体。HIL 由 `PropColliderKinematics` 在首次射线查询前按编译关节链更新动态几何，切回直控从最后位姿继续并重新发布几何。
- [referee/](referee/MODULE.md) 的 `RefereeEngine2027`、`RuleSet2027` 和 `ChassisEnergy2027` 及子模块负责阶段、能量、伤害归因、复活、经验、经济、补给、区域和机关规则。
- [ArenaPropController.ts](ArenaPropController.ts) 与 [props/](props/MODULE.md) 驱动 7V7 基地、补给和飞镖闸门、能量机关、前哨站和科技核心。`coreIk.ts` 求解六自由度逆运动学及 OBB 净空。
- `combat/BallisticsEngine.ts` 与 `autoaim/WebSimpleAutoAim.ts` 共用 17/42 mm 弹道与 111×96 mm 切角检测面。`combat/armorMounts.json` 与 CAD 共用装甲中心和法线。
- `combat/ProjectileSweep.ts` 按扫掠范围筛选并缓存同时刻装甲变换，近场和最终验证保持 1 ms。自瞄锁定失效才扩大搜索，续解失败恢复完整搜索。
- `combat/ProjectileRenderList.ts` 仅限制本机落地弹显示，权威弹号、失效时刻及伤害独立维护。见[战斗验收](../../../scripts/combat/README.md)及 [MID-360 905 nm 反射率模型](sensors/MODULE.md)。
- `RobotManifestRegistry.ts` 读取内置 `robot.json`，与导入车共用车体校验。默认席位优先匹配 `roles` 中靠前的角色，同优先级按车型清单顺序选择。
- `RobotZipLoader.ts` 与 [robotZip/](robotZip/) 校验归档、车体挂点、运动关节和 MJCF。`robotGlb.ts` 校验内嵌 Meshopt 与骨骼。`types.ts`、`math3d.ts` 提供数据类型和空间运算。
- 车体保留发射轮半径与每转供弹数。可选的 `local/ecu.json` 由 `ecuManifest.ts` 校验板卡、固件和电机映射。带扩展的 ZIP 另行导出纯车体包，直控、渲染和远端位姿都只依赖车体。

## 边界与测试
- 依赖 `@/contracts`、`@/logging`、`@/store`、`mujoco-js` 和 `fflate`。核心不依赖 `render/`、Three.js、DOM 或 React 视图。
- 在 `web/` 运行 `pnpm exec vitest run --maxWorkers=2 src/sim/session src/sim/camera src/sim/__tests__/CameraAndAutoAim.test.ts`。完整仿真回归覆盖 `src/sim` 下各级 `__tests__/`。
- `robotZip/__tests__/DirectBody.test.ts` 在离线 MuJoCo WASM 中用新车型 ID 驾驶两款纯车体 ZIP，禁止加载本机扩展或回退到运动学模拟。
- `combat/ProjectileSweep` 按弹丸轨迹与装甲相对运动取接触法向速度及板面坐标，房主再以比赛代次、口径、碰撞部位与事件序号判重。见[正赛规则](../../../docs/specs/2027-RULES-AUDIT.md)。
