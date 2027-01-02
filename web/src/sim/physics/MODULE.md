# web/src/sim/physics

主线程经 `PhysicsBridge.ts` 驱动本车与远车代理，Worker 经 `mujoco.worker.ts` 调用 `MujocoDirectEngine`；纯数据边界见 `mujocoWorkerTypes.ts`。右手 Z-up、SI 单位、四元数 `(x, y, z, w)`（**迁移前现状**：当前资产与物理仍为中心原点且 `Red = +X`，直至 `#112` 一次性迁至红方左下角 `0..28 m`）。

## 主线程与时钟
- `PhysicsWorkerSession.ts`：管理 Worker、场景请求代次、错误上报与碰撞器注册；新场景发起后拒收旧资源与旧步进回包，生产加载失败必显式报错。
- `PhysicsSceneAssets.ts`：并行加载车体 MJCF、碰撞网格与可选 `local/controller.js`（排除其余 `local/` 扩展）；仅换固件不重编场景。
- `PhysicsWorkerFrames.ts`：单步进在途，忙时保留跳跃边沿并封顶累计 50 ms；`physicsPlacement.ts` 管出生位姿与扶正；`physicsEnergy.ts` 汇总底盘功率/能量。
- `LocalClockIsolator.ts`：房主控世界时钟，本机掉速仅慢本车；`KinematicFallbackWorld.ts` 及 `kinematic*.ts` 仅用于无头测试。

## Worker 与碰撞
- `MujocoDirectCore.ts`、`mujocoSceneComposer.ts`、`mujocoModelBindings.ts`：串行装载释放、组合 XML/MEMFS 并绑定关节与执行器；双 `MjData` 各 16 MiB，临时 Embind 对象显式 `.delete()`。
- `mujocoMeshCache.ts`：按规范相对路径与摘要复用编译网格（单实例累计 8 组 / 2 MiB，超限清旧换实例）。
- `mujocoDirectStep.ts`、`controllerRuntime.ts`（V8 受限沙箱执行 `local/controller.js` 与 `shared/controllers/*.js` 附看门狗）、`mujocoDirectController.ts`、`mujocoAimController.ts`、`mujocoContactGuard.ts`、`mujocoCircuitBreaker.ts`、`mujocoFoldGuard.ts`、`mujocoContactProjection.ts`（全向轮保留独立滚子接触，过洞车 64 颗）。
- `mujocoRobotProxies.ts`、`mujocoPropJoints.ts`、`mujocoRobotState.ts`：同步远车代理、道具关节与状态发布。
- `ArenaColliderXmlParser.ts`、`arenaConvexHull.ts`、`mujocoArenaSnapshot.ts`、`PropColliderKinematics.ts`、`ArenaBallisticsCollider.ts`、`arena{Geometry,Bvh,Raycast,MeshRaycast}.ts`：弹道与视线射线求交。

## 定向验证
- 在 `web/` 运行 `pnpm exec vitest run --maxWorkers=2 src/sim/physics/__tests__ src/sim/__tests__/PhysicsBridgeFailure.test.ts src/sim/__tests__/BallisticsWallCollision.test.ts`。
- 核心套件：`PhysicsWorkerSession`、`RobotCollisionParity`、`CrossEndPhysicsParity`、`WheelLegSustainedMovement`、`TunnelSentryAssembly`、`TunnelSentryDynamics`、`WallContactProjection`、`MujocoContactCapacity`、`MujocoMeshCache`。
