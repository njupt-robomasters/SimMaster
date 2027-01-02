# Render Protocol v2

本地渲染与联机 Proto3 信封相互独立。会话只接受版本 2。浏览器和 Electron 均用 WebSocket 控制同一个独立的 `render`。

## 会话

1. Engine 的 `render.configure` 只接受进程生命周期参数 `enabled,width,height,adapterId?,arenaId?`。成功启动的单播回执带一次性短期 ticket。以 `/render` 升级 WebSocket，子协议依次为 `simmaster-render-v2` 与 `ticket.<ticket>`。服务端校验来源和票据，只回显第一项。ticket 不进入 URL、快照、广播或日志。只有当前主控可申请会话。租约撤销即断开旧主控的通道并关闭子进程。
2. 宿主只转发整条 WS 消息。在与子进程的回环连接上先校验环境变量 `SIMMASTER_RENDER_NONCE` 的 ASCII 字节，再用小端 uint32 消息长度及 bit31 二进制标志分帧。客户端单帧最多 1 MiB。文本帧为 UTF-8 JSON-RPC 2.0，二进制帧为场景或图像。
3. `session.init` 包含 `protocolVersion=2,switchEpoch,cameraSeq,width,height,surfaceSeq,transport,codecs?,arenaId,adapterId?,settings`，随后发送同代次、同相机序号的完整 SRF2。未收到匹配相机时禁止发布。客户端收到对应回读后才展示新画布。
4. Engine 通过独立的 `render --list-adapters` 异步探测设备。`engine.welcome.gpus` 可为空数组，结果经 `render.status.adapterDetails` 推送。会话内带 `id` 的 `adapters.list` 查询同样返回稳定 ID、名称、类型、显存、厂商/设备与光追能力。选卡值为 `auto`、`dxgi:<LUID>`、`vulkan:<deviceUUID>` 或 `metal:<registryID>`。当前设备及选卡回退见 `session.ready`。
5. `arena.load` 接受 `arenaId` 并重置增量。之后必须发送完整场景。`robot.load` 接受 `profileId`。`settings.apply` 和初始化共用 `quality,mainImaging,aimbotImaging,previewAimbotCamera?,venueId?`。机器人使用资源包内的 GLB 材质，灯条、装甲点阵和橡胶由材质分组绑定。主副相机分别应用成像参数。画质中的 `rayTracing` 和 `planarReflections` 分别控制硬件光追与平面反射。USB 采集开关和分辨率由 Engine 的相机控制块管理。
6. `transport.select` 接受 `transport,width,height,surfaceSeq,codecs?`。`surfaceSeq` 从会话初始化的 1 开始，每次重选严格递增。消费者按 `surface.ready` 的代次和尺寸切换。视口尺寸至少 64×64，最多 7680×4320，像素总数最多 8294400。支持 `shm`、`ws`。WS 初始化与重选均可携带按优先级排列的 WebCodecs 编码名列表 `codecs`，缺省发送 BGRA8。其余通知有 `load.progress`、`frame.stats`、`render.rayFallback`、`session.error`。客户端以 `session.shutdown` 结束会话。

## 通知与交接

- `session.ready` 携带 `protocolVersion=2,backend,activeAdapterIndex,adapterDetails,adapterFallback,supportsPlanarReflections`。低档基础着色关闭阴影、泛光和反射，切回 PBR 时恢复当前设备支持的选项。运行中设备以此处的 `adapterDetails[activeAdapterIndex]` 为准。进程状态和枚举结果都不能确认首帧。
- `surface.ready` 包含 `switchEpoch,surfaceSeq,width,height,kind,format`。`BGRA8` 同时支持 WS 和 SHM。SHM 另带 `name,stride,slotBytes`。客户端忽略已过期的画面描述符，切换尺寸时保留已显示图像，读取到匹配的新图后再调整画布。
- `load.progress` 包含阶段 `stage`、0..1 的 `progress` 及可选的 `current,total,coldCompile,label`。计数从 0 开始。只有客户端将匹配图像画至目标画布后才能将视口标为就绪。
- `frame.stats` 包含 `fps,renderWorkMs,frameIntervalP95Ms,frameIntervalP99Ms,onePercentLowFps`。没有可靠读数时省略 `gpuUtilizationPct,vramUsedMb`。
- `render.rayFallback` 携带 `reason,hwRtCapable` 及实际生效的 `rayTracing=off`。硬件不可用时 `hwRtCapable=false`。若仅当前画质档或模式受限，硬件能力不变。客户端展示本次会话的实际模式，保留用户偏好。`session.error.message` 报告会话错误。
- 同一主控切换时旧、新视口可各持有一条通道。`cameraSeq` 单调递增。新视口首先等待首帧的指定相机回读，此后收到序号 N 可确认所有序号不大于 N 的在途帧。切换场景、画面传输、相机模式或跟拍对象会废弃旧的在途图像。新视口失败或超时保留旧画面。退役时仅向该会话发送 `session.shutdown` 并关闭其通道。

