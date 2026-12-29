# SimMaster.Physics

极薄单车 MCU HIL 原生 MuJoCo 3.17.0 步进内核，仅依赖 `SimMaster.Core`。

- `MujocoNative` 负责跨平台 `libmujoco` 3.17.0 P/Invoke 绑定与 ABI 版本强校验。
- `MujocoModelBuilder` 按共享 `assets/arenas/<arenaId>/physics/mujoco.xml`（含 7v7 `props.xml`）与单车 `assets/robots/<profileId>/physics/mujoco.xml` 构建单车 HIL 模型，并预置 0-DOF `mocap` 远端车碰撞代理，附 `.mjb` 二进制缓存。
- `MujocoArenaPhysicsWorld` 专供 `SimMaster.Mcu` 进程内 1 kHz 锁步，与 Renode 和 QEMU 共用同一物理步进，暴露 `ConfigureHardware`、`StepHardware`、`StepTorques`、`ReadJointState`、`ReadLinkMotion`、`ReadMuzzle`、`SyncProps` 与 `SyncRemotePoses`。
- `MujocoArenaPhysicsWorld.PoseShm.cs` 在硬件锁步末尾读取已积分自由关节和同步关节，向已启用的本机会话发布位姿。映射随物理世界释放。
- `MujocoArenaPhysicsWorld.Snapshots.cs` 在求解器锁内复制一致样本，锁外构建字典。`CapturePoseSnapshot` 保留关节速度，`CapturePublishedPose` 提供 60–120 Hz 姿态帧字段，`CaptureScopePose` 省去示波器不读的关节字典，`CaptureRefereePose` 仅读位置和云台方位。
- `ChassisEnergy` 与 `BallisticDispersion` 为 MCU 功率缓冲结算与发射机构初速色散提供最小共享原语。

## 运行时与 ABI 验证

- `MujocoNative` 优先使用显式指定的 `SIMMASTER_MUJOCO_LIB`。桌面包从 `runtime/mujoco/` 加载同平台动态库，开发环境从 `tools/<平台>/mujoco/` 解析。
- `node scripts/build-engine.mjs --test --no-publish` 运行 `MujocoNativeAbiTests`。测试通过真实模型检查 64 位指针、自由度、运动代理、接触计数和 10 个 1 ms 步进。
- 对含头文件的本机 macOS / Linux SDK，`scripts/verify-mujoco-abi.mjs` 调用 C 编译器逐项检查 `mjModel`、`mjData`、`mjContact` 的大小与指针偏移，以及 `mjVERSION_HEADER`。升级时同步修改字段表和托管常量。
