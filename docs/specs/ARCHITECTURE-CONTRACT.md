# SimMaster 跨模块硬契约 · v1.1

## 1. 坐标系、单位与 2027 官方 ID
- **唯一世界坐标系**：右手坐标系 **Z-up**，SI 国际单位（`m / rad / s / N·m`），双端单源契约定义于 `web/src/contracts/ArenaCoordinateFrame.ts` 与 `backend/common/arena_coordinate_frame.hpp`，并经 `assets/manifest.json` 的 `arenas[].{originMode, sizeM, bounds}` 下发。
  - 有限竞技场（`rmuc2027_7v7` `28×15 m`、`rmul2027_3v3` `12×8 m`、`rmul2027_1v1` `5×5 m`，`originMode = 'red-bottom-left'`）：原点 `(0, 0, 0)` 位于红方左下角地面；`+X` 红→蓝（`x ∈ [0, W]`），`+Y` 正北（`y ∈ [0, D]`），`+Z` 向上（与 2027 官方裁判协议 `0x0203`/`0x020B` 100% 同系，零镜像翻转；朝向 `+Y` 正北 = `0°`、顺时针 `+X` 东 = `90°`）。
  - 无限平地 `lab_flat`（`originMode = 'center'`）：原点位于出生区中心 `(0, 0, 0)`，红方在 `-X` 面向 `+X`，蓝方在 `+X` 面向 `-X`。
  - 协议与逻辑层四元数一律 **`(x, y, z, w)`**。
  - **渲染边界唯一变换**：Three.js 与原生渲染内部使用右手 Y-up，仅在 `ThreeJsRenderBackend`（`CoordinateTransform.ts`）与 `backend/render/ipc/payload.hpp` 入口边界做 Z-up → Y-up 变换 `(x, y, z)_mj -> (x, z, -y)_gl` 及对应四元数/旋转矩阵映射，严禁将 Y-up 坐标泄漏回物理、裁判或网络层；春茧场馆统一按 `arenaCenter` 居中挂载，红蓝两侧与赛场红左/蓝右对齐。
- **2027 官方实体 ID**：
  - 红方：`1` 重装、`3/4` 步兵、`6` 空中、`7` 哨兵、`8` 飞镖、`9` 雷达、`10` 基地、`11` 前哨、`12` 能量机关
  - 蓝方：`101` 重装、`103/104` 步兵、`106` 空中、`107` 哨兵、`108` 飞镖、`109` 雷达、`110` 基地、`111` 前哨、`112` 能量机关
  - 动态道具：矿石 `2001~2099`、兑矿站 `2101~2104`

## 2. 联机协议与通道分工（`APP_VERSION = APP_BUILD_VERSION`）

### 2.1 边界与替换点

房间由客户端维护。联机只用公开协议哑管道和官方 TURN 凭证入口，禁止自建房间服务。上层仅依赖两个接口，构造时注入实现和事件回调。

| 接口 | 契约 | 当前实现 | 预留实现 |
| --- | --- | --- | --- |
| [ILobbyDirectory](../../web/src/net/ILobbyDirectory.ts) | `startDiscovery(onRooms)`、`refreshNow()`、`publishRoom(entry \| null)`、`stop()` | `MqttLobbyDirectory` | `SteamLobbyDirectory` 对接 `ISteamMatchmaking` |
| [IRoomTransport](../../web/src/net/IRoomTransport.ts) | `selfId`、`send(uid, ch, bytes)`、`disconnectPeer(uid)`、`getPeerLink(uid)`、`announceHost(epoch, ownerUid)`、`queryHost()`、`retryHost()`、`retrySignal()`、`close()` | `WebRtcMqttTransport` | `SteamRoomTransport` 对接 `ISteamNetworkingSockets` SDR |

链路信息只含 `open`、`path` 和 `rttMs`。路径取值为 `lan`、`ipv4`、`ipv6`、`relay`、`steam-sdr`、`connecting`。WebRTC 仅从 `getStats()` 的 `selectedCandidatePairId` 查两端候选与 `currentRoundTripTime × 1000`。统计采样不能刷新收包时间。

