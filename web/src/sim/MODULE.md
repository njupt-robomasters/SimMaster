# web/src/sim

纯 TypeScript 无头仿真核心，涵盖浏览器端 MuJoCo WASM 物理、2027 官方裁判引擎、弹道命中、网页简化自瞄、视角状态机与自定义战车 `.zip` 校验。

## 关键入口文件
- `control/McuHilControlProvider.ts` 在物理投影前采样本机位姿，事件与示波器保留 WS 时钟。驾驶 TPV 与网格同位移，观战保留独立阻尼。直控 Worker 仅在代理变化时刷新障碍。
- `WebLocalSession.ts`：实现 `ISimulationSession`，协调物理步进、2027 裁判规则、弹道、自瞄、场地道具与相机生成纯数据 `RenderFrameState` 和 `MatchSnapshot`。
- `ArenaPropController.ts` & `coreIk.ts`：RMUC 2027 7V7 五大交互场地道具驱动（基地、补给/飞镖闸门、能量机关、前哨站与 6-DOF IK + OBB 净空科技核心）。
- `sessionFrameAssembler.ts`：纯函数帧装配模块，组装 `RenderFrameState`、机器人灯效状态及建筑/能量机关战斗目标。
- `physics/`：`physics/PhysicsBridge.ts`（主线程桥接与错误上报）、`physics/mujoco.worker.ts` & `physics/MujocoDirectCore.ts`（Web Worker `mujoco-js` 步进）、`physics/ArenaBallisticsCollider.ts` & `physics/ArenaColliderXmlParser.ts`（基于 MuJoCo 几何/凸包半空间的弹道墙体碰撞）、`physics/LocalClockIsolator.ts`（慢机仅降速本车隔离器）、`physics/KinematicFallbackWorld.ts`（无头单测运动学环境）。
- `referee/`：`referee/RefereeEngine2027.ts`、`referee/RuleSet2027.ts`、`referee/ChassisEnergy2027.ts`、`referee/refereeCombatAndEconomy.ts`（伤害归因、击杀/复活、经验升级、金币经济与补给）及子模块 `referee/referee{Commands,InternalTypes,Lifecycle,PowerRune,Snapshots,StateFactory,TerritoriesAndFortress,TimersAndHeat,ZonesAndRfid}.ts`。
- `combat/BallisticsEngine.ts` & `autoaim/WebSimpleAutoAim.ts`：17mm/42mm 弹道物理、按 111×96 mm 切角检测面判定命中与自瞄。`combat/armorMounts.json` 与 CAD 共用 7V7 装甲中心和法线；[`sensors/`](sensors/MODULE.md)：MID-360 905 nm 光学反射率模型。
- `RobotManifestRegistry.ts` / `RobotZipLoader.ts` / `CameraStateMachine.ts` / `math3d.ts` / `types.ts`：战车清单注册、`.zip` 战车包 Schema/MJCF 校验及 `robotGlb.ts` 内嵌 Meshopt 与骨骼检查、1–5 视角与主菜单环绕相机状态机。

## 契约与不变量
- `combat/ProjectileSweep.ts` 每帧按扫掠范围筛选，缓存同一时刻的装甲变换。近场判定和最终开火验证均保持 1 ms。自瞄只在当前锁定失效时扩大搜索，续解失败恢复完整搜索。
- `combat/ProjectileRenderList.ts` 仅限制落地弹的本机显示数量。权威弹号、失效时刻和伤害独立维护。[基线与验收](../../../scripts/combat/README.md)
- HIL 接管后，`physics/PropColliderKinematics.ts` 依据 MuJoCo 编译后的关节链，在首次碰撞射线查询前更新动态几何。切回直接操控时，Worker 从最后的本车位姿继续，重新发布几何。
- 同型号换包按清单、MJCF 和碰撞网格摘要判断物理场景复用。重新占用原席位保留裁判与位姿。
- `control/McuHilControlProvider.ts` 合并底盘能量与自绘图元。连续遥测按需投影到快照，过功率、发射等离散事件逐包处理。
- 逻辑真源严格为右手 Z-up、SI 国际单位与 2027 官方实体 ID；默认生产模式下物理 WASM 加载失败显式报错，绝不静默降级假运动学。

## 依赖边界与测试
- **上游依赖**：`@/contracts`、`@/logging`、`@/store`、`mujoco-js`、`fflate`。
- **禁止依赖**：不依赖 `render/`（Three.js）或任何 DOM / React 视图。
- **测试**：`__tests__/`、`physics/__tests__/` 与 `sensors/__tests__/`（`pnpm --filter @simmaster/web test`）。
