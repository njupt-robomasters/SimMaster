# SimMaster.GameSim

MuJoCo 共享物理世界上的 17 mm 自瞄与比赛道具目标。

## 职责边界
- 射手侧自动瞄准使用同一弹道积分，按视野中心、遮挡、移动目标与装甲旋转求提前量。
- 7V7 前哨站及基地目标模型与物理坐标一致。地图原点为中心，单位为米，Z 轴向上。

## 依赖方向
- 依赖 `SimMaster.Physics` 和 `SimMaster.Core`。运行时素材取自发布目录的 `assets/`。
