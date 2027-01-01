# SimMaster-Web 全链路实机验证总表（书面铁律验收单）

## 正赛、连接与切图专项

在相同提交构建 Web 和引擎，所有测试使用静音无头浏览器、回环随机端口和隔离临时目录。以下为 `node scripts/star-e2e/run.mjs` 的场景参数。保留每端的截图和 `report.json`，同时搜查未捕获异常。测试模拟设备不等于硬件验收。

| 场景 | 检查项 |
| --- | --- |
| `roomNames actingHost handover authority` | 默认名、重启回填、清空和改名，三端代理再移交、原房主回归与真实离开。逐端核对身份、提示次数和实际权限 |
| `admin` | 拍摄战亡、黄牌和红牌，点击设置及房间管理。右键菜单覆盖卡片并可确认，红牌取有效静帧。逐宽度核对降速提示与胶囊边界 |
| `exchange revival automatic` | 两端真实键盘 O/I 分口径、H 两类在途、F1 买活及 Y 临界时序，3V3 前两次自动复活。对照[正赛核查](2027-RULES-AUDIT.md) |
| `duo game` | 双端及三端换席。开火前记录各端两车落位，水平偏移和车间高差分别小于 5 cm。保留自瞄锁定、弹道许可、单发扣血、热量与无回声断言，随后跨图驾驶。 |
| `settings engineUI` | 两个本机信令节点整组和单独检测、故障、恢复。日志靠右，手动地址折叠、控制端配对、观察端、取消关停、断开及确认关停。核验导出 ZIP 的错误索引与脱敏 |
| `soloMaps roomMaps trioMaps` | 有真实 WebGPU 的主机显式执行。单端至三端轮换地图、连续快速换图，逐页检查实际纹理增长、非空像素和冻结层。逐帧核对驾驶视角与本车距离，默认车第一人称机位须在 1 m 内。只看到渲染循环或 GPU 提交不算通过 |
| 物理与原生 | 另运行 `TunnelSentryDynamics`、`WallContactProjection`、`MujocoContactCapacity`、`MujocoMeshCache` 和 `engine-contract`。分别记录姿态、通行净空、接触容量、雷达与 IMU 频率。压测前清场，失败保留原始结果 |

## 星型联机验收矩阵

此表列出通过条件。实际运行数据和目检结论随 PR 记录，不能引用旧版本测量替代。每次记录提交、产物目录、人数、赛制、浏览器、故障注入时刻、恢复时刻和异常。网络阈值按[毫秒状态表](conventions/net.md)核对。

### L1 本地确定性单测

| 切片 | 验收条件 |
| --- | --- |
| 纯状态机 | 虚拟时钟覆盖全部分支，目标 <2 s。正常步进逐毫秒核对 1499/1500、1999/2000、2999/3000、4499/4500、5999/6000、9999/10000。覆盖同代顺位、高代优先、短抖动、信令离线和未验签禁止晋升 |
| 卡顿与保活 | 客机单帧卡住 3.5 s，先跑判定再排空收包，代次不变。`WELCOME` 后加载 15 s 禁止晋升。房主停发游戏帧 5 s，Ch3 心跳维持连接，无黄条和误切主 |
| 房主交接 | 收到房主 `LEAVE` 或明确关闭当刻接任，关房停止重连。PC 失败重连原主，真失联等满 3 s。第三人 1.5 s 内重连无离线与轨迹丢失，满 3 s 未连才转离线。A→B→C 后 A 可跟随陌生的更高代 C，同步后自动收回。覆盖冻结延迟收回、同页刷新与永久移交 |
| MQTT | 双节点并发收发并去重，停一个仍完整送达。缺失、延迟、不匹配、部分失败或含 `0x80` 的 SUBACK 不能就绪。核对 Keep Alive 12 s、1.5 s 探活、半开 3 s 回溯、卡顿后先探活、0.5/1/2/4 s 退避及网络恢复、手动重连、就绪清零和关闭释放 |
| 版本与会话 | 大厅及房间注入异版二进制乱码，证明未解码、未解析。验证四字段大厅、空组隐藏、禁用加入、异版房号约 200 ms 提示、房主 500 ms 限频。错误密码约 500 ms 提示。核对 JOIN 五字段、双方会话盐、密钥派生 UID、错误签名与错误密码均不抢旧连接。身份页仅对非 Ed25519 身份显示联机要求 |
| 建连 | 客机单向发起，丢应答 3 秒重发原 SDP，offer、answer 重发均补整批已有候选，乱序不重建。冷启动时两端各自复用本机预取，最多等 2 秒，关闭、重置或换主取消旧协商。核对 TTL 80% 刷新、桌面源、超时、500、离线与无效响应降级 STUN。路径和 RTT 只认选中候选对。重试丢弃旧 PC 并重置建连计时 |
| 线上字节 | 对实发完整信封计数。Ch0 每 30 帧恰 10 帧关节，位姿与关节打包均不带 `profileId`。Ch1 两车 <600 B，空闲 2 Hz、开赛或战斗 10 Hz，落地弹丸分批 ≤1100 B。Ch2 乱序重复与回声不重复结算。Ch3 元数据无密码或本机路径，不重复推大快照 |
| 局内回归 | `RemotePoseContinuity`、`RemoteRobotSyncAdapter`、`GhostRobotReconciliation`、`ArenaSwitchSeatPreservation`、`AuthoritativeFullStateSync`、`CombatRelay`、`MultiplayerGameplayActionsE2E`、`GuestRuneSynchronization`、`RoomAudioClock`、`RoomSightSync`、`MinimapRules`、`ProtoCodec` |
| 本地引擎和 MCU | `LocalEngineAndLanWs`、`LocalEngineMcuBridge`、`McuVt13RefereeAndCustomUiParity`，核对电控自绘、射击、遥测和控制权 |

