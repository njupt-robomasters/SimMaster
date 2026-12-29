# Render Protocol v2

本地渲染与联机 Proto3 信封相互独立。会话只接受版本 2。浏览器和 Electron 均用 WebSocket 控制同一个独立的 `render`。

## 会话

1. Engine 的 `render.configure` 只接受进程生命周期参数 `enabled,width,height,adapterId?,arenaId?`。成功启动的单播回执带一次性短期 ticket。以 `/render` 升级 WebSocket，子协议依次为 `simmaster-render-v2` 与 `ticket.<ticket>`。服务端校验来源和票据，只回显第一项。ticket 不进入 URL、快照、广播或日志。
2. 宿主只转发整条 WS 消息。在与子进程的回环连接上先校验环境变量 `SIMMASTER_RENDER_NONCE` 的 ASCII 字节，再用小端 uint32 消息长度及 bit31 二进制标志分帧。客户端单帧最多 1 MiB。文本帧为 UTF-8 JSON-RPC 2.0，二进制帧为场景或图像。
3. `session.init` 包含 `protocolVersion=2,switchEpoch,cameraSeq,width,height,surfaceSeq,transport,arenaId,adapterId?,settings`，随后发送同代次、同相机序号的完整 SRF2。未收到匹配相机时禁止发布。客户端收到对应回读后才展示新画布。
4. `adapters.list` 报告稳定 ID、名称、类型、显存、厂商/设备与光追能力。选卡值为 `auto`、`dxgi:<LUID>`、`vulkan:<deviceUUID>` 或 `metal:<registryID>`。当前设备及选卡回退见 `session.ready`。
5. `arena.load` 接受 `arenaId` 并重置增量。之后必须发送完整场景。`robot.load` 接受 `profileId`。`settings.apply` 和初始化共用 `quality,appearance,mainImaging,aimbotImaging,previewAimbotCamera?,industrial?,venueId?`，外观和相机独立于画质。`industrial` 指定 `enabled,width,height,targetFps`。
6. `transport.select` 接受 `transport,width,height,surfaceSeq`。`surfaceSeq` 从会话初始化的 1 开始，每次重选严格递增。消费者按 `surface.ready` 的代次和尺寸切换。视口尺寸至少 64×64，最多 7680×4320，像素总数最多 8294400。支持 `shm`、`ws`，预留 WebRTC。其余通知有 `load.progress`、`frame.stats`、`render.rayFallback`、`session.error`。客户端以 `session.shutdown` 结束会话。

## SRF2 二进制场景

无填充、小端，向量为连续 float32，字符串为 uint16 字节长度及紧随的 UTF-8。所有位姿使用 Z-up 世界坐标、米、弧度；相机垂直视场角使用度。

| 顺序 | 布局 |
| --- | --- |
| 帧头 | u32 0x32465253、u32 switchEpoch、u32 cameraSeq、u8 cameraMode、u8 hasSensor、u16 robotCount、f64 仿真毫秒 |
| 主相机及可选副相机 | 每台含眼位、目标、上向量各 xyz，随后 f32 视场角、近裁剪、远裁剪 |
| 机器人，最多 64 | u16 官方编号、u8 标志（bit0 蓝、bit1 本机、bit2 存活）、u8 贴纸号、u8 灯条状态、车型字符串、位置 xyz、四元数 xyzw、f32 HP/上限/比例/复活进度/云台 yaw/pitch、u8 关节数和各关节名称字符串及 f32 值 |
| 弹丸 | u16 静止槽总数（最多 1500）、u16 更新数（最多 8192），每次更新含 u16 槽号、u8 口径 17 或 42、u8 是否发光、位置 xyz。飞行弹槽号 65535 并带速度 xyz |
| 道具 | 字符串承载 `PropState::applyJson` 的权威快照，空串保留上帧 |

仅在保证顺序交付时编码增量。跳过发送的帧不能推进增量基线。接收端可合并绘制，必须依次应用所有已收更新。

## 图像

- 桌面和外部采集使用 SMFB v2。64 B 头、双槽 BGRA8、`flags & 2` 表示两个时间槽保存 `(switchEpoch << 32) | cameraSeq`。按 `writeBeginSeq/frameSeq` 在读取前后验证槽有效性。
- 浏览器 WS 帧使用 8 个小端 uint32 头字段，依次为 0x534d4642、2、宽、高、cameraSeq、switchEpoch、发布序号、负载长度。紧随逐行紧排 BGRA8。
- 工业相机 WS 帧复用 32 B SMIC 头，0x534d4943、codec 3、宽、高、uint64 仿真纳秒、序号、负载长度及紧排 RGBA8。Web 将它交给 Sensors。
