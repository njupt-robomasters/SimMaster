# SimMaster.Core

零 UI、零网络、零图形 API 依赖的纯领域核心与基础设施层。

## 职责边界
- **领域模型与契约**（`ArenaModels.cs`、`MatchModels.cs`、`RefereeModels.cs`、`RoomModels.cs`、`RenderModels.cs`、`SensorSettings.cs`、`IndustrialCamera.cs`）：2027 赛规席位与数据结构、裁判快照与功率/增益共享记录、原生渲染参数与协议（`RenderProtocol.cs`）、相机/雷达配置。
- `McuPoseShm.cs` 定义 SMP1 小端双槽布局和单写者发布顺序。Windows 用会话内命名映射，Unix 用临时目录下仅本用户可读写的映射文件。
- **战车包与板卡描述**（`RobotPackage.cs`、`RobotPackageValidator.cs`、`RobotVehicleCatalog.cs`、`RobotFamilies.cs`、`RobotParameters.cs`、`BoardProfile.cs`、`AppSettings.cs`）：发现和校验战车包清单、关节、挂点、默认物理参数与 MCU 板卡定义。
- [Boards](Boards/) 的 `*.board.json` 为 MCU 硬件定义源。引擎、OpenOCD 和 Renode 插件内嵌同一文件，构建 [Renode 平台](../../scripts/board-repl.mjs) 和启动 QEMU 时分别生成各自视图。存储标识与历史扇区格式绑定。
- **配置路径、日志与跨平台原生服务**（`UserDataPaths.cs`、`RollingLogger.cs`、`AssetSlotLocator.cs`、`EnvironmentProbe.cs`、`SystemHardwareProbe.cs`、`Platform/`）：目录解析、4 级滚动日志、硬件/WSL 发行版探测、高精度定时器与子进程守护。

## 依赖方向
- 无上游业务依赖，供 `SimMaster.Physics`、`SimMaster.Mcu`、`SimMaster.Sensors`、`SimMaster.OpenOcd`、`SimMaster.Engine` 单向引用。