### 2.2 三条 MQTT 话题

| 发布路径 | 负载 |
| --- | --- |
| `simmaster/v1/lobby/query` | `{ id }` 查询公开房间 |
| `simmaster/v1/lobby/<version>/<roomCode>` | 仅 `{ roomName, format, hasPassword, memberCount }`，赛制限 `7V7`、`3V3`、`1V1`、`LAB` |
| `simmaster/v1/room/<version>/<roomCode>` | 下表五种明文 JSON 信令 |

所有已订阅的 MQTT 节点并行发布。仅收到与本次订阅匹配的真实 SUBACK（`0x90` 且无 `0x80`）才就绪。按信令 `id` 去重。房号为六位数字，版本取构建的 `v*` 标签或短提交哈希，可带 `-dirty`，话题中的 `+` 编码为 `%2B`。先验路径再读负载，异版负载解密、解析均为零字节。

MQTT Keep Alive 为 12 秒。就绪后静默 1.5 秒发一次 `PINGREQ`，满 4.5 秒（4500 ms）按半开连接处理，计入已过静默。若本机轮询长停，恢复时先探活并留出回包时间。节点各自按 0.5、1、2、4 秒退避，封顶 4 秒，就绪、网络恢复或手动重试时清零。

公开房间在收到查询、目录变化时立即发布，并每 3 秒重发。目录按路径合并，收到同版空负载立即撤下对应房间，定期清理超过 `CONNECT_TIMEOUT_MS` 未更新的条目。

大厅仅在主列表展示同版房间及在线人数。异版仅从路径读房号、版本，置于默认收起的「其他版本房间（N）」，无条目则隐藏，禁用加入。房号直连时，房主见异版路径至多每 500 ms 在本版路径回一次 `host`。客机见异版路径立即提示「房间版本 (vX.Y.Z) 与当前客户端 (当前版本) 不一致，无法加入」。不设总人数上限，席满仍可观战。

### 2.3 五种信令与纯星型传输

五种信令共用 `{ id, t, from, sid }`，`from` 为 UID，`sid` 为发送端会话盐。定向消息的 `id` 用 `目标sid/随机数` 区分同一 UID 的多个会话。信令没有口令、口令摘要、私钥或客户端时钟门禁。

| `t` | 追加字段 | 行为 |
| --- | --- | --- |
| `who` | 无 | 客机查询房主 |
| `host` | `epoch, ownerUid` | 房主每 3 秒、收到查询或接任时广播 |
| `offer` | `to, epoch, sdp` | 仅客机发给房主。3 秒未收到应答，重发同一 SDP，不升代、不打断现有协商 |
| `answer` | `to, epoch, sdp` | 仅房主应答客机，收到重复 `offer` 时重发原应答 |
| `ice` | `to, epoch, candidates` | 两端边收集边发。收集完成或重发 `offer`、`answer` 时补发已收集的全部候选，空批跳过 |

每台客机只连房主。大厅后台预取官方 `POST /api/turn-credentials?optional=1`，HTTP 回环跳过，绑定缺失返回 204，Web 同源，桌面默认源 `https://simmaster.app`。仅 [Pages 函数](../../functions/api/turn-credentials.ts) 持有 `CF_TURN_KEY_ID` 和 `CF_TURN_API_TOKEN`，通过 Cloudflare Realtime 签发一小时凭证。客户端仅内存缓存，到 TTL 的 80% 后按需刷新。

两端各自在新建 `RTCPeerConnection` 前取凭证，命中缓存即用，否则复用本机正在进行的预取，最多等 2 秒。将有效 TURN 和 STUN 一起交给原生 ICE，`iceTransportPolicy: 'all'`，优先直连。未启用、超时或失败均静默使用 STUN。等待期间关闭、重置或切换角色须取消旧协商。

进入大厅、建房或入房时自动检测 NAT。切网后重新检测，仅将 `cone`、`symmetric` 或 `unknown` 同步到 `RoomMember.nat_type`。客机经 Ch3 的 `UPDATE_NAT` 更新自身状态，由房主广播名册。映射地址仅在本机设置页显示。

### 2.4 单往返入房与控制权

