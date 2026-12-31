# web/src/sim/props

由 [ArenaPropController](../ArenaPropController.ts) 统一接收面板命令、渲染补丁与联机道具状态。仅在 7V7 按世界时钟推进。

- `propTypes.ts` 定义分设备命令、面板快照和裁判血量回写。外部沿用控制器的公共导出。
- `propState.ts` 与 `propOverrides.ts` 管理新局初始化、单设备复位和手动控制位。重置道具保留会话修订号。
- `buildingProps.ts` 处理基地花瓣、飞镖闸门、前哨转动及裁判同步。血量预览 1.5 秒后失效，手动停转立即制动。
- `outpostMotion.ts` 由比赛时钟和首次停转时刻计算双方同向的加速、匀速与回正轨迹，物理、渲染及面板共用。见[停转与主机移交测试](__tests__/outpostMotion.test.ts)。
- `energyProps.ts` 控制共轴双面灯组与分步演示。实战接管时清空演示灯，角度跟随裁判。
- `coreProps.ts` 管理演示步骤与手动覆写。`corePlanner.ts` 采样姿态并校验单臂和双臂轨迹，`coreMotion.ts` 与演示共用关节积分和 [IK](../coreIk.ts)。
- `propPatch.ts` 只翻译提供的字段。`propProtocol.ts` 编解码 `PropPoseStateMsg`，按顺序还原复合编辑。
- `propSnapshots.ts` 将设备状态投影为渲染和面板快照。视图不持有核心的可变数组。
- 定向验证见 [协议与快照测试](__tests__/propProtocol.test.ts)、[联动测试](../__tests__/ArenaPropsControlParity.test.ts) 和 [裁判对齐测试](../__tests__/RefereeRulesParity.test.ts)。
