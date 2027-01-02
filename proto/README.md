# SimMaster 联机与进程间契约

五份 Proto3 源文件共用 simmaster 包和 SimMaster.Proto 命名空间。以 proto/ 为导入根目录，握手版本取发布 `v*` Tag 或短提交哈希。Ch3 首包 Join 携带版本、Ed25519 公钥、昵称、口令摘要、NAT 类型和绑定房号与双方 sid 的签名。房主校验并派生 UID，一次回复 Welcome（epoch、RoomMeta、MatchTick、props）或 JoinRejected。LobbyRulesState 保留旧号 9–10、12–21，RoomMeta 保留 29，UpdateConfig 保留 11。房规、阵营、席位车型随房间同步，各车调校保存在本机。

- common.proto 定义坐标、单位和矿石姿态。
- room.proto 管理入房、席位、权限、房间快照和时钟。SELECT_VEHICLE 请求按席位选车，RoomMeta.slot_vehicles 覆盖对应席位的默认车型。
- match.proto 定义比赛阶段、队伍与机器人状态、判罚和胜负。TeamStats 字段 10 在飞镖闸门全开时同步发射剩余秒数，到期为零，关闭后清除。字段 11 记录本局最低基地血量，缺省沿用当前值，字段 12 保留控制度小数。RobotBuffSnapshot 字段 8 区分两侧前哨站的回血来源。TerritoryControlState 的 full_owner 标识上次全控方，temporary_owner 非空时以临控方为准。两者同队且塔为 0 HP 表示等待重建。
- combat.proto 定义高频姿态、命中、道具、操作与个人反馈。车型由 RoomMeta 给出，ClientFrame 与 JointFrame 不传车型；关节每 30 Hz 姿态帧随包发送，以小端 int16 量化编码于 ClientFrame.packed_joints（保留旧号 5）与 JointFrame.packed_angles（保留旧号 2），依次为世界瞄准偏航、俯仰以及该包定义的同步关节。SightState（信封 54）通过通道 3 同步准星弹速和自定义图元，由房主校验所属席位并仅转发给观战者。
- envelope.proto 定义 Welcome 与 NetEnvelope，每包仅含一条消息。通道 0 为实时姿态，通道 1 为序列状态，通道 2 为可靠无序事件，通道 3 为可靠有序控制。

RobotMatchStatus 的有符号弹量字段 6 含欠弹，储备量单列，字段 48 汇总底盘断电，61 单列超限剩余秒数。底盘超功率切断供电 5 s，不扣血。FireShot 保留字段 9，measured_speed_mps（10）为电控实射的采样初速，未实射时为零。裁判和准星共用该值，避免从单精度方向反推产生误锁，17 mm 余弹记负并由下次供给抵扣。MCU 下行 0x0208 按 uint16 钳零。

房间所有端使用同一版描述符。FireShot 和 HitReport 带 map_id、reset_sequence，禁止跨场或上一局的迟包污染本局。命中携带 double 类型的 impact_speed（法向速度，m/s）与 flight_time_s（秒），接收端按弹种、射手及同一装甲的上次有效命中时间校验。0x0120 哨兵自主指令经 Ch3 以 PlayerAction.amount 低 25 位传输，按所属席位、地图与局次验权。

房主将队伍分口径购弹量、装配、重装、判罚、复活及装备状态投影至 MatchTick。换主复用这些状态，避免重发奖励或重复扣款。永久移交须由当前 ownerUid 通过已认证通道授权。代理转交及归还均为 flag=false。
