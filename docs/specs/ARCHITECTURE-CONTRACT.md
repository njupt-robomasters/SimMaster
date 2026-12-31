# SimMaster 跨模块硬契约 · v1.1

## 1. 坐标系、单位与 2027 官方 ID
- **世界坐标系（唯一逻辑真源）**：右手坐标系 **Z-up**，SI 国际单位（`m / rad / s / N·m`）。
  - 原点 `(0, 0, 0)`：小地图左下角（红方左下角）地面；`+X` 红→蓝（RMUC 7V7 为 `0~28 m`），`+Y` 正北（`0~15 m`），`+Z` 向上。
  - 协议与逻辑层四元数一律 **`(x, y, z, w)`**。
  - **渲染边界唯一变换**：Three.js 内部使用右手 Y-up，仅在 `ThreeJsRenderBackend` 入口边界做 Z-up → Y-up 变换 `(x, y, z)_mj -> (x, z, -y)_three` 及对应四元数/旋转矩阵映射，严禁将 Y-up 坐标泄漏回物理、裁判或网络层。
- **2027 官方实体 ID**：
  - 红方：`1` 重装、`3/4` 步兵、`6` 空中、`7` 哨兵、`8` 飞镖、`9` 雷达、`10` 基地、`11` 前哨、`12` 能量机关
  - 蓝方：`101` 重装、`103/104` 步兵、`106` 空中、`107` 哨兵、`108` 飞镖、`109` 雷达、`110` 基地、`111` 前哨、`112` 能量机关
  - 动态道具：矿石 `2001~2099`、兑矿站 `2101~2104`

## 2. 联机协议与通道分工（`proto/*.proto`，版本 `0.13.0`）
- 沿用 5 份 Proto3 源文件（`common/room/match/combat/envelope.proto`），握手强校验 `app_version == "0.13.0"`；展示版本号与联机协议版本解耦。
- MQTT 大厅使用 `simmaster/v1/lobby/rooms/<roomId>` 和 `simmaster/v1/lobby/query`，房间条目携带 `protocolVersion`。跨版本可见并提示升级。信令使用 `simmaster/v1/sig/<roomHash>/presence` 与同级 `peer/<peerId>`，哈希取 UTF-8 编码的 `simmaster-v1:<六位房间号>:<密码或空串>` 完整 SHA-256 小写十六进制。
- 房间信令统一用纯 JS XChaCha20-Poly1305。密钥为 `SHA-256(UTF8(JSON.stringify(["simmaster:signal:aead:v1", roomCode.trim(), password])))`，与路由摘要分域。AAD 为逻辑话题 `presence` 或 `peer/<peerId>` 的 UTF-8 字节。线上负载为 `base64(24 字节随机 nonce || 密文 || 标签)`，明文为 `[timestampMs, innerJson]` 的 UTF-8 JSON。仅接收时差不超过 120 秒的认证包，按 `(from, id)` 跨适配器去重。无密码公开房的房号可见，需保密的房间应设置强密码。
- MQTT / Nostr 传递同一信令，WebRTC 采用 Perfect Negotiation 与 Trickle ICE，同网通过 `host` 候选直连。禁用 mDNS 和内嵌局域网 Web 服。仅同步 `cone`、`symmetric` 或 `unknown` 及计数，探测地址留在本机。
- 4 条 WebRTC DataChannel：
  - `ch0-pose`：不可靠无序（`ordered: false, maxRetransmits: 0`），30 Hz 位姿 + 10 Hz 关节
  - `ch1-state`：不可靠无序（`ordered: false, maxRetransmits: 0`），裁判 `MatchTick` / Ping / `RestingShots`
  - `ch2-combat`：可靠无序（`ordered: false`），`FireShot` / `HitReport`
  - `ch3-control`：可靠有序（`ordered: true`），握手、身份验签、房管、元数据、`RoomEvent`、`SightState`、在线成员口令轮换。口令由房主逐成员加密传递，房间元数据只带锁定状态
- **权威收敛与本机慢速隔离**：房主维护全局权威实时时钟与单调 `(authorityEpoch, metaVersion, arenaEpoch)`；未完成握手成员严禁假冒房主或参与选举；各客户端独立驱动本机机器人并上报位姿，本机算力或 MCU 掉速仅放慢本车步进，严禁阻塞或拉慢全场。
- **唯一可写房主**。按已验证名册中的身份计票，获严格多数且持有短租约者方可写入。名册变更需新旧多数确认，退票须有可验证的离房意图或权威移除。离线、超时、不可见均不减票。原房主仅保留候选优先与验签回归权，禁凭静默重建多人房。客机按权威代次过滤 `MatchTick` 与检查点的重复和旧序号。
- **失联与冲突**。信令广播签名权威摘要。冲突立即锁定，全信令不可用满 2 秒亦按离线处理。失权时停发权威，冻结驾驶、开火、裁判时钟与房管操作，仍可查看设置和导出诊断。恢复需有效租约与权威快照。
- 自建 TURN 的长期密钥仅限房主本机。向已验身份的客人定向下发一小时临时凭证并提前续签，客机仅在本次房间的 ICE 配置使用。
- 管理员通过 `UpdateConfig.change_map` 区分主动选图和当前地图上的房规、参数更新。值为假时房主丢弃跨地图迟到的更新。道具指令携带 `PropOverrideCommand.arena_epoch`，接收端比对当前赛场代数。两个字段均为可选，缺失时按原语义处理。