四条通道全开后，客机立即在 DTLS 保护的 Ch3 发一次 `JOIN { appVersion, pubKey, name, pwdHash, sig, natType }`。不传 UID。房主由公钥派生 12 位 UID，核对同一连接的 UID、版本、签名与口令摘要。

- `pwdHash = SHA256(roomCode + ":" + password)`，无密码传空串。改密码不换话题、不打断在场成员。
- `sig = Ed25519.sign(privKey, "join:" + roomCode + ":" + hostSid + ":" + guestSid)`。两个会话盐均绑定，验证无需对时。
- 房主一次同步校验，成功回 `WELCOME { epoch, roomMeta, matchTick, props }`，失败回 `REJECT { code }` 并关闭该连接。仅通过验证的会话能发送房间指令或接任。
- 同 UID 验签和验密成功后，旧端收 `END(REPLACED)` 并停重试，新端继承原席位、管理权与加入顺位。刷新只从本页 `sessionStorage` 取房号与摘要，复用同一条 JOIN。
- `uid === hostUid` 才拥有房主权限。原房主 `ownerUid` 恢复或同页刷新后先接入代理，应用 `WELCOME`、完成进场且正常连通后自动发一次 `RECLAIM_HOST`。代理核验后回 `TRANSFER_HOST(flag=false)`，原房主以 `epoch + 1` 接任。只有当前房主同时为 `ownerUid` 才能授权永久移交并设置 `flag=true`。代理只能转交代理权，收发双方都须保留永久归属。
- `NotStarted` 时已验证的在线驾驶员可以修改自己所坐席位的五项数值、等级和扶正。房主按当前席位和阶段复核，扶正命令发回驾驶端执行。7V7 控制度仅限非负值，3V3 为 0–600，Ch3 指令数值与 Ch1 队伍控制度均使用 int64。
- 管理员不可踢房主或其他管理员，不得撤销管理员。切图意图由 `UpdateConfig.change_map` 标识，道具指令校验 `arena_epoch`。

### 2.5 三个超时与交接

所有房间超时由 [netConstants.ts](../../web/src/net/netConstants.ts) 导出，其他阈值均派生。按本地单调时间驱动纯状态机，见[毫秒验收表](../conventions/net.md)。

| 常数 | 判据 |
| --- | --- |
| `HOST_LOST_MS = 3000` | 静默前半程外推，满 1500 ms 黄条，满 3000 ms 且本机信令在线时第一顺位以 `epoch + 1` 接任。每后一位再等 1500 ms。本机长卡顿不计入静默，进场加载中禁止接任 |
| `SIGNAL_OFFLINE_MS = 6000` | 所有节点均未就绪满 2000 ms 黄条，满 6000 ms 冻结并提示「无法连接信令服务器」，恢复自动解除。任何一个节点就绪即可继续 |
| `CONNECT_TIMEOUT_MS = 10000` | 客机连接房主超时才提示「暂时无法连接房主」 |

- 房主离房先在 Ch3 发 `LEAVE`。收到当前房主的 `LEAVE` 或明确远端关闭后，第一顺位立即接任。`onClose(uid, sid, graceful)` 仅在已连接的 Ch3 关闭且 PC 未处于 `failed` 或 `disconnected` 时传 `graceful=true`。传输失败立即查房重连，按正常静默计时。关房发送 `END(HOST_CLOSED)`，与移出、身份被替换同属终态。
- 并发争主以高 `epoch` 优先，同代以顺位靠前者优先。与已认证房主正常通信时拒绝陌生 UID。孤立恢复时允许跟随更高代的陌生房主，凭 `WELCOME` 校验新代与名册。
- 成员在线要求 Ch3 已开且距上次收包不足 3000 ms。新房主给其余原在线客机最多 3000 ms 重连宽限，期间保留在线状态和车辆轨迹。

### 2.6 四通道与时钟

