# web/src/sim/physics

主线程通过 `PhysicsBridge.ts` 驱动本车和其他机器人，Worker 经 `mujoco.worker.ts` 调用 `MujocoDirectEngine`。纯数据边界见 `mujocoWorkerTypes.ts`。坐标为右手 Z-up，单位用米、弧度和秒，四元数顺序为 x、y、z、w。

## 主线程与时钟
- `PhysicsWorkerSession.ts` 管理 Worker、场景请求编号、错误和碰撞器注册。新场景发起后忽略旧资源请求及旧编译回包。生产加载失败必须显式上报。
- `PhysicsSceneAssets.ts` 并行读取车体 MJCF、网格与可选本机 `local/controller.js`，按 [车体路径契约](../../contracts/RobotAssetPaths.ts) 排除其余本机扩展。场景复用比较赛场、车体清单、自定义 MJCF、控制器与碰撞网格摘要。只换固件不会触发物理场景重编译。
- `PhysicsWorkerFrames.ts` 同时只允许一个步进请求在途。忙时保留跳跃边沿，累计本车时间最多 50 ms。推力和过功率事件各消费一次。
- `physicsPlacement.ts` 计算出生位姿，编译中调整的席位和出生点须在就绪时生效。扶正保留待处理输入，重新出生清空输入。
- Worker 同步步进回包按序到达。新场景确认前，旧场景的迟到帧不得写入云台支点、能量、推力或碰撞几何。
- `physicsEnergy.ts` 汇总底盘功率和能量。HIL 接管时以本机回传为准，切回直控时从末次位姿继续，丢弃在途的旧帧。
- 联机世界时钟由房主控制。本机掉速时，`LocalClockIsolator.ts` 只减慢本车，其他机器人仍按世界时钟推进。
- `KinematicFallbackWorld.ts` 维护各车状态和无头测试步进。`kinematicArena.ts`、`kinematicRobot.ts`、`kinematicDrive.ts`、`kinematicCollisions.ts` 分管地形、模型、运动和推挤。禁用 Worker 或显式许可后才能使用本车运动学驱动。

## Worker 与碰撞
- `MujocoDirectCore.ts` 串行装载和释放模型。`mujocoSceneComposer.ts` 组合 XML 并管理 MEMFS，`mujocoModelBindings.ts` 从清单和模型绑定关节及执行器。求解和出帧探测各用独立 MjData，单份工作区 16 MiB。切图同步释放，临时 Embind 对象用后显式释放。
- `mujocoMeshCache.ts` 按相对路径和碰撞网格内容复用目录。单个 WASM 实例累计 8 组或 2 MiB 源网格，下一组超限时先清理旧场景再换实例。单组大文件允许单独使用和复用。
- `mujocoDirectStep.ts` 编排控制、积分、道具恢复和接触检查。`controllerRuntime.ts` 沙箱执行 `local/controller.js` 与 `shared/controllers/*.js`（附看门狗），`mujocoDirectController.ts` 提供通用力学/关节原语，`mujocoAimController.ts` 处理跟随转向，`mujocoContactGuard.ts` 与 `mujocoCircuitBreaker.ts` 分管接触约束与异常恢复。
- `mujocoFoldGuard.ts` 沿关节运动路径检查折叠余量。`mujocoContactProjection.ts` 在发布帧前复查静态墙面和顶板，低通道内每子步复查。保留切向速度和角速度，地面支撑、坡道与悬挂受力交给求解器。
- `mujocoRobotProxies.ts` 同步远车代理，`mujocoPropJoints.ts` 驱动道具，`mujocoRobotState.ts` 写入位姿并发布帧状态。动态几何每项 13 个数，依次为几何 ID、位置和 3×3 旋转矩阵。
- `ArenaColliderXmlParser.ts` 与 `arenaConvexHull.ts` 生成首帧碰撞数据，编译后使用 `mujocoArenaSnapshot.ts` 的几何快照。HIL 期间由 `PropColliderKinematics.ts` 在查询时更新道具。
- `ArenaBallisticsCollider.ts` 提供射线、扫掠和视线查询。`arenaGeometry.ts` 定义几何与包围盒，`arenaBvh.ts` 索引静态几何，`arenaRaycast.ts` 和 `arenaMeshRaycast.ts` 求交。

## 定向验证
- 在 `web/` 运行 `pnpm exec vitest run --maxWorkers=2 src/sim/physics/__tests__ src/sim/__tests__/PhysicsBridgeFailure.test.ts src/sim/__tests__/BallisticsWallCollision.test.ts`。
- `PhysicsWorkerSession` 覆盖乱序回包和输入边沿，`RobotCollisionParity` 覆盖真实 WASM 与无头场景，`CrossEndPhysicsParity` 对拍原生测量基线，`WheelLegSustainedMovement` 检查持续驾驶与内存。
- `TunnelSentryAssembly` 检查轮轴装配与底盘离地间隙，`TunnelSentryDynamics` 检查高台急停、反打、压坡及实模穿入，`WallContactProjection` 用独立状态复查三张场地的出帧接触距离。
- `MujocoContactCapacity` 对两种底盘分别施加至少 512 个并发接触，验证约束未被截断且工作区有余量。
- `MujocoMeshCache` 检查重复装载的堆大小、同名几何变更、串行请求过界时的句柄回收和单个大包复用。