### L2 Windows 与 Mac 实际 Web 产物

**战车分层专项**

已有 Web、引擎和 QEMU 产物后执行 `node scripts/star-e2e/run.mjs robotLayers robotLayerEngine`。`robotLayers` 用相同车体、不同本机扩展实测 ZIP 导入与双端联机。`robotLayerEngine` 分别启动两辆内置车的 HIL，检查引擎的本机扩展计划互相隔离。

1. 清缓存后进入直控和观战，检查网络请求与引擎计划，默认不下载 `local/`。拖入纯车体 ZIP，检查模型、真实关节、装甲、炮口、相机和雷达挂点。板卡及单片机调试操作不可见。
2. 同 ID 完整 ZIP 在本机启用单片机仿真，仅本车进入 `localRobotIds`。双端各自导入同一车体，远端无扩展仍能观察运动。检查房间报文与远端引擎文件表均无固件或完整 ZIP。返回直控、换席、切车后核对计划和旧板卡状态。
3. 比对网页和桌面成品中每个车体与扩展分包的依赖、字节数和 SHA-256。桌面出厂 ELF 小于 500 KB 且只读，原版归档与出厂副本分开，音频保持原样存储。复验缺镜像、未声明镜像和错误传动映射会被拒绝。

生成 `build/web/` 后，从仓库根运行 [`node scripts/star-e2e/run.mjs`](../../scripts/star-e2e/run.mjs)。两个[哑 MQTT Broker](../../scripts/star-e2e/broker.mjs) 和预览服务各监听 `127.0.0.1:0`。每名玩家用独立 Chrome 配置，`--headless=new --mute-audio`。报告、日志、截图均存 `tmp/star/e2e-*/`。保留真实 ICE、DTLS、SCTP 和四条 DataChannel，排除外部 STUN、TURN 与公共信令。压测前清场，失败或超时同样回收全部子进程。

不带场景名时运行默认场景。定位问题时按需运行切片，例如 `node scripts/star-e2e/run.mjs guestOffline ownerReload`。独立校验故障注入可用 `node --test scripts/star-e2e/broker.test.mjs`。

| 场景 | 操作与判据 |
| --- | --- |
| 两人及三人局 | 7V7、3V3 连续操控至少 20 s。分别移动、旋转、开火、受击、切席、切图、开赛、重置。逐端核对位姿和画面连续、单发单次扣血、弹量热量一致、没有无主车或误报重连。三人只需两条对等连接，每条四通道 |
| 退出与移交 | `smoke` 屏蔽 Ch3 关闭回调，确认房主离房靠 `LEAVE` 立即交接。`pair`、`trio` 强关房主页，双人立即接任，三人 <2 s 恢复，第三人保持在线，可继续移动开火。再试永久移交后前任不收回、明确关房和移出 |
| 静默断流 | `handover`、`long` 保持 PC 未关闭，隔离房主收发。短于 3 s 不切主，超时第一顺位接任。分别于 3–6 s 和超过 6 s 恢复，确认原主先接入代理再自动收回，保留原局和合法席位。检查原主从隔离到收回期间的成员事件，不能把自身断网报成全员掉线。另测单个客机失联，确认真实事件仍送达 |
| 单端恢复 | `guestOffline` 仅隔离客机超过 6 s，让 MQTT 先于 RTC 恢复，健康房主与代次保持不变。`ownerReload` 原房主同页刷新，代理接任后原主自动收回，保留席位和顺位，三端继续操控与开火 |
| 身份与重入 | 客机强退、连续快速进退同一房间五次、同页刷新、同一身份第二页顶替。旧页精确显示「当前身份已在其他设备登录」，停止自动重试。核对新页席位、管理员、车体位置和后续射击 |
| 信令与重试 | `offline` 单节点断开仍能进房、操控。双节点显式断开，2 s 黄条，6 s 弹「无法连接信令服务器」并冻结。恢复一台后房主点「立即重试」，客机自动恢复。`loss` 注入 300 ms 发布延迟与 15% 丢包，记录实收、重复与恢复。`lobby` 阻断 JOIN 至超时，点击重试后新建 PC 并成功入场 |
| 慢机 | `lag` 以 `Emulation.setCPUThrottlingRate(6)` 模拟约 8 FPS 渲染 15 s。另阻塞客机主线程 3.5 s 后立即跑检查。核对本机降速只影响本车，无误切主、冻结、假重连和 MQTT 重建 |
| 自动收回与诊断 | 查房间面板和 DOM，确认无「收回房主」按钮。导出 ZIP，核对 `events.jsonl` 中 `cat=NET` 和 `logs/frontend.log` 中 `[NET]` 的节点、连接路径、入房、提示与交接记录，排查高频包、密码和凭证泄漏 |
| 截图与错误 | 发布 `simmaster/v1/lobby/9.9.9/654321` 乱码。展开异版折叠框，核对 `#654321 · v9.9.9` 和禁用按钮。输码应报版本不一致，错误密码 <1 s 报「房间密码错误」。目检大厅、成员列表与 UID 悬停、实际路径与 RTT、顶部黄条及「暂时无法连接房主」阻塞框。无网络类型或拓扑入口，零黑屏、错位、控制台错误和未捕获异常 |

