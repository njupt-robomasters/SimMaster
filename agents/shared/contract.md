# SimMaster-Web 跨模块硬契约 · v1.0

## 1. 坐标系、单位与 2027 官方 ID
- **世界坐标系（唯一逻辑真源）**：右手坐标系 **Z-up**，SI 国际单位（`m / rad / s / N·m`）。
  - 原点 `(0, 0, 0)`：小地图左下角（红方左下角）地面；`+X` 红→蓝（RMUC 7V7 为 `0~28 m`），`+Y` 正北（`0~15 m`），`+Z` 向上。
  - 协议与逻辑层四元数一律 **`(x, y, z, w)`**。
  - **渲染边界唯一变换**：Three.js 内部使用右手 Y-up，仅在 `ThreeJsRenderBackend` 入口边界做 Z-up → Y-up 变换 `(x, y, z)_mj -> (x, z, -y)_three` 及对应四元数/旋转矩阵映射，严禁将 Y-up 坐标泄漏回物理、裁判或网络层。
- **2027 官方实体 ID**：
  - 红方：`1` 英雄/重装、`3/4` 步兵、`6` 空中、`7` 哨兵、`8` 飞镖、`9` 雷达、`10` 基地、`11` 前哨
  - 蓝方：`101` 英雄/重装、`103/104` 步兵、`106` 空中、`107` 哨兵、`108` 飞镖、`109` 雷达、`110` 基地、`111` 前哨
  - 动态道具：矿石 `2001~2099`、兑矿站 `2101~2104`

## 2. 联机协议与通道分工（`proto/*.proto`，版本 `0.13.0`）
- 沿用 5 份 Proto3 源文件（`common/room/match/combat/envelope.proto`），握手强校验 `app_version == "0.13.0"`。
- 4 条 WebRTC DataChannel（与 LiteNetLib 4 通道 1:1 映射）：
  - `ch0-pose`：不可靠无序（`ordered: false, maxRetransmits: 0`），30 Hz 位姿 + 10 Hz 关节
  - `ch1-state`：不可靠无序（`ordered: false, maxRetransmits: 0`），裁判 `MatchTick` / Ping / `RestingShots`
  - `ch2-combat`：可靠无序（`ordered: false`），`FireShot` / `HitReport`
  - `ch3-control`：可靠有序（`ordered: true`），握手、身份验签、房管、元数据、`RoomEvent`、`SightState`
- **本机慢速隔离**：房主维护全局权威实时时钟，各客户端独立驱动本机机器人并上报位姿；本机算力或 MCU 掉速时仅本车步进变慢，严禁阻塞或拉慢房主或其他机器人。

## 3. 渲染抽象层（`IRenderBackend`）
- 定义位置：`web/src/contracts/IRenderBackend.ts`。
- 业务层仅提交纯数据 `RenderFrameState`（赛场/场馆 ID、主/副相机姿态、机器人位姿+关节+`LI01` 10 态灯条+血量/复活比例+贴纸号、场地道具状态、弹丸列表、画质/曝光配置、预览自瞄开关）。
- 三种注册后端槽位：`three-webgpu`（自动回退 `three-webgl2`）、`simrender-shm`（Electron 本地热切）、`wgpu-native`（预留）。
- 主画面与自瞄工业相机共用基础场景与画质底座，各自维护独立曝光与成像预设；支持一键切换主视口预览自瞄工业相机画面。

## 4. 本地引擎通信协议（`SimMaster.Engine` WS，默认 `127.0.0.1:18740`）
- 协议定义：`web/src/contracts/LocalEngineProtocol.ts` 与 `backend/SimMaster.Engine/Protocol/EngineProtocol.cs` 双端强同步。
- 握手携带 `clientId`、`clientKind`（`browser` / `electron`）与可选 `token`；支持 `Access-Control-Allow-Private-Network: true`。
- **单一操作权租约**：引擎仅允许一个 `ActiveControllerClientId` 写入控制与配置；其余连入客户端处于只读跟随态，可发送 `control.takeover` 原子接管并立即获发完整现场快照，接管期间 MCU/WSL/联机不断开。
- 工业相机压缩流帧二进制协议（Three.js 副相机 → 本地 `SimMaster.Sensors`）：32 字节小端头（magic `0x534D4943` `SMIC`、codec `1=MJPEG/2=H264/3=RGBA`、width、height、timestampNs uint64、seq uint32、payloadLen uint32）+ 负载。

## 5. 共享资产与 `asset-manifest.json`
- 所有运行资产由 `scripts/assets/build-assets.mjs` 声明式生成，单文件严格 `< 25 MiB`（`26214400` 字节）。
- `asset-manifest.json` 响应头强制 `Cache-Control: no-cache`，包含每个文件的相对路径、精确字节数、SHA-256、所属分包与加载阶段（`0..3`）。
- 材质清单 `materials.json` 保留可选 `nir905` 字段与场地 `floor-nir905.png` 查表槽位，不破坏向后兼容。