| 通道 | 语义 | 数据 |
| --- | --- | --- |
| Ch0 | 不可靠无序 | 30 Hz 位姿，每帧随位姿包带 `int16` 量化关节角，支持多级 `worldStabilizedJoints[]` 与 ≤150 ms 全关节连续外推，高频帧不重复传车型字符串 |
| Ch1 | 不可靠无序 | `MatchTick` 仅含在线或本局参战过的车辆，空闲 2 Hz、开赛或战斗 10 Hz。落地弹丸按包长分批 |
| Ch2 | 可靠无序 | `FireShot`、`HitReport`。房主单点验弹量和热量，按 `(attackerId, shotId)` 去重，转发排除原发射者 |
| Ch3 | 可靠有序 | 入房、房管、静态元数据、事件和电控自绘。已连接双方空闲 500 ms 时发 `HEARTBEAT`，接收时仅刷新活性。禁止将密码、本机路径写入 `RoomMeta`，禁重复大检查点与应用层分片 |

帧循环以 `stepFrame` 为主，后台每 250 ms 低频兜底。房主控制全场时钟，各端独立推进本车。拒绝迟到的旧代次、旧修订与旧赛场帧，重连和切图保留合法席位并同步比赛、能量机关与 BGM 时钟。

## 3. 渲染抽象层（`IRenderBackend`）
- 定义位置：`web/src/contracts/IRenderBackend.ts`。
- 业务层仅提交纯数据 `RenderFrameState`（赛场/场馆 ID、主/副相机姿态、机器人位姿+关节+`LI01` 10 态灯条+血量/复活比例+测速条 `heatRatio` / `isHeatLocked`+点阵车号 `armorNumber`、场地道具权威状态、弹丸列表、画质/曝光配置、预览自瞄开关）。
- 注册后端槽位：`three-webgpu`（自动回退 `three-webgl2`）、`render-shm`（浏览器和桌面均可热切原生光追渲染器，Web 经本地 WS 接收 SMVC H.264/HEVC 并用 WebCodecs 直绘，硬件能力不足时回退 BGRA8，Electron 通过 preload 读 SMFB，两端以 rAF 展示）、`wgpu-native`（预留）。
- 主画面与自瞄工业相机共用基础场景与画质底座，各自维护独立曝光与成像预设（工业相机跳过艺术泛光与 3D 调试指示器）。

