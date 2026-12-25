# SimMaster.Physics

共享 MuJoCo 场景与弹丸物理，仅依赖 SimMaster.Core。

- MujocoNative 和 MujocoModelBuilder 管理动态库、MJCF 与二进制模型缓存。7V7 合并 [props.xml](../../assets/arenas/rmuc2027_7v7/physics/props.xml) 中的道具模型，其摘要参与缓存失效判断。
- MujocoArenaPhysicsWorld 负责机器人池、按槽位绑定的异构原型、直控与硬件驱动、接触求解、场地道具和射线查询。每个物理子步后恢复裁判控制的道具关节，滑条突变时平滑分离重叠机器人。
- ArenaRobotLifecycleManager 与 IdealRobotController 管理席位生命周期与直控。
- LidarStream 每 5 ms 采集连杆位姿、速度和场景快照，LidarScene 在独立 MuJoCo 副本上用包围盒层次结构筛选射线，再对候选碰撞体精确求交。点云、挂点 IMU 和工业相机共用求解器纳秒时钟。
- ProjectileSimulator 与 MujocoProjectileCollisionWorld 负责 1 ms 弹道积分、装甲求交、反弹、落地和休眠。TargetGeometry 供可见性判断、碰撞与自瞄共享。
