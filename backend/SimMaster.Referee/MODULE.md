# SimMaster.Referee

2027 RMUL/RMUC 裁判状态机、经济、比赛规则、伤害、增益与结算数据。

## 职责边界
- 1V1、3V3、7V7阶段时钟、弹量热量、伤害、胜负、局势快照及中文判定原因。
- 控制区与阵地、复活、经济、补给、基地后勤系数及场地触发增益。
- 跨进程状态记录类型位于 `SimMaster.Core/RefereeModels.cs`，便于 Core 房间快照与协议共享。

## 依赖方向
- 仅依赖 `SimMaster.Core`。
