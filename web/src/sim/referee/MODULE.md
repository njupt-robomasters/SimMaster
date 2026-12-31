# web/src/sim/referee

外部经 [index.ts](index.ts) 使用 [RefereeEngine2027](RefereeEngine2027.ts)。引擎持有每局状态和客机相位校正，规则模块接收显式状态与输入，不依赖视图。

- `RuleSet2027.ts` 提供赛制、属性与常量。`arenaGeometry2027.ts` 定义场地几何、RFID 和区域查询。
- `refereeInternalTypes.ts` 定义内部状态、阶段与公共判定。`refereeStateFactory.ts` 初始化局与席位，`refereeRobotStats.ts` 计算有效属性。
- `refereeLifecycle.ts` 统一阶段推进、手动跳转、暂停及复位。时钟按场地边界和最多 50ms 子步推进。
- `refereeCommands.ts` 分发裁判指令和时间编辑。`refereeRobotControls.ts` 处理登录、性能设置、强制恢复和遥测。
- `refereeCombatAndEconomy.ts` 校验开火、结算机器人和建筑伤害。`refereeDamageAccounting.ts` 按席位对象记录伤害来源。
- `refereePenalties.ts` 处理判罚与超功率，`refereeRespawn.ts` 处理战亡和复活保护，`refereeProgression.ts` 发放经验和增益。
- `refereeSupply.ts` 管理补给区、购买和到货回调。弹量保留负值，战亡与罚下取消在途补给。`refereeTimersAndHeat.ts` 推进计时器、热量与经济。
- `refereeZonesAndRfid.ts` 处理区域和地形穿越，`refereeTerritoriesAndFortress.ts` 处理领地、堡垒与前哨站归属。
- `refereePowerRune.ts` 控制场上机关与演示，`refereeRuneScoring.ts` 计算环数、激活奖励与持续时间。
- `refereeSettlement.ts` 负责胜负、平局判据与控制度取整。`refereeSnapshots.ts` 从同一状态投影 HUD、道具、单机和同步统计。
- 房主交接依次由 `refereeMatchSync.ts` 恢复时钟与场地、`refereeRuneSync.ts` 恢复机关、`refereeRobotSync.ts` 恢复席位。`refereeTerrainSync.ts` 在接收端时钟上重建地形计时。
- 定向验证见 [交接边界](__tests__/refereeCheckpoint.test.ts)、[双通道迁移](../__tests__/RefereeHandover.test.ts)、[规则对齐](../__tests__/RefereeRulesParity.test.ts) 和 [能量机关](../__tests__/PowerRuneRulebookParity.test.ts)。