## 4. 本地引擎通信协议（`SimMaster.Engine` WS，默认回环 `127.0.0.1:18740`）
- 协议定义：`web/src/contracts/LocalEngineProtocol.ts` 与 `backend/engine/server/session.cpp` 双端强同步。
- [独立版](../engine-cli.md)默认绑定 `127.0.0.1:18740`，占用时顺延到 18744。`serve --port` 可指定端口、范围或临时端口 0。网页只在本机认证成功后记住自定义端口。桌面内置版用 `--port 0 --session-token <随机 32 字节十六进制>`，凭证和端口只在主窗口 IPC 传递，禁止扫描独立版。
- 显式 `serve` 和桌面内嵌启动禁止注册协议或打开网页。双击独立版登记当前路径、启动并打开固定网页版。网页仅经用户发起的本机连接请求调用 `simmaster-engine://launch`，拒绝附带参数或其他地址。协议启动不重复注册、开网页或开启局域网。
- 独立版 `configure` 只持久化端口、空闲时间、网卡范围及自动挂载选项。`--port 0`、`--loopback-only`、`--headless`、内嵌与隔离测试模式忽略持久配置。
- 本机状态页 `GET /` 与探针 `GET /health`。`https://simmaster.app`、`https://preview.simmaster.app`、`https://canary.simmaster.app`、`https://simmaster.pages.dev` 及 `.simmaster.pages.dev` 所有默认 HTTPS 端口子域名、显式私有来源 `--allow-origin` 和本机页面可带 `X-SimMaster-Client: 1` 请求 `POST /v1/session`。仅本机独立版返回 `token`、`engineApiVersion=2` 和 `protocolRegistered`。仅有效 Origin 回显 CORS/PNA。浏览器 WS 子协议为 `simmaster` 和 `auth.<token>`，握手 `engine.hello.token` 同源校验。打包的 Electron 仅在私有端点允许精确的 `file://` 或 `null` 来源，仍须验证凭证。原生工具可用 Bearer。禁止凭证进 URL、日志、持久化或诊断包。
- 独立版由本机主控经 `POST /v1/lan` 或操作者经 `--allow-lan` 开启调试。回环入口始终保留。非回环 `--listen` 必须同时指定 `--allow-lan`，IPv4 或 CIDR 选择本机网卡。网卡监听使用独立随机口令，只有本机主控能读取口令，本机跟随者仍能紧急关闭。关闭时移除外部监听、断开跨机连接、撤销配对。USB/IP 在已配对来源上转发实际运行的端口。MID-360 定向发送给配对端。无 mDNS 或静态站。跨机明文调试限可信网络。OpenOCD 调试由外部 `openocd_proxy` 独立进程通过本机 `user_data/swd` 与 QEMU SWD 通信，不经 Engine 占听或转发 `3333`/`6666`。
- 默认无 WS 和活跃外设连续 30 秒后退出。测试可用 `--idle-timeout-ms` 缩短期限。`--ephemeral-sensors` 令 USB/IP 和雷达使用回环随机端口并保留本机挂载，显式开启配对也只开第二个回环随机端口。`--loopback-only` 另外关闭自动挂载与 LAN。`--keep-alive` 与内置版常驻。独立目录锁在进程退出时释放。
- **单一操作权租约**：引擎仅允许一个 `ActiveControllerClientId` 写入控制与配置；其余连入客户端处于只读跟随态，可发送 `control.takeover` 原子接管并立即获发完整现场快照，接管期间 MCU/WSL/联机不断开。
- `engine.welcome` 含 `hostMode`、`engineApiVersion`、`assetsLocal`、`assetsOverridden` 与连接级 `assetSession`。接管后重新确认资产选择。原生会话经 [Render Protocol v2](../../proto/render-v2.md) 的 `/render` 建立，仅回显 `simmaster-render-v2`。原生进程仅接收场景与相机数据，HUD 由前端绘制。
- **全局实时时间域解耦契约（MCU 慢放隔离与跨时间域零队列）**：
  1. **唯一允许慢放域**：仿真中仅受单片机（MCU/QEMU）仿真慢放影响的**己方控制机器人物理引擎**允许慢放（`RTF < 1`）；由该单片机驱动的**虚拟串口（USB CDC）**受此慢放同步影响，输出频率随单片机实时度等比放慢（例如标称 `100 Hz` 在 `0.9×` 实时度下输出 `90 Hz`）。
  2. **严格真实实时域**：除此之外的任何子系统一律严格按真实实时单调时钟（real-time wall clock）独立推进，尤其是算法仿真中的**雷达（MID-360 10 Hz 点云及其内置 200 Hz IMU）**与**视频流（副相机 / 工业相机 UVC & U3V）**、裁判/联机与渲染，严禁随单片机或物理仿真慢放、拉伸时间尺或改用仿真步长伪造实时时间戳与周期。
  3. **跨时间域严禁队列与缓冲区**：不同步时间域之间严禁存在任何 FIFO/环形队列或帧缓冲；跨时间域只允许无队列的**最新状态快照或双槽覆写读取**（如最新位姿快照、SMP1 双槽），严禁排队积压、阻塞另一时间域或跨时间域重放旧帧。
  4. **单点可见副作用边界**：单片机实时度不足所造成的唯一允许现象，只能是己方机器人的物理运动与单片机虚拟串口发送节奏变慢；绝不允许导致雷达、雷达内置 IMU 或视频流的时间基失真、频漂、积压或丢步撕裂。