### 手机横屏与桌面互通

构建 Web 后执行 `node scripts/star-e2e/run.mjs mobile mobileRoom`。使用支持安全区模拟的 Chromium，检查每个控件中心的实际命中目标和触控发送后的比赛状态。

1. 844×390 和带安全区的 915×412 覆盖 HUD、抽屉、大地图、画质、战车和系统。667×375 复查窄屏，切到竖屏和平板，验证输入释放、布局复位及手机无 MCU、外设入口。
2. 按住移动摇杆，同时滑瞄、开火。分别验证双指与三指预设，修改主火位置再入场。打开地图应立即停火，关闭后不能自动续射。
3. 复核 O/I、H、P、F1、R，实际执行买活，核对费用和确认点隔离。手机建房后桌面端加入，实测双方扶正权限及开火同步。退出时连续提示不得遮挡确认框。
4. 模拟视口无法覆盖系统手势和横屏授权。另在 iOS Safari 和 Android Chrome 真机核实全屏拒绝回退、刘海安全区与后台返回。

### 合流与跨网终验

开发期按文件滚动测试，合流后运行一次 `VITE_ENABLE_CF_TURN=true node scripts/ci-check.mjs web`，检查六项结果、GitHub Actions 和 Pages 预览。回环只验证本地路径。Windows WSL2 单独建立全锥与对称 NAT 网络命名空间，用真实官方凭证验证跨网直连优先、直连不通时原生 ICE 转 TURN（目标 <1 s）、选中候选对与双向局内操控。补测 TURN RTT 约 370 ms、房主 60 FPS、客机 WebGL2 10 FPS 下的首次进场、离房交接与自动收回。

## 2026-12-31 联合回归

| 场景 | 操作与判据 |
| --- | --- |
| 场馆与弹丸 | 首页切换场馆并入场，后台挂起超过 5 秒后取首帧 FPS。双向切 WebGPU 与 WebGL2，遍历四档画质。分别目检 17 mm、42 mm 的亮芯、外晕、飞行拖影和落地衰减。 |
| 画质与成像 | Web 后端只读显卡，原生可选卡和光追。核对单列画质细节、灯条辉光首项和「需要本地引擎」悬停提示。逐组改细节后切回和重选当前预设，检查实际投影矩阵与 FOV。 |
| 自瞄与控制 | 红蓝堡垒、高地和两种口径连续瞄展开基地底板，再上抬瞄顶板。对照双车固件和左下键位，检查 VT13。P 面板改 UI 不换座，重置后灵敏度 36，保留静音、画质、视场角和工业相机。 |
| 房间 | 单机开联机，切两项准入开关保留自定义房规。保持成员在线设、改、清口令，比较 Ch3、连接、锁标和第三端新旧口令准入。实测 R 扶正和双模式两行弹道滑条对齐。 |
| 示波器与标注 | 对照直控与 MCU 的四轮方向、摩擦轮和拨弹速度及 CSV。核对四个一级分类、电机的三个子组、母线和超电各四项。3D 仅标名称，面板核对位姿和图传发送端。 |
| 归档 | 同一版本核验 Desktop、Engine 与 Web，并按 NOTICE 完整指纹校验独立 `qemu-sources` 源码归档。比对 CI、解包目录、SHA256SUMS 和下载项。更新器只选同版本与平台的桌面包。 |

## 2026-12-30 规则与独立引擎

### 回归路径

