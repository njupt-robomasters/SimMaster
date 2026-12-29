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
  - `ch3-control`：可靠有序（`ordered: true`），握手、身份验签、房管、元数据、`RoomEvent`、`SightState`
- **权威收敛与本机慢速隔离**：房主维护全局权威实时时钟与单调 `(authorityEpoch, metaVersion, arenaEpoch)`；未完成握手成员严禁假冒房主或参与选举；各客户端独立驱动本机机器人并上报位姿，本机算力或 MCU 掉速仅放慢本车步进，严禁阻塞或拉慢全场。
- **唯一可写房主**。按已验证名册中的身份计票，获严格多数且持有短租约者方可写入。名册变更需新旧多数确认，退票须有可验证的离房意图或权威移除。离线、超时、不可见均不减票。原房主仅保留候选优先与验签回归权，禁凭静默重建多人房。客机按权威代次过滤 `MatchTick` 与检查点的重复和旧序号。
- **失联与冲突**。信令广播签名权威摘要。冲突立即锁定，全信令不可用满 2 秒亦按离线处理。失权时停发权威，冻结驾驶、开火、裁判时钟与房管操作，仍可查看设置和导出诊断。恢复需有效租约与权威快照。
- 自建 TURN 的长期密钥仅限房主本机。向已验身份的客人定向下发一小时临时凭证并提前续签，客机仅在本次房间的 ICE 配置使用。
- 管理员通过 `UpdateConfig.change_map` 区分主动选图和当前地图上的房规、参数更新。值为假时房主丢弃跨地图迟到的更新。道具指令携带 `PropOverrideCommand.arena_epoch`，接收端比对当前赛场代数。两个字段均为可选，缺失时按原语义处理。

## 3. 渲染抽象层（`IRenderBackend`）
- 定义位置：`web/src/contracts/IRenderBackend.ts`。
- 业务层仅提交纯数据 `RenderFrameState`（赛场/场馆 ID、主/副相机姿态、机器人位姿+关节+`LI01` 10 态灯条+血量/复活比例+贴纸号、场地道具权威状态、弹丸列表、画质/曝光配置、预览自瞄开关）。
- 注册后端槽位：`three-webgpu`（自动回退 `three-webgl2`）、`render-shm`（Electron 本地热切 C++17 `render`/`render.exe` 光追渲染器，preload 零拷贝 SHM + rAF 驱动）、`wgpu-native`（预留）。
- 主画面与自瞄工业相机共用基础场景与画质底座，各自维护独立曝光与成像预设（工业相机跳过艺术泛光与 3D 调试指示器）。

## 4. 本地引擎通信协议（`SimMaster.Engine` WS，默认回环 `127.0.0.1:18740`）
- 协议定义：`web/src/contracts/LocalEngineProtocol.ts` 与 `backend/SimMaster.Engine/Protocol/EngineProtocol.cs` 双端强同步。
- 独立版默认只绑定 `127.0.0.1:18740`，占用时顺延到 18744。桌面内置版用 `--port 0 --session-token <随机 32 字节十六进制>`，凭证和端口只在主窗口 IPC 传递，禁止扫描独立版。
- 本机状态页 `GET /` 与探针 `GET /health`。官网、显式私有来源 `--allow-origin` 和本机页面可带 `X-SimMaster-Client: 1` 请求 `POST /v1/session`。仅有效 Origin 回显 CORS/PNA。浏览器 WS 子协议为 `simmaster` 和 `auth.<token>`，握手 `engine.hello.token` 同源校验。原生工具可用 Bearer。禁止凭证进 URL、日志、持久化或诊断包。
- 仅独立版的本机管理员可经 `POST /v1/lan` 或 `--allow-lan` 开启调试，网卡监听使用独立随机口令。关闭时移除外部监听、断开跨机连接、撤销配对。OpenOCD 与 USB/IP 在已配对来源上转发实际运行的端口。MID-360 定向发送给配对端。无 mDNS 或静态站。跨机明文调试限可信网络。
- 无 WS 和活跃外设连续 30 秒后退出。`--keep-alive` 与内置版常驻。独立目录锁在进程退出时释放。
- **单一操作权租约**：引擎仅允许一个 `ActiveControllerClientId` 写入控制与配置；其余连入客户端处于只读跟随态，可发送 `control.takeover` 原子接管并立即获发完整现场快照，接管期间 MCU/WSL/联机不断开。
- 工业相机压缩流帧二进制协议（Three.js 副相机 / 光追渲染器 → 本地 `SimMaster.Sensors`）：32 字节小端头（magic `0x534D4943` `SMIC`、codec `1=MJPEG/2=H264/3=RGBA/4=BayerRG8`、width、height、timestampNs uint64、seq uint32、payloadLen uint32）+ 负载。
- 外设挂载辅助脚本随运行时仅放一份。Windows 和 Linux 桌面包使用 `resources/runtime/scripts/usbip_attach.py`，独立引擎使用 `runtime/scripts/usbip_attach.py`。