- 未启用原生渲染时，Three.js 副相机发送 `SMIC`。32 字节小端头包含 magic `0x534D4943`、codec `1=MJPEG/3=RGBA/4=BayerRG8`、width、height、timestampNs uint64、seq uint32、payloadLen uint32。编码 2 保留。
- 原生渲染的副相机使用会话专属 SHM，按真实实时独立节拍读取最新位姿快照，不重发旧采样。主副共用场地、道具、阴影、反射、光追与画质。曝光、外参、FOV、泛光和调试层可独立。仅 `cameraLiveSettings.streaming === true` 时采集。
- `cameraLatencyMs` 和 `imuLatencyMs` 以同一单调时钟从采样计至 USB/IP 发送完成，取最近一秒有效样本均值。`imageImuDeltaMs` 为图像均值减串口均值。缺测返回 `null`。
- MID-360 由 C++ 独立实时线程按真实单调时钟读取最新 MuJoCo 场地与动态位姿快照采样，10 Hz 点云与 200 Hz 内置 IMU 经 UDP 发送，保留外部 `SMLD` 输入。
- 平台名为 `windows-x64`、`linux-x64`、`macos-arm64`。工具链按 `tools/<tool>/<platform>/` 隔离，原生构建按 `build/<platform>/{engine,openocd_proxy,render,qemu,desktop}/` 隔离（Web 为 `build/web/`）。`build/<platform>/engine/engine/` 原样嵌入桌面资源根并成包，`build/<platform>/openocd_proxy/` 独立注入包根。挂载与诊断集成于引擎内，运行时不依赖 Python 或随包外置脚本。macOS 同时保留命令行二进制和 `SimMaster Engine.app`。
- 独立引擎和桌面端各自使用可执行文件同级 `user_data/`。Electron 启动前将用户数据、会话、日志与缓存定位到此目录。macOS 使用 `.app` 外部同级，遇只读目录按发布版本落到 `~/Library/Application Support/SimMaster/<version>/`。`--config-dir` 可覆盖。

- Linux 外设线程按需启动单个 `usbip --daemon`，以匿名管道传递经白名单校验的挂载指令。断管清理会话，认证失败后需手动重新开启外设。
- 底盘功率沿用 `set_power_limit` 与 `chassis_power_limit_watts`。65535 W 为协议最高功率上限（按 65535 W 实值结算，叠加任何增益不得超过 65535 W，不跳过超功率熔断）；单车属性覆写逐字段独立生效且不短路该车其余增益，重置恢复等级上限。
- 本机 MCU 在 `mcu.startHil` 请求 `poseShmVersion: 1`。可用时 `mcu.hilStatus.poseShm` 返回会话名、版本和 `SyncJoints` 顺序。无映射时沿用 `mcu.hilPose`。示波器、功率、击发和自绘事件始终由 WS 驱动。
- SMP1 小端 832 B。64 B 头在 0/4/8/12 存魔数、版本、槽长、关节数，28 存写入起始低 32 位，32 存发布序号 uint64。按奇偶选择两个 384 B 槽，读前后验序。槽内 0/8 为秒和 MCU 微秒，16/20 为席位和标志，24 起为 15 个 float32（位置、xyzw、线速度、角速度、云台 yaw/pitch），88 起为最多 32 个 float64 关节角。