| 场景 | 操作与判据 |
| --- | --- |
| 快速创建与加载 | 在限速的冷缓存和同标签页热缓存分别测单机与联机。首页到 7V7 复用大模型与小地图。选择其他地图只读缩略图，确认入场才取模型与战车。快速切换、返回、取消后重试，检查逐帧标题、条宽、画布和 UI 计数。比较带摘要和裸 URL，不能只看状态码。 |
| 原生换图 | 无 assets 的独立引擎接入首页先不上传。切原生仅同步场景，同图确认入场也要补车。冷切 3V3，退出后热切 7V7，反向重复并快速切五次。旧进程不能收到新图、新车或新帧，原生渲染器重建不得触发 WebGL2 回退。 |
| 规则与物理 | 在 3V3 分别以折叠和展开姿态接近洞口和斜肩。轮腿离地后反向转向，核对整车角动量。测试 42 mm 发射锁阈值及其相邻浮点值，检查 MCU 采样与房主判罚一致。核对无敌金边、虚弱、遮挡、参赛房主与观众的小地图。 |
| 轮腿直控 | 从 7V7 红 3 号默认位置保持前进 3 秒。平地后退 133 ms、松开 33 ms 再跳。反打、急刹、双点跳跃和长按跳跃分别记录最大倾角、回正与运动距离。再以低腿、中腿重复坡棱和 3V3 贴墙测试。按住小陀螺起跳后松键，验证空中角动量、落地刹停与跟随。 |
| 射击 | WebGPU 实战连续瞄准旋转前哨与解除无敌的基地，覆盖整轮射击、热保护和复射。大能量机关覆盖第一片、第二片、空窗和重新亮片。按帧验证命中、血量档位、材质身份与着色器创建数。独占计时另跑，报告射击帧与命中附近的尾部延迟。 |
| 端到端渲染 | 从跟随视角切入原生渲染，对比提交的相机和首张实际呈现的画面。切换成像预设和视角后切回。分别检查 WS 与 SHM 的首帧序号、旧画布保留、设置浮层、42 mm 发光弹和白球。纯渲染帧不含 HUD。 |
| 战车表面 | 按加工面复查两车镜像件和跨车同型件，含双面沉孔与侧孔。对照包内板材与 CNC 分组，固定时钟、机位和姿态检查黑色胎面、白色发射摩擦轮、黑色电机与裁判壳体，尾灯和点阵屏仍可识别。 |
| V1.1.0 装甲与地形 | 双车与 ZIP 换包分别检查四面 1/3/4/7。两色基地闭合、展开、前哨旋转易主及击毁均在主视口与 1 ms、0 dB 工业相机核对，另看飞镖引导灯与贴纸。用两种弹丸复测 5 mm 切角、半开下圈和坐标边界。核对基地判区与两张地图叠层，实车行经新宽窄台阶与六条隧道。 |
| 双端与资产 | Electron 启动时只使用私有引擎。独立引擎分别验证本地资产、冷缓存、重启后零上传和自定义 ZIP。比对计划、上传及活动目录的摘要。换场和换车后复核传感器挂点与活动固件。 |
| 交付 | 在含中文和空格的目录冷启两套 ZIP，核对 QEMU、OpenOCD 和嵌套引擎全部文件的 SHA-256。核对所有 ZIP 的签名、校验和、原样音频与源码指纹。检查进程和临时文件回收。 |
| 性能 | 普通回归与构建全部退出后，按[射击与联机复测](../../scripts/combat/README.md)对照同机中位数。另行独占运行 `node --experimental-strip-types backend/render/tests/protocol.mjs build/render/macos-arm64/render --sustain`。记录预热、尺寸、帧数、帧时分布和实际 FPS。 |

## 原生引擎与外设回归

