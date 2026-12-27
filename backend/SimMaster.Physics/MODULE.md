# SimMaster.Physics

极薄单车 MCU HIL 原生 MuJoCo 3.17.0 步进内核，仅依赖 `SimMaster.Core`。

- `MujocoNative` 负责跨平台 `libmujoco` 3.17.0 P/Invoke 绑定与 ABI 版本强校验。
- `MujocoModelBuilder` 按共享 `assets/arenas/<arenaId>/physics/mujoco.xml`（含 7v7 `props.xml`）与单车 `assets/robots/<profileId>/physics/mujoco.xml` 构建单车 HIL 模型，并预置 0-DOF `mocap` 远端车碰撞代理，附 `.mjb` 二进制缓存。
- `MujocoArenaPhysicsWorld` 专供 `SimMaster.Mcu` 进程内 1 kHz Renode 锁步，暴露 `ConfigureHardware`、`StepHardware`、`StepTorques`、`ReadJointState`、`ReadLinkMotion`、`ReadMuzzle`、`SyncProps`、`SyncRemotePoses` 与 60–120 Hz `CapturePoseSnapshot`。
- `ChassisEnergy` 与 `BallisticDispersion` 为 MCU 功率缓冲结算与发射机构初速色散提供最小共享原语。