## 3. 渲染抽象层（`IRenderBackend`）
- 定义位置：`web/src/contracts/IRenderBackend.ts`。
- 业务层仅提交纯数据 `RenderFrameState`（赛场/场馆 ID、主/副相机姿态、机器人位姿+关节+`LI01` 10 态灯条+血量/复活比例+点阵车号 `armorNumber`、场地道具权威状态、弹丸列表、画质/曝光配置、预览自瞄开关）。
- 注册后端槽位：`three-webgpu`（自动回退 `three-webgl2`）、`render-shm`（浏览器和桌面均可热切原生光追渲染器，Web 经本地 WS 接收 SMVC H.264/HEVC 并用 WebCodecs 直绘，硬件能力不足时回退 BGRA8，Electron 通过 preload 读 SMFB，两端以 rAF 展示）、`wgpu-native`（预留）。
- 机器人材质由资产绑定，Render Protocol v2 不传玩家材质覆盖。光追细节仅供原生后端。
- 主画面与自瞄工业相机共用基础场景与画质底座，各自维护独立曝光与成像预设（工业相机跳过艺术泛光与 3D 调试指示器）。

## 4. 本地引擎通信协议（`SimMaster.Engine` WS，默认回环 `127.0.0.1:18740`）
- 协议定义：`web/src/contracts/LocalEngineProtocol.ts` 与 `backend/engine/server/session.cpp` 双端强同步。
- 独立版默认只绑定 `127.0.0.1:18740`，占用时顺延到 18744。桌面内置版用 `--port 0 --session-token <随机 32 字节十六进制>`，凭证和端口只在主窗口 IPC 传递，禁止扫描独立版。
- 本机状态页 `GET /` 与探针 `GET /health`。`https://simmaster.app`、`https://preview.simmaster.app`、`https://canary.simmaster.app`、`https://simmaster.pages.dev` 及 `.simmaster.pages.dev` 所有默认 HTTPS 端口子域名、显式私有来源 `--allow-origin` 和本机页面可带 `X-SimMaster-Client: 1` 请求 `POST /v1/session`。仅有效 Origin 回显 CORS/PNA。浏览器 WS 子协议为 `simmaster` 和 `auth.<token>`，握手 `engine.hello.token` 同源校验。打包的 Electron 仅在私有端点允许精确的 `file://` 或 `null` 来源，仍须验证凭证。原生工具可用 Bearer。禁止凭证进 URL、日志、持久化或诊断包。
- 独立版由本机主控经 `POST /v1/lan` 或操作者经 `--allow-lan` 开启调试。网卡监听使用独立随机口令，只有本机主控能读取口令，本机跟随者仍能紧急关闭。关闭时移除外部监听、断开跨机连接、撤销配对。OpenOCD 与 USB/IP 在已配对来源上转发实际运行的端口。MID-360 定向发送给配对端。无 mDNS 或静态站。跨机明文调试限可信网络。
- 无 WS 和活跃外设连续 30 秒后退出。测试可用 `--idle-timeout-ms` 缩短期限。`--ephemeral-sensors` 令 USB/IP 和雷达使用回环随机端口并保留本机挂载，显式开启配对也只开第二个回环随机端口。`--loopback-only` 另外关闭自动挂载与 LAN。`--keep-alive` 与内置版常驻。独立目录锁在进程退出时释放。
- **单一操作权租约**：引擎仅允许一个 `ActiveControllerClientId` 写入控制与配置；其余连入客户端处于只读跟随态，可发送 `control.takeover` 原子接管并立即获发完整现场快照，接管期间 MCU/WSL/联机不断开。
- `engine.welcome` 含 `hostMode`、`engineApiVersion`、`assetsLocal`、`assetsOverridden` 与连接级 `assetSession`。接管后重新确认资产选择。原生会话经 [Render Protocol v2](../../proto/render-v2.md) 的 `/render` 建立，仅回显 `simmaster-render-v2`。原生进程仅接收场景与相机数据，HUD 由前端绘制。
- 未启用原生渲染时，Three.js 副相机发送 `SMIC`。32 字节小端头包含 magic `0x534D4943`、codec `1=MJPEG/3=RGBA/4=BayerRG8`、width、height、timestampNs uint64、seq uint32、payloadLen uint32。编码 2 保留。
- 原生渲染的副相机使用会话专属 SHM，独立节拍读取最新 1 kHz 位姿，不重发旧采样。主副共用场地、道具、阴影、反射、光追与画质。曝光、外参、FOV、泛光和调试层可独立。仅 `cameraLiveSettings.streaming === true` 时采集。
- `cameraLatencyMs` 和 `imuLatencyMs` 以同一单调时钟从采样计至 USB/IP 发送完成，取最近一秒有效样本均值。`imageImuDeltaMs` 为图像均值减串口均值。缺测返回 `null`。
- MID-360 由 C++ 独立线程使用 MuJoCo 场地与动态位姿采样，10 Hz 点云与 200 Hz IMU 经 UDP 发送，保留外部 `SMLD` 输入。
- 平台名为 `windows-x64`、`linux-x64`、`macos-arm64`。`tools/<tool>/<platform>/` 与 `build/<module>/<platform>/` 隔离。`build/engine/<platform>/engine/` 直接成包并原样嵌入桌面资源根。辅助脚本仅位于引擎相对路径 `runtime/scripts/usbip_attach.py`。
- 独立引擎和桌面端各自使用可执行文件同级 `user_data/`。Electron 启动前将用户数据、会话、日志与缓存定位到此目录。macOS 使用 `.app` 外部同级，遇只读目录按发布版本落到 `~/Library/Application Support/SimMaster/<version>/`。`--config-dir` 可覆盖。