## SRF2 二进制场景

无填充、小端，向量为连续 float32，字符串为 uint16 字节长度及紧随的 UTF-8。所有位姿使用 Z-up 世界坐标、米、弧度；相机垂直视场角使用度。

| 顺序 | 布局 |
| --- | --- |
| 帧头 | u32 0x32465253、u32 switchEpoch、u32 cameraSeq、u8 cameraMode、u8 hasSensor、u16 robotCount、f64 仿真毫秒 |
| 主相机及可选副相机 | 每台含眼位、目标、上向量各 xyz，随后 f32 视场角、近裁剪、远裁剪 |
| 机器人，最多 64 | u16 官方编号、u8 标志（bit0 蓝、bit1 本机、bit2 存活、bit3 主视角和工业相机挂点机体、bit4 热锁 `isHeatLocked`）、u8 点阵车号 `armorNumber`（1/3/4/7）、u8 灯条状态、车型字符串、位置 xyz、四元数 xyzw、f32 HP/上限/比例/复活进度/测速灯条热量比例 `heatRatio`（0..1，模块断电归零并清热锁位）/云台 yaw/pitch、u8 关节数和各关节名称字符串及 f32 值 |
| 弹丸 | u16 静止槽总数（最多 1500）、u16 更新数（最多 8192），每次更新含 u16 槽号、u8 口径 17 或 42、u8 标记、位置 xyz。飞行弹槽号 65535 并带速度 xyz。标记 bit 0 表示发光，bit 1–7 为已模拟的飞行毫秒数，超过 50 按 50 发送，静止弹填 0。各相机拖尾曝光不超过该时长，零龄只画球 |
| 道具 | 字符串承载 `PropState::applyJson` 的权威快照，空串保留上帧 |

观战时 bit1 始终为零。FPV 和工业预览依 bit3 隐藏对应机体的遮挡部件，无操作权限变更。

测速模块沿 `mounts.muzzle` 轴线向后铺设 56 × 7 mm 双侧灯条。可用 `mounts.speedMonitor` 的 `mountLink`、`localPose.xyz`（米）、`localPose.rpyDeg`（可选）指定模块中心与姿态，`widthM` 为两侧的间距（默认 0.046 m）。按阵营色显示热量比例，满热或热锁时整条紫色，模块断电或战亡时熄灭。

仅在保证顺序交付时编码增量。跳过发送的帧不能推进增量基线。接收端可合并绘制，必须依次应用所有已收更新。

## 图像

- 桌面和外部采集使用 SMFB v2。64 B 头、双槽 BGRA8、`flags & 2` 表示两个时间槽保存 `(switchEpoch << 32) | cameraSeq`。按 `writeBeginSeq/frameSeq` 在读取前后验证槽有效性。
- 浏览器 WS 的 BGRA8 帧使用 8 个小端 uint32 头字段，依次为 0x534d4642、2、宽、高、cameraSeq、switchEpoch、发布序号、负载长度。紧随逐行紧排 BGRA8。
- 硬编流使用 `kind="ws",format="annex-b"`。`surface.ready` 另带 `codec` 与 `encoder`。浏览器按 `prefer-hardware, optimizeForLatency=true` 探测 `avc1.640034` 和 `hev1.1.6.L153.B0`。原生端只打开硬件编码器，使用无 B 帧的低延迟模式。视频要求偶数宽高，画布保留物理像素尺寸。Windows 使用 D3D12 同卡的 Media Foundation，Linux 通过 NVENC 或 VA-API（H.264），macOS 使用 VideoToolbox。
- 视频头 SMVC 为 8 个小端 uint32，依次为 `0x534d5643,2,surfaceSeq,flags,cameraSeq,switchEpoch,sequence,payloadBytes`，随后是一帧完整 Annex B 访问单元。`flags & 1` 标记关键帧。首帧携带参数集和 IDR。每个表面的 `sequence` 从 1 连续递增，允许在编码前合并提交，解码器按顺序处理所有参考帧。`VideoFrame.timestamp` 在本地用作相机序号，提交后保留最新解码帧供画布使用。换图时仍解码旧参考帧，仅展示通过代次、序号和视角检查的画面。
- 无公共格式或编码器初始化失败时直接宣布 BGRA8。运行中编码失败通知 `render.videoFallback {surfaceSeq}`，解码异常、序号中断或超时由客户端处理。重选 WS 时省略 `codecs`，旧画面保留到新表面首帧。
- 原生副相机使用 Engine 创建的私有映射。`CameraLink` 的控制块由真实 USB 流状态驱动。`fps=0` 停止采集。宽高取 64..1440 × 64..1080 偶数，帧率 10..240。1 kHz 位姿、宿主单调时间与像素槽直接在本机交换，`/render` 只传主画面。纯 Three.js 使用 Engine 控制连接的 SMIC 上传，32 B 头含 `0x534d4943`、编码、宽、高、uint64 仿真纳秒、序号、负载长度，随后为 MJPEG 或 Bayer 数据。