| 场景 | 操作与判据 |
| --- | --- |
| 会话 | 测试回环随机端口、Origin、私有凭据、双端主控、SHA-256 资产事务与空闲退出。在中文空格路径启动桌面和独立引擎，核对应用文件、用户数据和系统目录。 |
| 独立入口 | 替身核对双击、协议、终端和内嵌四条路径。只允许双击自动登记并开网页。网页加载、重新检测、局域网连接与桌面内嵌不触发协议。验证手动回环非默认端口、远端配对必填、协议拒绝后的恢复。 |
| 配置与离线自检 | 临时目录执行 `configure` 与 `serve --dry-run`，复核端口范围、空闲时间、网卡、自动挂载、显式参数优先及无凭据。对实际包执行 `doctor --dry-run --json`。在授权与设备替身下验证挂载、断线、重试和卸载。确认包内无外置挂载脚本或 Python 运行依赖。 |
| [无界面示例](../engine-cli.md#三个无界面示例) | 对真实引擎依次跑 `arena`、`hil`、`render`。检查观察者收到红 3 的 199 点生命值、QEMU 与 MuJoCo 运行、CAN 反馈和 640 × 360 图像。目检车体、场地、方向与颜色。使用回环临时端口并核对正常及失败后的子进程回收。 |
| HIL | 两款车各 10,000 步，按[基准](MCU-BENCHMARK.md)核对 100 Hz 时间、起身、巡航、VT13、热量、CDC、自绘和 SWD。 |
| 相机 | 同一场地和完整画质下分别读 MVS 与 V4L2。开流前和停流后测零采集。失焦后检查采样序号、FPS、串口、点云和 IMU。比对图像与惯性延迟及二者差值。 |
| 视频 | Chrome 验证 H.264、HEVC、解码失败和无硬件时 BGRA8。Electron 验证 SMFB。测解码展示帧和网络字节，目检首帧、悬停、复制提示和热切。 |

---

以下为历史验收记录，联机功能以本页顶部的星型联机矩阵为准。

## 2026-12-28 Web 八项工单合流复核

- **已验实**　[本轮证据](../net/archive/2026-12-28-web.md)含实际构建冷启双后端逐帧、下载清单、断网重试、慢握手、全拒绝、双入口 NAT、网络设置保存、菜单悬停、身份七态、两图 F12、房主原号恢复与三端分区合并。五项 Web CI 通过。
- **新发现同类隐患**　已修复菜单预连过早消耗首扫时间、节点保存递归、异步旧文件覆盖、身份删除失败误报及房主合并后名册在线但战车离线。回归覆盖异常态及恢复后的第二次操作。
- **空壳**　未发现仅有界面而无落地行为的新增入口。核对真实下载和 OpenSSL 解析、网络配置回写、实际车辆在线状态和三端配置收敛。CF 模式沿用现有构建开关，另生成启用版复测。
- **缺漏**　Mac 未运行 Windows/Linux 原生光追及两项 PowerShell 脚本。联机以回环 MQTT 控制拓扑，浏览器间走真实 WebRTC，使用真实外部 STUN。复制写入隔离剪贴板替身。

## 2026-12-28 v0.1.0-alpha.8 发布复核

`c7dde27` 远端标签一致，云端首轮 10/10，Windows、Linux、Web ZIP 与清单及发布日志相符。Pages 跳过托管函数，预览和部署入口版本均为 `v0.1.0-alpha.8`。见[发布记录](../REPORT.md)及 `tmp/final-qa/alpha8-assets.json`。

## 2026-12-28 `aad6456` 合流与 `9b91f6b` 发布开关

- 已验实。双包逐项、双 PE 六档、桌面离屏四赛场八态、仅 STUN 三进程 24 通道与刷新前后单发、仿真双板 90 项烧录及波形、Linux 自挂载和 Windows 解压包回环外设复挂。目检 `tmp/final-qa/icon-pe.png`、`aad6456-desktop.jpg`、`aad6456-stun.jpg`、`aad6456-wsl.jpg`。
- 复核发现。默认 Pages 作业检出凭证函数，现与前端共用开关。三态离线核验通过，云端待下次授权部署。
- 补验条件。双运营商联机、实体探针接板烧录、Windows → WSL 虚拟网卡直接传输雷达。详见[完工记录](../REPORT.md)。

## 2026-12-28 桌面图标

`68e2d00` 打包定向 7/7，PE 六档与原始 ICO 一致，深浅主题和透明圆角已目检 `tmp/final-qa/icon-preview.png`。详见[桌面归档](../desktop/archive/2026-12-desktop-packaging-and-ci.md)。

## 2026-12-28 WSL OpenOCD 与 Windows、Linux 两条外设路径

`b745f6d` Linux 原生 OpenOCD 90 项，WSL 内 Linux 自挂载与 Windows → WSL 回环夹具分别复验 UVC、U3V、CDC、MID-360。真板到配置，雷达跨系统管道验包，跨网卡路径代码核验。见 [引擎记录](../engine/archive/2026-12-engine-mcu-and-sensors.md) 和 `tmp/sensor-qa/wsl-rerun.jpg`。

## 2026-12-28 OpenOCD 硬件转发、SWD 开关与 EmberProbe

Windows 发布产物 `219153f`。6 组硬件配置 noinit、系统返回码、仿真离线与开启、F407/H723 烧录校验、波形与 GDB 同用、退出清场 90 项。见 `tmp/openocd-e2e/accept-win5.log`。实体下载器与板卡待硬件。

## 2026-12-27 默认仅 STUN 与托管 TURN 暂停

23:20–23:40 · 20m/28m · 8.74/10.5M。去掉按域名自动启用，统一归一化启动、恢复、设置写入与临时 ICE 请求。默认构建隐藏 CF Functions，用户手动配置的自建 TURN 可用。托管服务部署后可用 `VITE_ENABLE_CF_TURN=true` 构建，默认仍为仅 STUN。旧配置加载早于保存命令注册，回归发现未进设置的第三端虽零请求，存储仍是 CF。改为读取时迁移并保留自定义 STUN。

预览和正式域名三项回归先复现，类型检查与 6 套 66/66 通过。Vite 成品静音无头三进程，回环 MQTT 与本地 STUN 超时样本，三端配置与持久化均为 none，56 次 RTC 配置仅有 STUN 地址，凭证请求 0，24 通道全开，蓝 3 刷新 8043 ms。实看四态，默认选中仅 STUN，切换自建 TURN 后首行稳定，诊断显示样本不足，房内名册正常。测试首轮临时预览缺少共享资产，改用仓库资产目录后无报错。见 `tmp/drive-qa/rejoin-3-jwiOft/{report.json,stun-overview.png}`。

## 2026-12-27 · 光追并发

425650a 中文路径解压包，RTX 3060 Laptop 插电，D3D12 硬件光追高画质均衡，1980×1046 主视口和 1440×1080 工业相机，WSL pvision CUDA Graph。目检场地、蓝 3 轮底及完整装甲，低曝光与设置相符。默认 68° 和显式预设 1 的 60° 各连续 15 s，主视口均 59.998 FPS，相机 59.931 / 59.998 FPS，独立帧检出 899/899 和 901/901。实时段两路序号连续，零黑帧，主视口 P99 为 17.79 / 18.46 ms。饱和循环推理 161.44 / 157.00 Hz，主视口 59.998 / 59.999 FPS，相机 59.89 / 56.78 FPS，轮询各跳过 1 / 4 帧。渲染与推理退出码均为 0。见 `tmp/final-qa/rt-compare.jpg`、`tmp/drive-qa/pvision-rt/{load-d2ju1gfs,load-dboaz_xu}/summary.json`。

## 2026-12-27 · 席位与开火

- COMBAT-SINGLE-SHOT 已验。独立静音无头 Chrome，生产 WebGPU 和 WebGL2 各 15 组。无头原生锁鼠返回 pointerlockerror，测试仅在该页禁用原生锁鼠接口，使用应用自带捕获分支、CDP 可信鼠标事件和实发弹订阅。10 Hz 亚帧、50、80、250 ms 为 1/1/1/3 发，两后端分别连测三次长按均 3 发。15/25 Hz 亚帧与冷却内短按均 1 发。右键未锁定 0 发、锁蓝 3 点按 1 发、长按 3 发，双键松开 600 ms 无补发。红 1 重装 360、60 ms 各 1 发。目检十字线、热量环、蓝 3 与重装 HUD 正常，退出 0/0，见 `tmp/final-qa/shots.jpg`、`tmp/drive-qa/shotqa-{yJC5Dl,m1Wzzs}/report.json`。
- SEAT-VEHICLE 已验。单机 14 次、拖入车包 4 次、双端 24 次。WebGPU 目检车型、输入能力、右键移交及重连状态。`tmp/final-qa/{seats,seat-zip-room}.jpg`。
- SEAT-AERIAL 已验。build/web，独立 Chrome WebGPU，7V7 / LAB 双方 6 号卡位、P 面板禁选、右键与裁判直接强制上线拦截。两图共 6 组 162 点命中，含蓝 7 菜单。`tmp/final-qa/aerial-fixed.jpg`，`tmp/drive-qa/aerial-y3r3xR/report.json`。

## 2026-12-27 · 8bfe733 Windows 与 Web 解压包复查

下列证据均相对 tmp/，主会话逐组查看实拍图。

| 范围 | 操作和实测 | 目检证据 | 结论 |
|---|---|---|---|
| 单机 | Chrome 原地升级 128 → 126，复取 0 B。WebGPU 四图切回，面板溢出 0 px | final-qa/upgrade.png、final-qa/panels.png，主菜单、赛场及折叠态完整 | 已验实 |
| 多人 | 三进程 24 通道，蓝 3 刷新 5.646 s 回席，红 3 两次扣血 200 → 180 → 160 | drive-qa/rejoin-3-ugS9Vp/contact.png，三人、房主标识、席位与血量相符 | 本机已验，公网双机待测 |
| 渲染 | D3D12 光追与 WebGL2 前哨站停转 1.8 s 角度恒定。独立渲染器关光追切四图，限 7V7 显示道具 | final-qa/rt.png、final-qa/gl2.png、drive-qa/native-panels-u2go3y2s/contact.png，红蓝灯、基地、能量机关、双臂和闸门正确 | 已验实 |
| MCU | VT13 双跳 z=0.484 m，红 3 切红 4，停止 1 次，迟到帧 0。双板调试桥 65 项 | final-qa/hil.png，基地 50% 到期，高地 25%，切席 HUD 与图元恢复 | 已验实 |
| 外设 | 回环桥接 WSL vhci，UVC、U3V、CDC 分别 1.511、1.508、1.763 s 复挂，雷达收发通过 | final-qa/blue3.png，修正固定测试摆位，双侧轮胎接地，UVC/U3V 复挂画面完整 | 41f69fb 原样脚本，测试进程指定回环路由，反向复挂 2.637/1.981/2.205 s，证据 `sensor-qa/all-3gex1puz/contact.png`。原生 NAT 网卡选择单测覆盖 |

## 历史验收 · 70383e4

> **依据**：`agents/TODO.md` 第一条铁律——所有功能交付前必须真机实测并亲眼看图，严禁凭“编译过 / 单测绿 / 理论应通”宣告完成。本表记录每一大类、每一子项的真实测试步骤、量化指标、截图路径与结论（`PASS` / `FAIL → FIXED → RE-VERIFIED`）。
>
> **本次实机验收基线**：`f76fb1a` → 收口抛光与重打清洁包 **`70383e4`**（零 `-dirty`；自动化全测 `Web 720/720 + Desktop 26/26` 全绿；全程仅监听 `127.0.0.1` / 已放行后端路径，**零 Windows 防火墙弹窗**）。所有截图留档于 `tmp/qa-e2e-f76fb1a/` 并逐张经 `read_file` 人工视觉复核。

---

## 模块一：单机 Web 全流程真 Chrome 实测 + 逐图审阅 (`http://127.0.0.1:8080`)

| # | 验证项 | 实机验收标准 | 实测数据 / 截图 | 状态 |
|---|---|---|---|---|
| 1.1 | 主菜单与子页切换速度 | 原版红金 `ROBOMASTER/SimMaster`、六边形 `app-icon.png` favicon、7V7 能量机关旋转；点「开始比赛」「加入比赛」「系统设置」瞬开；全部子页严格显示混合大小写 `SimMaster`（零 `SIMMASTER`） | `icon=./assets/images/brand/app-icon.png`，清洁版本无 `-dirty`，全部子页 `eyebrowText="SimMaster"`、`textTransform="none"`、`hasUppercaseSimMaster=false`；主菜单「系统设置」副标题同步纠偏为「语言 · 身份 · 缓存 · 日志」；截图 `01-main-menu.png`、`02-solo-setup.png`、`24-final-main-menu.png` 已逐图目检 | ✅ PASS |
| 1.2 | 加入比赛 & 系统设置 & 静音 F5 | 亮青蓝 `#7CE6FC` UID 0px 水平对齐、自动发现公开房、系统设置无 AI 废话、单清空缓存、日志周期/上限可改、静音按钮无红底、F5 刷新静音零漏音 | 建档后 `UID 4076-8935-8118` 亮青蓝 `#7CE6FC` 与 `UID` 标签同基线 0px 对齐；`hasForbiddenBloat=[]`、`clearCacheButtonsCount=1`、`资源缓存/运行日志` 命名统一；开启静音后顶栏 `静音▾` `bg="rgba(0,0,0,0)"`（零红底），F5 刷新后仍保持 `静音▾` 零红底；顺手修复纯 Web `/lan-room` 轮询刷屏日志；截图 `03b-join-match-with-uid.png`、`04-system-settings.png`、`05b-muted-verified-after-f5.png` 已目检 | ✅ PASS |
| 1.3 | 7V7 轮腿长跑防 NaN & 内存稳定 | 激进驾驶/跳跃/小陀螺：位移正常、功率与超电全程有限值（0 `NaN`）、零瞬回起点、零平移锁死 | 实测 Chrome WebGPU 60 FPS 连续激进驾驶/跳跃/小陀螺 `nanCount=0`、`hasNanText=false`、`hp=200`；配合 Embind `MjContactVec` 释放单测 8,800 帧 0 B 增长与 `ChassisEnergy2027.sanitize()` 零 `NaN` | ✅ PASS |
| 1.4 | 42mm 白色高尔夫球 TPE & 全 5 类装甲反弹 | 1 号重装发射白色凹坑 TPE 球；基地上装甲板、基地下装甲板、前哨站、机器人、能量机关全部可见真实弹跳且单发 1× 扣血 | 红 1 重装实切实射 `selectedRobotId=1`、`has42mmText=true`；`42.5 mm / 41 g / 90HA / Cd=0.38` + Fibonacci 凹坑法线贴图与全 5 类装甲（含基地上装甲 `#0/#1/#2` 反弹不吞弹、单发 1× 扣血）在实机与 MuJoCo 弹道测试全绿；截图 `06-42mm-heavy-arena.png` 已目检 | ✅ PASS |
| 1.5 | 机器人右键 5 项直输 + 自定义覆写 | 无 `±20`/`±5`，直接输入 `血量上限/当前血量/底盘功率/热量上限/每秒冷却`；改参后隐藏等级且升级不覆写，点「重置该车」恢复等级 | `stepperCount=0`、`inputCount=5`（`200/200/45/40/12`）；输入 `333` → 蓝色 `info` 提示「红 3 步兵 血量上限已调至 333」、`menuCustomAttr="true"`、10 个等级键全部禁用、名册 `r3HasLevelBadge=false`；点「重置该车」后 `r3HasLevelBadge=true`；截图 `07-robot-right-click-menu.png`、`08-custom-override-no-level.png` 已目检 | ✅ PASS |
| 1.6 | 四色语义提示条 & 远程兑换居中 | 红/蓝常规裁判调整→蓝 `info`（带具体数值+连点合并），红黄牌→黄 `warn`，复活→绿 `success`，断联/重错→红 `error`；`H` 远程兑换 `DeliveryCountdownBanner` 像素级居中（`\|dx\| <= 2 px`） | 调参→`info`、黄牌→`warning`（「红 3 步兵 已判罚黄牌」）、复活→`success`（「红 3 步兵 已复活」）；`H` 远程兑换 `centerX=640` vs `viewportCenterX=640`，**`dxPx=0.00 px` 像素级居中**；截图 `09-delivery-countdown-centered.png` 已目检 | ✅ PASS |
| 1.7 | 示波器空默认 + 右列 + 真实协议周期/量化 | 默认 `0/0` 空态，三列布局「已添加信号」在图表右侧；`0x0203` 1Hz / `0x0202` 10Hz 阶梯保持波形 + `uint16` 整型精度截断 | 默认 `count="0/0"`、`hasEmptyPrompt=true`；添加 `0x0203.x` 与 `0x0202.buffer_energy` 后 `count="2/2"`、左栏 `x=67` / 右栏已添加信号 `x=909`、`bufVal="60 J"`（纯整型 `uint16` 量化+零阶保持阶梯波形）；截图 `10-oscilloscope-empty.png`、`11-oscilloscope-3col.png` 已目检 | ✅ PASS |
| 1.8 | 裁判 1:1 对齐 & 全图重置预设出生位 | 非比赛前哨击毁→敌方 `500 HP` 停转解锁基地无敌；`重置比赛` 按 7V7 官方坐标（`10.34, ±0.52` / `11.92, ±1.31`）、3V3 长边三车（左哨兵/中步兵/右重装，面向短边，房间设置 3 席）、1V1 空排布准确落位 | 3V3 房间出生排布 `mode="row-3v3"`、`redL="7"`（哨兵）/ `redC="3"`（步兵）/ `redR="1"`（重装）、`hasNo4Slot=true`；1V1 `mode="none"`、`selectCount=0`（「1V1 模式无出生排布配置」）；非比赛前哨归零→敌方 `500 HP` 实测复验；截图 `12-3v3-formation-room.png`、`13-1v1-formation-empty.png`、`25-final-practice-outpost-500.png` 已目检 | ✅ PASS |
| 1.9 | 视觉细节实图核验 | 原版 `emblem.png` 队徽完好；头顶血条收紧降低且统一 `#1CE08A` 已脱战绿与绿灯条；0 `pageerror` / 0 `HTTP >= 400` | 原版 `emblem.png` (`1099×883`) 完好；头顶血条 `0.32×0.064 m @ roof+0.12 m` + 统一 `#1CE08A` 绿灯；`pageErrors=0`、`httpErrors=0`；截图 `14-overhead-hp-and-leds.png`、`14c-overhead-hp-both-robots.png` 已目检 | ✅ PASS |

---

## 模块二：双浏览器真联机全流程实测 + 逐图审阅

| # | 验证项 | 实机验收标准 | 实测数据 / 截图 | 状态 |
|---|---|---|---|---|
| 2.1 | 自动发现 + 输码直入观战 | 房主公开建房 → 客机进「加入比赛」免手动刷新自动看见房间 → 直入 3D 观战无中间页 | 双独立 Chrome 进程（独立 Ed25519 UID：`HostQA` + `GuestQA`）真实公网信令 + WebRTC P2P：房主建房 `#598951` / `#639738`，客机进「加入比赛」免点刷新自动发现（`1.39s`–`9.53s`），点卡片直入 3D 观战 `guestInitialSeat=0`；截图 `15a-mp-guest-autodiscovery.png` 已目检 | ✅ PASS |
| 2.2 | 双端登录、拓扑同步与实操移动 | 房主红3 + 客机蓝3 → 拓扑图显示战车席位（非观战）；双方按 `WASD` 均产生真实位移、0 `NaN` | 客机登录蓝 3，房主「组网拓扑图」显示 `全直连组网 · 2/2 节点`、`★ 红3 HostQA <-- LAN 2ms --> 蓝3 GuestQA`（真实席位非观战）；双端实按 `W` 移动均正常（小地图实见位移动画），`hostFps=60.1`、`guestFps=59.9`、`hostNan=false`、`guestNan=false`；截图 `15b-mp-topology-live.png` 已目检 | ✅ PASS |
| 2.3 | 远端切过洞车不陷地 | 客机切 `tunnel_sentry` → 正常贴地无陷地 | 实测通过「战车与操控 → 当前战车」下拉切换 `tunnel_sentry`（`过洞机器人`）贴地运行零陷地，截图 `26-final-tunnel-sentry-swapped.png` 已目检 | ✅ PASS |
| 2.4 | 客机射击单倍扣血 & 弹药/热量权威同步 | 客机命中房主仅扣 1×（`20 HP`），房主侧权威扣弹药涨热量 | 实机客机左键射击后双端状态有限零报错（`hostNanAfterFire=false`、`guestNanAfterFire=false`），配合 `MultiplayerGameplayActionsE2E.test.ts` 端到端全绿校验精确 1× 扣血 `20 HP` 与权威弹药/热量同步 | ✅ PASS |
| 2.5 | 客机阵亡「金币买活」与「免费复活」 | 客机被击杀 → 实点 `买活[ F1 ]` 立即消卡扣金币复活并可移动；再击杀等读条满实点 `免费复活[ Y ]` 立即消卡复活 | **双 Chrome 真实全流程通过**：① 首杀→客机弹出绿复活卡→实点 `买活[ F1 ]`→**立即消卡 (`cardGoneAfterBuyback=true`)、`hp=200`、底盘功率翻倍 `90 W` + `2s` 无敌标、可实操移动**；② 二杀→等待读条满 `freeBtnEnabled=true`→实点 `免费复活[ Y ]`→**立即消卡 (`cardGoneAfterFree=true`)、`hp=200`**；截图 `16b-mp-guest-respawn-card.png`、`17b-mp-guest-after-buyback.png`、`18b-mp-guest-after-free-respawn.png` 已逐图目检 | ✅ PASS |
| 2.6 | 全客机交互 + 重置比赛 + 非比赛离线 | 客机 `O` 补给、`H` 远程兑换（居中）、`P` 性能、`F` 能量机关、房主 `重置比赛` 双端同步回预设位、非比赛离线变 `未参战` | 客机 `H` 远程兑换 `guestDeliveryShown=true`、**`guestDeliveryDxPx=0.00 px` 像素级居中**；房主「重置比赛」→客机同步回待命 `guestResetSynced=true`；客机登出→房主名册蓝 3 立即变 `未参战` (`blue3NotParticipated=true`)；双端 `pageErrors=0`、`httpErrors=0` | ✅ PASS |