## 5. 共享资产、`assets/manifest.json` 与三层浏览器存储
- 引擎有本地 `assets/` 时直读。缺少资源时，由浏览器从已缓存的数据生成文件表。引擎和原生进程不访问外网获取资产。HTTP 请求带 Bearer 及 `X-SimMaster-Client`（当前主控的 `assetSession`）。
- `POST /v1/assets/plan` 和 `POST /v1/assets/commit` 都接收 `{files:[{path,sha256,size}],localRobotIds?:string[]}`。计划返回 `{missing,local,ready}`，仅对缺失内容调用 `PUT /v1/assets/blobs/{sha256}` 上传二进制文件。按实际字节和 SHA-256 校验，提交完整视图后才通知物理、传感器与渲染。重启命中缓存仍需发布视图。
- `robots/<profileId>/robot.json` v4、`model/`、`physics/` 构成车体。真实运动关节、可选多级世界稳定关节 `worldStabilizedJoints[]`、发射机构几何、装甲、炮口、相机与雷达挂点均归车体。`robot_<profileId>` 分包的 `kind` 为 `robot`，阶段 1，仅依赖 `core`。车体必须能脱离扩展独立加载。
- 可选的 `local/` 保存游戏直控脚本 `controller.js`、单片机配置 `ecu.json` v2、`firmware/*.elf`、`drivers/*.js` 与算法配置。`robot-local:<profileId>` 的 `kind` 为 `robot-local`，阶段 2，仅依赖同 ID 车体，默认加载计划排除该包。`controller.js` 严格留在本机前端物理 Worker 执行，严禁经联机同步或随资产计划上传至 C++ Engine；纯车体 ZIP 缺失 `local/controller.js` 时回退至 `shared/controllers/default_body.js`。板卡的 `firmwarePath` 从车体根算起。`launcher` 执行器映射引用车体几何，五连杆映射须匹配传动名称、镜像和关节。详见[机器人包契约](../robot-package-guide.md)。
- `localRobotIds` 缺省或为空时，传入文件与 ZIP 只含车体。只有本机驾驶且启用单片机仿真的车型可加入此列表（始终排除 `local/controller.js`）。直控、观战、预览和其他玩家的车辆无需向 C++ Engine 传扩展。房间仅同步车型与运动状态，各端自行安装车体，不经联机协议交换 ZIP、直控脚本、板卡配置或固件。
- 自定义包按 `imports/<profileId>.zip` 投递。同名覆盖不改原文件，仅大小写不同的 ID 不可并存。本地树提交空计划会撤销覆盖。量化 GLB 中挂在父节点下的无名网格叶子共用父变换。Meshopt 的虚拟缓冲区必须由内嵌数据供给。
- 所有运行资产由 `scripts/assets/build-assets.mjs` 声明式生成，单文件严格 `≤ 25 MiB`（`26214400` 字节）；`floor-print.png` 永久无损 PNG，`assets/audio/` 原样无损严禁压缩，新增 3D 文件使用 `<= 64` 字符纯 ASCII 短名，严禁打包官方闭源原图；C++ `render` 与 Web 共用同一套压缩 `assets/`。
- 根 `assets/manifest.json` 同时提供 `arenas`、`venues`、`bundles` 和 `files`。`web/_headers` 与本地预览对该清单使用 `Cache-Control: no-cache`。资源记录包含相对路径、字节数、SHA-256、分包与加载阶段（`0..3`），拉取时附加 `?v=<sha8>`。默认生产构建不向 `manifest.json` 与 `materials.json` 注入未并入主链的 905 nm 标定字段（显式 `--nir-calibration` 才启用，见 [mid360-905nm-calibration.md](../rfcs/mid360-905nm-calibration.md)）。
- 资源目录为 `arenas/`、`robots/`、`environments/`、`audio/`、`i18n/`，界面图片由 Vite 打包。场地与机器人主模型为 `physics/mujoco.xml`，7V7 引入 `props.xml`。赛场公共贴图在 `arenas/shared/`，场馆包独立包含其贴图。飞镖检测贴纸随场地分包。`robots/shared/` 中的 `armor-module.glb`、`armor-matrix.png` 和 `rear-led.glb` 由 Web、D3D12/Vulkan、Metal 共享。挂点 `mounts.armor` 声明光窗中心和外法向。点阵图集左上原点，按行排列 1、3、4、7、基地、前哨站，光窗角色依次为机器人 21、基地 22、前哨站 23。
- **三层浏览器持久化架构**（全端统一单路径 `IndexedDB` + 轻量 `localStorage`，无 `CacheStorage` 双轨）：
  1. **永久身份层**（`simmaster-identity`：Ed25519 私钥 + 12 位 UID）：一键清缓存与版本升级硬豁免；
  2. **同步用户偏好层**（`simmaster.prefs.v1`：静音/音量、画质、语言、键位/灵敏度、3D 指示记忆）：同版 F5 须在音频与渲染初始化前 `t=0ms` 同步生效；
  3. **会话与重连恢复层**使用本页 `sessionStorage`。同页刷新时仅凭 `roomCode` 和 `pwdHash` 重新入房，由房主按 UID 恢复席位。关闭重开、复制标签、未知导航和历史返回均回首页。全线零向后兼容：版本更新时清空除当前版本唯一认识的 Ed25519 身份库（`simmaster-identity`）外的一切本地数据（含偏好、会话、资产缓存、崩溃日志及历史旧身份库名），仅保护同版本多标签页并发（`onblocked`）不误删活跃共享库。密钥与房间口令不写入快照。