- 本机 MCU 在 `mcu.startHil` 请求 `poseShmVersion: 1`。可用时 `mcu.hilStatus.poseShm` 返回会话名、版本和 `SyncJoints` 顺序。无映射时沿用 `mcu.hilPose`。示波器、功率、击发和自绘事件始终由 WS 驱动。
- SMP1 小端 832 B。64 B 头在 0/4/8/12 存魔数、版本、槽长、关节数，28 存写入起始低 32 位，32 存发布序号 uint64。按奇偶选择两个 384 B 槽，读前后验序。槽内 0/8 为秒和 MCU 微秒，16/20 为席位和标志，24 起为 15 个 float32（位置、xyzw、线速度、角速度、云台 yaw/pitch），88 起为最多 32 个 float64 关节角。

## 5. 共享资产、`assets/manifest.json` 与三层浏览器存储
- 所有运行资产由 `scripts/assets/build-assets.mjs` 声明式生成，单文件严格 `≤ 25 MiB`（`26214400` 字节）；`floor-print.png` 永久无损 PNG，`assets/audio/` 原样无损严禁压缩，新增 3D 文件使用 `<= 64` 字符纯 ASCII 短名，严禁打包官方闭源原图；C++ `render` 与 Web 共用同一套压缩 `assets/`。
- 根 `assets/manifest.json` 同时提供 `arenas`、`venues`、`bundles` 和 `files`。`web/_headers` 与本地预览对该清单使用 `Cache-Control: no-cache`。资源记录包含相对路径、字节数、SHA-256、分包与加载阶段（`0..3`），拉取时附加 `?v=<sha8>`。材质清单 `materials.json` 保留可选 `nir905` 与 `floor-nir905.png` 槽位。
- 七目录为 `arenas/`、`robots/`、`environments/`、`textures/`、`audio/`、`images/`、`i18n/`。场地与机器人主模型为 `physics/mujoco.xml`，7V7 引入 `props.xml`，自定义车按 `robot.json` 中声明的相对路径加载。场馆和各赛场共用 `textures/`。赛场专属贴纸随场地分包，车号贴纸位于 `images/stickers/`。
- **三层浏览器持久化架构**（全端统一单路径 `IndexedDB` + 轻量 `localStorage`，无 `CacheStorage` 双轨）：
  1. **永久身份层**（`simmaster-identity`：Ed25519 私钥 + 12 位 UID）：一键清缓存与版本升级硬豁免；
  2. **同步用户偏好层**（`simmaster.prefs.v1`：静音/音量、画质、语言、键位/灵敏度、3D 指示记忆）：同版 F5 须在音频与渲染初始化前 `t=0ms` 同步生效；
  3. **会话与重连恢复层**（Tab 级 `sessionStorage` 优先 + 跨重开 `localStorage` 持久化）：记录最后页面、最后联机房间与最后登录的机器人席位（仅用户**主动**退房或返回主菜单时清除房间记录，刷新或关闭重开自动衔接回房与恢复席位并防多标签页抢房冲突；软件版本更新则静默清理不兼容旧态并回到主菜单，无阻塞弹窗）。