- 本机 MCU 在 `mcu.startHil` 请求 `poseShmVersion: 1`。可用时 `mcu.hilStatus.poseShm` 返回会话名、版本和 `SyncJoints` 顺序。无映射时沿用 `mcu.hilPose`。示波器、功率、击发和自绘事件始终由 WS 驱动。
- SMP1 小端 832 B。64 B 头在 0/4/8/12 存魔数、版本、槽长、关节数，28 存写入起始低 32 位，32 存发布序号 uint64。按奇偶选择两个 384 B 槽，读前后验序。槽内 0/8 为秒和 MCU 微秒，16/20 为席位和标志，24 起为 15 个 float32（位置、xyzw、线速度、角速度、云台 yaw/pitch），88 起为最多 32 个 float64 关节角。

## 5. 共享资产、`assets/manifest.json` 与三层浏览器存储
- 引擎有本地 `assets/` 时直读。缺少资源时，由浏览器从已缓存的数据生成文件表。引擎和原生进程不访问外网获取资产。HTTP 请求带 Bearer 及 `X-SimMaster-Client`（当前主控的 `assetSession`）。
- `POST /v1/assets/plan` 和 `POST /v1/assets/commit` 都接收 `{files:[{path,sha256,size}]}`。计划返回 `{missing,local,ready}`，仅对缺失内容调用 `PUT /v1/assets/blobs/{sha256}` 上传二进制文件。按实际字节和 SHA-256 校验，提交完整视图后才通知物理、传感器与渲染。重启命中缓存仍需发布视图。
- 自定义包按 `imports/<profileId>.zip` 投递。同名覆盖不改原文件，仅大小写不同的 ID 不可并存。本地树提交空计划会撤销覆盖。量化 GLB 中挂在父节点下的无名网格叶子共用父变换。Meshopt 的虚拟缓冲区必须由内嵌数据供给。
- 所有运行资产由 `scripts/assets/build-assets.mjs` 声明式生成，单文件严格 `≤ 25 MiB`（`26214400` 字节）；`floor-print.png` 永久无损 PNG，`assets/audio/` 原样无损严禁压缩，新增 3D 文件使用 `<= 64` 字符纯 ASCII 短名，严禁打包官方闭源原图；C++ `render` 与 Web 共用同一套压缩 `assets/`。
- 根 `assets/manifest.json` 同时提供 `arenas`、`venues`、`bundles` 和 `files`。`web/_headers` 与本地预览对该清单使用 `Cache-Control: no-cache`。资源记录包含相对路径、字节数、SHA-256、分包与加载阶段（`0..3`），拉取时附加 `?v=<sha8>`。材质清单 `materials.json` 保留可选 `nir905` 与 `floor-nir905.png` 槽位。
- 七目录为 `arenas/`、`robots/`、`environments/`、`textures/`、`audio/`、`images/`、`i18n/`。场地与机器人主模型为 `physics/mujoco.xml`，7V7 引入 `props.xml`，自定义车按 `robot.json` 中声明的相对路径加载。场馆和各赛场共用 `textures/`。飞镖检测贴纸随场地分包。`textures/armor-module.glb` 与线性无损 `textures/armor-matrix.png` 由 Web、D3D12/Vulkan、Metal 共享。挂点 `mounts.armor` 声明光窗中心和外法向。点阵图集左上原点，按行排列 1、3、4、7、基地、前哨站，光窗角色依次为机器人 21、基地 22、前哨站 23。
- **三层浏览器持久化架构**（全端统一单路径 `IndexedDB` + 轻量 `localStorage`，无 `CacheStorage` 双轨）：
  1. **永久身份层**（`simmaster-identity`：Ed25519 私钥 + 12 位 UID）：一键清缓存与版本升级硬豁免；
  2. **同步用户偏好层**（`simmaster.prefs.v1`：静音/音量、画质、语言、键位/灵敏度、3D 指示记忆）：同版 F5 须在音频与渲染初始化前 `t=0ms` 同步生效；
  3. **会话与重连恢复层**（仅主标签页的 `sessionStorage`）：仅明确的同页刷新可恢复页面、房间与席位。关闭重开、复制标签、未知导航和历史返回均回首页。更新后清理不兼容旧态，保留身份、偏好和版本戳。密钥与房间口令不写入快照。
