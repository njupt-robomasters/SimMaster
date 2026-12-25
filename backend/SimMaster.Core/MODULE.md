# SimMaster.Core

零 UI、零网络、零图形 API 依赖的纯领域核心与基础设施层。

## 职责边界
- **拆分领域模型与规则契约**（`ArenaModels.cs`、`MatchModels.cs`、`RefereeModels.cs`、`RoomModels.cs`、`RenderModels.cs`、`FieldPropsModels.cs`、`RenderOptionsSchema.cs`）：2027 赛规席位与官方赛制（7V7 `10000` 基地、`3V3` `600` 控制度/`200` 金币/`450/350/400` 血量、`1V1` `200 HP`/`2 分钟`/无基地、`平地` 7V7 完整阵容含 6 号灰显占位）、裁判快照与比赛结算共享记录、7 项公平性规则与单机/联机自动默认联动、多刷新率帧率解析（`0` 匹配屏幕 + `24–360` FPS）、`assets/arenas/manifest.json` + `src/SimMaster.Core/render_settings.json` + `assets/i18n/` 双语元数据。
- `RobotVehicleCatalog` 按资产上下文发现整包，`RobotPackageValidator` 校验清单、路径、关节与挂点，`BoardProfile` 统一芯片能力。相机数学在 Core，视口输入见 SimMaster.Shell，动力学与场上生命周期见 SimMaster.Physics。
- **绿色同级配置、统一日志与平台抽象**（`UserDataPaths.cs`、`AppSettings.cs`、`KeyBindings.cs`、`CliOptions.cs`、`RollingLogger.cs`、`SimRenderProtocol.cs`、`AssetSlotLocator.cs`、`Platform/`）：程序同级 `settings.json`/`logs/`，4 级日志、按战车包保存键位，按新资产结构（`arenas/`、`venues/`、`audio/`、`images/`、`robots/`、`i18n/`）发现素材。

## 依赖方向
- 无上游业务依赖，供 `SimMaster.Net`、`SimMaster.Shell`、`SimMaster.Tests` 单向引用。
