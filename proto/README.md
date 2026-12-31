# SimMaster 联机与进程间契约

五份 Proto3 源文件共用 simmaster 包和 SimMaster.Proto 命名空间。以 proto/ 为导入根目录，握手版本 0.13.0。Ch3 的 HelloReq 和 HelloResp 双向校验非零 join_intent，刷新另须提供 resume_room_id 与 previous_peer_id。SMA1 签名绑定两端会话和登录意图，旧端缺字段须升级。LobbyRulesState 保留旧号 10–20，字段 21 控制机器人参数跟随。RoomMeta.robot_parameters 提供完整参数，房主及管理员通过 UpdateConfig.robot_parameters 仅提交本次修改的字段。RobotParametersState 保留旧号 5–7，字段 19、20 分别同步前进加速度（m/s²）与小陀螺加速度（rad/s²）。跟随关闭时使用各自的本地设置。

- common.proto 定义坐标、单位和矿石姿态。
- room.proto 管理入房、席位、权限、房间快照和时钟。RoomMeta、JoinRoomReq、UpdateConfig 各自保留旧的明文口令字段号 13、3、5。UpdateConfig.password_rotation（13）仅在可靠 Ch3 定向投递，不能与地图、规则更改合并。JoinRoomReq.robot_profiles 列出可用车型，SELECT_VEHICLE 请求按席位选车，SimulationConfigState.slot_vehicles 覆盖对应席位的默认车型。
- match.proto 定义比赛阶段、队伍与机器人状态、判罚和胜负。TeamStats 字段 10 在飞镖闸门全开时同步发射剩余秒数，到期为零，关闭后清除。字段 11 记录本局最低基地血量，缺省沿用当前值，字段 12 保留控制度小数。RobotBuffSnapshot 字段 8 区分两侧前哨站的回血来源。TerritoryControlState 的 full_owner 标识上次全控方，temporary_owner 非空时以临控方为准。两者同队且塔为 0 HP 表示等待重建。
- combat.proto 定义高频姿态、命中、道具、操作与个人反馈。ClientFrame 与 JointFrame 携带 profile_id，关节数组为世界瞄准偏航、俯仰以及该包定义的同步关节。SightState（信封 54）通过通道 3 同步准星弹速和自定义图元，由房主校验所属席位并仅转发给观战者。
- envelope.proto 汇总数据包与可靠批处理。通道 0 为实时姿态，通道 1 为序列状态，通道 2 为可靠无序事件，通道 3 为可靠有序控制。

联机 0.13.0 保留 RobotParametersState 旧号 5–7。RobotMatchStatus 的有符号弹量字段 6 含欠弹，储备量单列，字段 48 汇总底盘断电，61 单列超限剩余秒数。准备与正赛均断电 5 s，仅正赛扣 1 HP。FireShot 保留字段 9，measured_speed_mps（10）为电控实射的采样初速，未实射时为零。裁判和准星共用该值，避免从单精度方向反推产生误锁，17 mm 余弹记负并由下次供给抵扣。MCU 下行 0x0208 按 uint16 钳零。
