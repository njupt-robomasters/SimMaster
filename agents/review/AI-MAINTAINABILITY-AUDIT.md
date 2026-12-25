# SimMaster-Web 对抗性代码架构、屎山分析与 AI 可维护性总审查报告

> **审查角色**：对抗性代码架构、屎山分析与 AI 可维护性总审查官（A-REV）  
> **审查基准**：以**“AI 单次 `read_file` 可全览（≤ 400–500 行）、单一职责、局部修改零连锁副作用、零隐式协议漂移、零面向玩家技术泄露”**为核心标尺  
> **扫描范围**：`E:\rm\code\potential\SimMaster-Web` 全仓只读深度扫描（405 个代码文件，~11.4 万行源码；其中 **56 个非测试文件 ≥ 600 行**，**74 个 ≥ 500 行**）

---

## 执行摘要：Top 8 最高 ROI 的 P0 必杀项

在拆大文件之前，先抓出 **8 项高确定性、已造成真实运行时故障或严重误导用户/AI 的 P0 缺陷**：

| # | 严重度 | 问题摘要 | 精确证据 (`file:line`) |
|---|---|---|---|
| **P0-1** | **阻断级真 Bug** | **本地引擎 WS 推送协议双端名不匹配，状态推送与中继帧 100% 静默丢包**：C# 广播 `"engine.statePush"` / `"net.relayFrame"` / `"mcu.hilPose"` / `"mcu.hilStatus"`，但前端 `LocalEngineClient` 只监听 `'engine.state'` 与 `'net.relay'`，无 `mcu.hil*` 处理 | `EngineSessionHost.cs:561,604,663,699,724,742,836,1190,1284,1791,1795` vs `LocalEngineClient.ts:739,762` |
| **P0-2** | **真 Bug + 门禁 1** | **幽灵车型 `'standard_infantry'` 与失效的折叠检测正则**：联机 LAN/Hello 握手写入不存在的 `'standard_infantry'`；`QuickSimPopover` 和 `PlayerSettingsPanelView` 用 `/fold\|tunnel/` 查 `capabilitySlots`（实际不含该词），导致钻洞哨兵折叠键位与标签永远为 `false` | `UnifiedMultiplayerManager.ts:1053,1544`；`QuickSimPopover.tsx:86-88`；`PlayerSettingsPanelView.tsx:365-367`（对照 `catalog.ts:77-80`） |
| **P0-3** | **体验/公平真 Bug** | **联机非房主权限泄露 + 主菜单设置二次点击陷阱**：`ArenaViewport` 漏传 `canManageRoom` 给 `ArenaHudRoot`（默认 `true`），导致非房主也能看全图敌方、右键改裁判分且黄牌不黑屏；主菜单点「设置」和「完整设置」弹出赛场 Pause Rail，逼用户二次点击并展示「继续仿真/返回主菜单」 | `ArenaViewport.tsx:830-950`（对照 `ArenaHudRoot.tsx:100,142`、`TopScoreboardBar.tsx:1016`）；`MainMenuPanel.tsx:150-153`；`App.tsx:53-61`；`SettingsOverlay.tsx:108,337-408`；`QuickSimPopover.tsx:664-671` |
| **P0-4** | **假控件/假数据** | **6 处完全未接线的“空转 UI 控件”与伪造遥测**：垂直同步篡改 `maxFps`（60/120）；裁判语音音量、鼠标灵敏度、供电电压、电池内阻、`Oscilloscope` 整个 Tab 2（3D 位置指示）全为孤立 `useState`；P 键面板 6 项参数被静默丢弃且硬编码假 `24.0 Mbps` / 假 `1000Hz` | `SettingsOverlay.tsx:547-550,1058-1087`；`QuickGraphicsPopover.tsx:253-258`；`QuickSimPopover.tsx:80-82,577-640`；`PlayerSettingsPanelView.tsx:98-106,216,636` -> `ArenaViewport.tsx:774-789`；`OscilloscopeOverlay.tsx:105-109,705-712,817-909` |
| **P0-5** | **门禁 2 + 门禁 3** | **`ArenaViewport.tsx` 违背渲染抽象并承载 60-120FPS 仿真主循环**：UI 组件直接 `instanceof ThreeJsRenderBackend`；在 React 组件内直接驱动 `requestAnimationFrame` 物理步进、WS 发包和 25Hz 全树重渲染 | `ArenaViewport.tsx:17,216,403-664,731` |
| **P0-6** | **模式泄露 + 协议词泄露** | **面向玩家界面全面泄露底层协议与越权模式控件**：普通直控/主菜单暴露无功能的 VT13；单机暴露多人房间设置与房主规则；全界面裸露 `simmaster://`、`IndexedDB`、`SHM`、`Three.js`、`WebRTC/mDNS/TURN/STUN/Coturn`、`Renode 1.17.1`、`旧版 SMID-1` 与无效 GitHub 下载链接 | `CapabilityGateBadge.tsx:39,92,95`；`SettingsOverlay.tsx:385,480-493,1286-1391,1454`；`HudRoomPanel.tsx:184-798`；`SoloSetupPanel.tsx:355-357,419,497-598`；`ControlHintStrip.tsx:136,151-155`；`IdentityModal.tsx:180,213,341` |
| **P0-7** | **缓存/构建隐患** | **残留 `dist-preview` 与个人绝对路径、Cloudflare 永久缓存撞车、无损纹理 404**：`AGENTS.md` / `EngineSessionHost` / `package-desktop` / `visual-parity-audit` 仍指 `dist-preview`；`verify-e2e.mjs` 硬编码 `E:\rm\...`；`functions/_headers` 将非哈希游戏资产缓存 1 年；`AssetModelLoader` 误把无损 `floor-print.png` 重写为 `.webp` | `AGENTS.md:27`；`EngineSessionHost.cs:2235,2257`；`package-desktop.mjs:217-229`；`visual-parity-audit.mjs:93,161`；`verify-e2e.mjs:39`；`functions/_headers:8-9`；`AssetModelLoader.ts:16` |
| **P0-8** | **AI 盲区 + i18n 崩坏** | **前端/桌面/Engine `MODULE.md` 覆盖率为 0%，i18n 词典 70.6% 沦为死词条**：全仓仅 7 个旧 `backend/` 模块有 `MODULE.md`；`fallbackDictionary.ts` 316 个 `web.*` 词条中 **223 个零引用**，而 12 个核心 UI 面板累计硬编码 >750 行中文（0 次 `t()` 调用），切英文界面直接失效 | `web/src/i18n/fallbackDictionary.ts`（223/316 未使用）；`SettingsOverlay.tsx`（154 行中文/0 `t()`）等 12 个 UI 文件 |

---

## 一、代码规模与“屎山”巨型文件热点普查

### 1.1 全仓非测试巨型文件 Top 20 实测画像

> 指标说明：行数以文件实际总行数为准；`CC~` 为分支/循环/逻辑运算近似圈复杂度；`Hooks` 为 React Hook 与 `useAppStore` 订阅总次数；**标红阈值：>600 行即超 AI 单次 `read_file` 舒适窗口（≤400–500 行）**。

| 排名 | 文件路径 | 行数 | CC~ | Hooks | 导出数 | 核心职责混杂诊断 |
|---:|---|---:|---:|---:|---:|---|
| 1 | `web/src/sim/referee/RefereeEngine2027.ts` | **3,226** | **873** | 0 | 9 | **第一大“上帝类”**：把比赛阶段机、经济/金币、经验/属性、热量/功率、领地/占点、补给/回血、堡垒护盾、能量机关、胜负判定全塞在一个类里 |
| 2 | `backend/SimMaster.Engine/Services/EngineSessionHost.cs` | **2,328** | ~420 | — | 1 | **后端“上帝类”**：WS 路由分发、控制租约、MCU HIL 1kHz 启动/发布循环、OpenOCD、USB/IP+MID-360 外设、LAN 发现/Web 服务、SimRender、日志聚合、资产扫描全耦合 |
| 3 | `web/src/ui/hud/TopScoreboardBar.tsx` | **1,988** | **347** | 11 | 2 | 单文件堆砌 5 个重型 SVG 子组件（前哨环、记分板、经济堡垒条、单车名片、悬浮/右键数值编辑器）+ 1050 行主组件 |
| 4 | `web/src/render/ArenaSceneManager.ts` | **1,922** | **314** | 0 | 6 | 混杂：程序化环境贴图、FloorPrint 几何/着色器/旧标线裁切算法、贴纸挂点、动态道具装配、Lab 平地构建、弹丸实例化、光照/阴影管理 |
| 5 | `web/src/sim/physics/MujocoDirectCore.ts` | **1,775** | **384** | 0 | 15 | 混杂：Worker 消息协议类型、MEMFS 文件系统工具、XML 合并/重写器、模型关节绑定、道具驱动、接触防穿透钳位、轮腿直控/悬架/自稳 PD、熔断保护 |
| 6 | `web/src/net/UnifiedMultiplayerManager.ts` | **1,773** | **291** | 0 | 16 | 混杂：分享码编解码、目录融合算法、席位资格判定、Auth 帧编解码、WebRTC 房主/客端流程、LAN-WS 流程、身份验签、Checkpoint 同步 |
| 7 | `scripts/visual-parity-audit.mjs` | **1,680** | ~260 | — | 0 | 巨型测试脚本：CLI、静态服、手写 CDP 客户端、DOM 操控助手、稳定性测试、刷新恢复测试、3 个阶段截图流全在一个脚本 |
| 8 | `web/src/net/HostMigrationController.ts` | **1,640** | **326** | 0 | 29 | 混杂：迁移帧协议编解码、连通图加权选举算法、原房主回迁挑战-应答密码学验证、Checkpoint 构建/重放、心跳/状态机定时器 |
| 9 | `web/src/app/SimMasterRuntime.ts` | **1,615** | **364** | 89* | 5 | **前端总控“上帝类”**：资产加载编排、会话持久化恢复、本地引擎桥接、`__SIMMASTER_DIAG__`、40+ Store Command 注册、Electron SHM/GPU 桥接、音频与日志联动 |
| 10 | `web/src/ui/panels/SettingsOverlay.tsx` | **1,579** | 106 | **64** | 2 | 单组件承担 Stage 1 暂停栏 + Stage 2 画质/音频/系统 3 个巨型 Tab + 键位捕获 + 身份 + 中继/TURN + 离线日志 + 缓存清理，并与 `QuickGraphicsPopover` 大面积重复 |
| 11 | `web/src/ui/panels/UnifiedMultiplayerLobby.tsx` | **1,550** | 186 | **49** | 1 | 单组件混写「大厅浏览器视图」+「已加入房间成员/规则/二维码视图」+「创建房间弹窗」+「中继/TURN 网络抽屉」+ 原生 `new WebSocket` 探测 |
| 12 | `web/src/render/RobotVisualRig.ts` | **1,518** | **298** | 0 | 1 | 混杂：碳纤维/CNC 程序化贴图生成、盒投影 UV 合成、XML 枢轴解析、头顶血条 Canvas 绘制、占位线框生成、号码贴纸、LED 灯效与实例管理 |
| 13 | `web/src/input/InputAdapter.ts` | **1,481** | **412** | 0 | 14 | **前端第二高圈复杂度**：键盘绑定、指针锁/鼠标捕获策略、灵敏度帧率补偿、触控注入、Gamepad 轮询、能量机关长按、轮腿姿态/折叠锁存全在一类 |
| 14 | `web/src/identity/IdentityService.ts` | **1,234** | 159 | 0 | 30 | 混杂：PKCS#8 PEM / 旧 SMID-1 编解码、SPKI 派生、12 位 UID 哈希、LAN 降级密钥、挑战签名验签、持久化迁移与 Vault 恢复 |
| 15 | `web/src/net/ProtoCodec.ts` | **1,199** | 106 | 0 | 94 | 700 行手写 Proto TS 接口镜像 + Envelope 编解码/通道映射 + 22B 二进制位姿压缩编解码 |
| 16 | `web/src/sim/combat/BallisticsEngine.ts` | **1,149** | 181 | 0 | 22 | 弹道运动学/散布 + 装甲板/前哨站/基地/能量机关目标构建 + 扫掠碰撞与弹跳 + 理想自瞄弹道解算器 |
| 17 | `web/src/ui/hud/PowerRuneAndSupplyOverlays.tsx` | **1,106** | 240 | 16 | 2 | 能量机关 F 键进度/大符 5 组环数表 + 6s 远程送达横幅 + O 键补弹/H 键回血/复活 3 个独立弹窗 |
| 18 | `web/src/ui/hud/hudUtils.ts` | **1,105** | 251 | 0 | 71 | “杂物抽屉”：HUD 缩放、CustomUI 坐标、小地图投影、车型名片、赛程计时、胜负码、经验弧线、11 项模块 LED、Buff 格式化、MVP 结算全堆一处 |
| 19 | `web/src/sim/WebLocalSession.ts` | **1,090** | 210 | 4* | 4 | 仿真总调度器：物理桥、裁判、弹道、自瞄、相机状态机、远端车同步、道具覆盖与渲染帧组装 |
| 20 | `web/src/ui/arena/HudConsole.tsx` | **1,039** | 83 | 9 | 16 | 裁判 3×3 批量指令派发 + 胜负裁决菜单 + 5 种场地道具（含科技核心 9 关节）调试状态机与大段表单 UI |
| 21 | `web/src/net/RemoteRobotSyncAdapter.ts` | **1,030** | 160 | 0 | 15 | 重复硬编码车型关节表 + 四元数数学工具 + 22B 位姿打包/插值/≤150ms 外推跟踪器 |
| 22 | `backend/SimMaster.Physics/MujocoArenaPhysicsWorld.cs` | **1,018** | ~240 | — | 1 | C# 原生 MuJoCo 世界：仍残留非 HIL 或复杂接触/状态代码，需进一步对齐单车 HIL 极薄内核 |
| 23 | `web/src/ui/ArenaViewport.tsx` | **1,009** | 174 | **109** | 3 | **React 视图反模式典型**：109 个 Hook/状态订阅 + 直接跑 rAF 仿真/渲染循环 + `InputAdapter` + `ThreeJsRenderBackend` + 全套 HUD 拼装 |

*\*注：`SimMasterRuntime.ts` 的 `hooks: 89` 实际为 `useAppStore.getState()` 调用次数（89 次全局 Store 散点读写）。此外还有 33 个 600–1000 行文件（`AssetManager.ts` 1006、`SimSensors.py` 1061、`win.cpp` 1051、`package-desktop.mjs` 991、`WebRtcRoomTransport.ts` 974、`SettlementOverlay.tsx` 962、`LanDiscoveryService.cs` 957、`OscilloscopeOverlay.tsx` 910、`RobotZipLoader.ts` 875、`BottomLeftStatusPanel.tsx` 867、`stitch-parity-sheets.py` 858、`HudRoomPanel.tsx` 845、`useAppStore.ts` 837、`KinematicFallbackWorld.ts` 832、`LocalEngineClient.ts` 826 等）。*

---

### 1.2 巨型文件精确拆解蓝图（目标：单文件 ≤ 400–450 行，外部导入零破坏）

> **统一原则**：原文件名保留为极薄 **Facade / Barrel（≤ 150–300 行）**，对外 `export` 签名 100% 保持不变，现有单测与调用方零修改即可通过。

#### 1. `web/src/sim/referee/RefereeEngine2027.ts`（3,226 行 -> 7 个文件）
| 目标文件 | 职责边界 | 预计行数 |
|---|---|---:|
| `referee/refereeTypes.ts` | 所有公共与内部状态接口（`RefereeBuffState`, `RobotInternalState`, `TeamInternalState`, `RuneSideState`, `TerritoryInternal`）及辅助函数（L59–293） | ~260 |
| `referee/RefereeEconomyAndCombat.ts` | 金币周期发放、劣势补偿、伤害归因、经验升级、属性应用、击杀/复活计算、热量/功率计算 | ~450 |
| `referee/RefereeTerritoryController.ts` | 补给区/增益点、地形高低地、堡垒护盾、3V3 控制区与前哨站/领地占领推进（L2455–2999） | ~480 |
| `referee/RefereePowerRuneController.ts` | 大小能量机关触发、点亮序列、5 组环数结算、练习符切换与运动状态机（L3000–3226 + 公共入口） | ~350 |
| `referee/RefereeMatchVerdict.ts` | 阶段流转（准备/自检/倒计时/比赛/结算）、即时胜负检查、超时多级平局决胜（L1836–1964, L2255–2380） | ~320 |
| `referee/RefereeSnapshotBuilder.ts` | `getSnapshot()` / `applyCommand()` / 记分板字段编辑与只读快照组装 | ~380 |
| `referee/RefereeEngine2027.ts`（Facade） | 持有共享状态上下文，编排子控制器并 100% 保留原有 `RefereeEngine2027` 类公开 API | ~380 |

#### 2. `backend/SimMaster.Engine/Services/EngineSessionHost.cs`（2,328 行 -> 6 个文件）
| 目标文件 | 职责边界 | 预计行数 |
|---|---|---:|
| `Services/McuHilSessionCoordinator.cs` | `StartOrRestartMcuHilUnlockedAsync`、1kHz HIL 与 60–120Hz `RunHilPublishLoopAsync`、`BuildMcuInputs`、`MapMatchSnapshotToRefereeState`、OpenOCD/VT13（L803–1597, L2036–2124） | ~480 |
| `Services/SensorsBridgeCoordinator.cs` | USB/IP 相机/串口、`ConfigureMid360BridgeUnlocked`、`TryHandleMid360BinaryFrame`、WSL 发行版探测（L344–356, L1598–1741, L1845–1945） | ~360 |
| `Services/EngineAssetLocator.cs` | `DiscoverAssets`、`DiscoverRenodeDir`、`DiscoverWebDistDir`（消除 `dist-preview` 与硬编码 `wheel_leg`）（L2171–2280） | ~140 |
| `Services/EngineEnvelopeRouter.cs` | WS 文本/二进制消息路由分发与控制器租约守卫（L312–534），同步删除 7 对旧壳别名 | ~260 |
| `Services/EngineSessionHost.cs`（Facade） | 持有子协调器、生命周期 `DisposeAsync`、全局状态快照聚合与日志封装 | ~320 |

#### 3. `web/src/ui/hud/TopScoreboardBar.tsx`（1,988 行 -> 5 个文件）
| 目标文件 | 职责边界 | 预计行数 |
|---|---|---:|
| `hud/scoreboard/ScoreboardPlatesSvg.tsx` | `SlantedGlossBar`、`OfficialOutpostRing`、`OfficialScoreboardPlateSvg`、`OfficialEconomyFortressBarSvg`（L66–470） | ~410 |
| `hud/scoreboard/RobotRosterCardItem.tsx` | `OfficialRobotRosterCardItem`（红蓝单车血条/卡槽/状态灯/悬浮触发，L471–882） | ~420 |
| `hud/scoreboard/ScoreboardPopovers.tsx` | 悬浮详情卡、右键裁判菜单、数值/回合内联编辑器（从主组件抽离） | ~360 |
| `hud/scoreboard/scoreboardHelpers.ts` | `getStandbyStandardClockText`、`formatArenaPrimaryMetric`、`resolveFortressState`、`computeAnchoredPos`（L883–939） | ~90 |
| `hud/TopScoreboardBar.tsx`（Facade） | 顶栏网格布局与交互回调装配，保持 `TopScoreboardBar` 导出不变 | ~420 |

#### 4. `web/src/render/ArenaSceneManager.ts`（1,922 行 -> 5 个文件）
| 目标文件 | 职责边界 | 预计行数 |
|---|---|---:|
| `render/arena/FloorPrintRenderer.ts` | `FloorPrintPatchJson`、`buildFloorPrintGeometry`、`createWebGlFloorPrintMaterial`、`suppressLegacyFloorMarkingsForPatches` 与贴图加载（L53–749, L1199–1282） | ~450 |
| `render/arena/ArenaEnvironmentAndLighting.ts` | `buildProceduralStudioEnvScene`、PMREM 环境贴图同步、暗棚/平地灯光模式切换、阴影锥体与 `createFallbackLabGridTexture`（L277–398, L750–767, L963–1060） | ~320 |
| `render/arena/ArenaPropMountController.ts` | `extractDevicePropJoints`、`loadAssembledProps`、前哨站/基地/能量机关/科技核心挂载与材质调优（L217–276, L1283–1484） | ~340 |
| `render/arena/ArenaStickersAndProjectiles.ts` | 赛场贴纸挂点（`buildStickerQuadMesh`, `mountArenaStickers`）与弹丸 InstancedMesh 同步（L184–216, L399–487, L1485–1555, L1804–1862） | ~310 |
| `render/ArenaSceneManager.ts`（Facade） | 场景加载生命周期、epoch 防竞态、`prepareArenaObject` 与对外更新入口 | ~380 |

#### 5. `web/src/sim/physics/MujocoDirectCore.ts`（1,775 行 -> 5 个文件）
| 目标文件 | 职责边界 | 预计行数 |
|---|---|---:|
| `sim/physics/mujocoWorkerTypes.ts` | Worker 请求/响应接口与内部关节绑定结构（L18–171） | ~160 |
| `sim/physics/mujocoSceneComposer.ts` | MEMFS 目录管理、`composeCombinedSceneXml`、肌腱清零与出生点注入（L207–339） | ~200 |
| `sim/physics/mujocoDirectController.ts` | `stepDualYawFoldDriver`、`applyDirectController`、机身直立 PD、`followAim`、`applySuspension`（L172–206, L1176–1620） | ~480 |
| `sim/physics/mujocoContactGuard.ts` | 地面高度查询、接触防穿透速度钳位、熔断保护与安全快照回滚（L914–943, L1061–1175, L1621–1723） | ~300 |
| `sim/physics/MujocoDirectCore.ts`（Facade） | `MujocoDirectEngine` 模型加载、元数据绑定、道具同步与子步进主调度 | ~450 |

#### 6. `web/src/net/UnifiedMultiplayerManager.ts`（1,773 行 -> 4 个文件）
| 目标文件 | 职责边界 | 预计行数 |
|---|---|---:|
| `net/multiplayer/roomShareAndDirectory.ts` | `encodeRoomShareCode`、`parseRoomShareCode`、`mergeRoomDirectories`、`evaluateSeatEligibility`（L87–423） | ~340 |
| `net/multiplayer/peerAuthProtocol.ts` | Auth 帧编解码、挑战-应答身份验签与 `HelloReq/Resp` 握手验证（L424–455, L1489–1633） | ~280 |
| `net/multiplayer/multiplayerStateSync.ts` | `MatchTick` / `PropPose` / `RoomMeta` / `AuthoritativeRoomCheckpoint` 合并与回放（L1634–1773） | ~240 |
| `net/UnifiedMultiplayerManager.ts`（Facade） | 房间生命周期（Host / Join WebRTC / Join LAN-WS / Leave）与传输事件编排 | ~480 |

#### 7. `web/src/net/HostMigrationController.ts`（1,640 行 -> 4 个文件）
| 目标文件 | 职责边界 | 预计行数 |
|---|---|---:|
| `net/migration/migrationFrames.ts` | 所有迁移控制帧类型与二进制编解码（L44–204） | ~170 |
| `net/migration/hostElection.ts` | 纯函数图可达性评分与确定性下一任房主选举 `electNextHost`（L205–394） | ~200 |
| `net/migration/ownerReturnVerifier.ts` | 原房主回归 `Hello -> Challenge -> Proof -> Handover` 密码学核验状态机（L1022–1279） | ~280 |
| `net/HostMigrationController.ts`（Facade） | 心跳/Checkpoint 维护、权威接管与定时器调度 | ~480 |

#### 8. `web/src/app/SimMasterRuntime.ts`（1,615 行 -> 5 个文件）
| 目标文件 | 职责边界 | 预计行数 |
|---|---|---:|
| `app/runtime/bundleCatalogResolver.ts` | 数据驱动的 arena/venue/robot -> bundleId 解析（消除硬编码 `wheel_leg`/`tunnel_sentry`）（L36–105） | ~100 |
| `app/runtime/LocalEngineBridge.ts` | `LocalEngineClient` 事件绑定、Electron SHM 桥接、GPU 偏好、SimRender 切换、日志合并导出（L355–510, L1414–1480） | ~350 |
| `app/runtime/RuntimeCommandRegistrar.ts` | `registerCommands()` 中 40+ UI 命令按域（session / multiplayer / engine / assets）模块化注册（L1032–1413） | ~380 |
| `app/runtime/RuntimeDiagnostics.ts` | `window.__SIMMASTER_DIAG__` 诊断句柄封装（仅测试/调试挂载）（L735–822） | ~120 |
| `app/SimMasterRuntime.ts`（Facade） | 启动编排 `bootstrap()`、资产加载协调与会话持久化联动 | ~450 |

#### 9. `web/src/ui/panels/SettingsOverlay.tsx`（1,579 行）+ `QuickGraphicsPopover.tsx`（525 行）-> 共享组件 + 5 个子模块
| 目标文件 | 职责边界 | 预计行数 |
|---|---|---:|
| `ui/settings/graphicsPresetUtils.ts` | **单一真源**的画质预设 `applyQualityPreset`、ISP 预设 `applyMainIsp`、真实 VSync/FPS 分离逻辑（彻底消灭两处漂移复制） | ~120 |
| `ui/settings/SettingsGraphicsTab.tsx` | 画质 Tab（后端、GPU、板材/CNC、预设、光追、主/自瞄曝光、4×资源占用条） | ~420 |
| `ui/settings/SettingsAudioTab.tsx` | 音频 Tab（补齐裁判语音音量与静音接入 `audioConfig`） | ~180 |
| `ui/settings/SettingsSystemTab.tsx` | 系统 Tab（语言、键位、身份、本地引擎/LAN、高级网络折叠区、日志与真实路径树缓存管理） | ~450 |
| `ui/settings/PauseMenuRail.tsx` | Stage 1 278px 赛场暂停栏（按 `screen` 与 `controlSource` 严格裁剪按钮） | ~160 |
| `ui/panels/SettingsOverlay.tsx`（Facade） | 组合 Stage 1 + Stage 2，主菜单直达 Stage 2（`defaultExpanded` 按上下文自动决定） | ~180 |

#### 10. `web/src/ui/panels/UnifiedMultiplayerLobby.tsx`（1,550 行 -> 5 个文件）
| 目标文件 | 职责边界 | 预计行数 |
|---|---|---:|
| `net/relayProbe.ts`（迁出 UI！） | 移出 `defaultProbeWebSocket`（消灭 UI 层直接 `new WebSocket`） | ~60 |
| `ui/panels/lobby/LobbyRoomBrowserView.tsx` | 房间列表、筛选、6 位房间号/分享码快速加入（L1059–1550） | ~420 |
| `ui/panels/lobby/JoinedRoomRosterView.tsx` | 已加入房间席位表、成员状态、房主规则与局域网二维码（L612–1058） | ~420 |
| `ui/panels/lobby/NetworkConfigDrawer.tsx` | 高级网络设置（中继池 + 穿透配置抽屉） | ~260 |
| `ui/panels/lobby/CreateRoomModal.tsx` | 独立创建房间弹窗 + 密码加入弹窗 | ~220 |
| `ui/panels/UnifiedMultiplayerLobby.tsx`（Facade） | 视图路由（`lobby` vs `room`）与共享弹窗编排 | ~180 |

#### 11. `web/src/render/RobotVisualRig.ts`（1,518 行 -> 4 个文件）
| 目标文件 | 职责边界 | 预计行数 |
|---|---|---:|
| `render/robot/RobotMaterialTextures.ts` | 程序化碳纤维/玻纤/拉丝铝贴图、板材/CNC 材质调优与盒投影 UV 合成（L133–516） | ~380 |
| `render/robot/RobotOverheadHealthBar.ts` | 头顶血条 Canvas2D 纹理与车尾灯条重绘（L517–644, L1422–1472） | ~220 |
| `render/robot/RobotPlaceholderAndStickers.ts` | 线框占位车体、装甲板数字贴纸纹理缓存、XML 枢轴解析与 LED 状态更新（L352–371, L645–736, L892–1019, L1237–1421） | ~420 |
| `render/RobotVisualRig.ts`（Facade） | `RobotVisualRigManager` Profile 加载缓存与多车实例生命周期 | ~380 |

#### 12. `web/src/input/InputAdapter.ts`（1,481 行 -> 4 个文件）
| 目标文件 | 职责边界 | 预计行数 |
|---|---|---:|
| `input/PointerCaptureController.ts` | Pointer Lock 申请/释放/回退、鼠标按键状态机、DPI 与帧率补偿灵敏度 | ~320 |
| `input/GamepadSampler.ts` | Gamepad API 轮询、径向死区与轴映射（L166–199, L1391–1481） | ~160 |
| `input/RobotActionLatchState.ts` | 轮腿三档腿高、折叠状态锁存、能量机关 F 键长按进度与能力表守卫 | ~240 |
| `input/InputAdapter.ts`（Facade） | DOM 事件挂载/卸载、热键分发与 `poll()` 聚合输出 | ~450 |

#### 13. 其余 >1,000 行热点文件精简拆解表
| 当前文件（行数） | 拆解目标（均 ≤ 450 行） |
|---|---|
| `web/src/identity/IdentityService.ts`（1,234） | 拆为 `identity/identityCrypto.ts`（PEM/SPKI/UID/签名验签 ~380）+ `identity/legacySmid1Migration.ts`（旧格式迁移 ~220）+ `identity/IdentityService.ts`（存储/Vault/服务 Facade ~420） |
| `web/src/net/ProtoCodec.ts`（1,199） | 拆为 `net/protoTypes.ts`（纯 TS 消息接口 ~580，或直接由 `pbts` 从 `proto/` 生成！）+ `net/PackedPoseCodec.ts`（22B 位姿压缩 ~200）+ `net/ProtoCodec.ts`（Envelope 编解码与版本握手 ~360） |
| `web/src/sim/combat/BallisticsEngine.ts`（1,149） | 拆为 `sim/combat/ballisticKinematics.ts`（运动学/散布/弹跳 ~240）+ `sim/combat/combatTargetBuilders.ts`（装甲板/建筑/大符靶点 ~220）+ `sim/combat/AutoAimSolver.ts`（弹道俯仰求解与预测 ~310）+ `sim/combat/BallisticsEngine.ts`（~360） |
| `web/src/ui/hud/PowerRuneAndSupplyOverlays.tsx`（1,106） | 拆为 `hud/PowerRuneHudCluster.tsx`（~420）+ `hud/SupplyExchangeModals.tsx`（~420）+ `hud/DeliveryCountdownBanner.tsx`（~120）+ 原文件作为聚合导出（~140） |
| `web/src/ui/hud/hudUtils.ts`（1,105） | 按域拆为 `hud/utils/minimapMath.ts`、`hud/utils/robotRosterMeta.ts`、`hud/utils/matchEconomyAndBuffs.ts`、`hud/utils/customUiMath.ts`，`hudUtils.ts` 保留纯 barrel `export *` |
| `web/src/sim/WebLocalSession.ts`（1,090） | 拆为 `sim/session/CombatTargetAssembler.ts`（靶点与道具帧构造 ~260）+ `sim/session/RenderFrameAssembler.ts`（渲染帧与灯条状态组装 ~260）+ `sim/WebLocalSession.ts`（步进与会话编排 ~480） |
| `web/src/ui/arena/HudConsole.tsx`（1,039） | 拆为 `arena/console/propsConsoleState.ts`（纯数据状态机与 `buildPropStatePatch` ~220）+ `arena/console/RefereeActionGrid.tsx`（~260）+ `arena/console/ArenaPropsDebugger.tsx`（~420）+ `arena/HudConsole.tsx`（折叠壳 ~140） |
| `web/src/net/RemoteRobotSyncAdapter.ts`（1,030） | 删除重复的 `DEFAULT_ROBOT_JOINT_LAYOUTS`（改读 `RobotManifestRegistry`），抽离 `sim/math3d` 共用四元数运算（消除与 `math3d.ts` 重复），主类缩至 ~450 行 |
| `web/src/ui/ArenaViewport.tsx`（1,009） | **最关键架构拆解**：将 rAF 仿真/渲染循环、Backend 生命周期、工业相机推流抽离为**无 React 依赖的 `web/src/app/ArenaViewportController.ts`（~380 行）**；将输入桥接抽离为 `ui/arena/useArenaInputController.ts`（~180 行）；将通知/HUD 状态降频订阅隔离为子组件；`ArenaViewport.tsx` 瘦身为纯视图壳（~220 行） |

---

## 二、维护门禁红线逐条核查（`AGENTS.md` 四条门禁）

### 2.1 门禁 1：硬编码车型 ID / 板型名 / `isWeb` / `isElectron` 业务分支

| # | 违背类型 | 精确位置 (`file:line`) | 问题与风险 | 整改方式 |
|---|---|---|---|---|
| G1-1 | **幽灵车型硬编码（真 Bug）** | `web/src/net/UnifiedMultiplayerManager.ts:1053, 1544`（对照 `:782, 986, 1349`） | LAN 加入和房主 Hello 握手硬编码不存在的 `'standard_infantry'`，而同文件另 3 处用 `'wheel_leg'` | 统一改为从 `RobotManifestRegistry.getDefaultProfileId()` 或 `useAppStore` 当前所选 `profileId` 读取 |
| G1-2 | **车型 ID `if` 映射** | `web/src/app/SimMasterRuntime.ts:68-69` | `if (profileId === 'wheel_leg') return 'robot_wheel_leg'; if (profileId === 'tunnel_sentry') return 'robot_tunnel_sentry';` — 新增任何自定义或第 3 款内置车型必漏 | 直接查 `asset-manifest.json` 的 `bundles` 元数据或约定 `robot_${profileId}` 校验存在性 |
| G1-3 | **UI 车型名硬编码 + 折叠检测失效 Bug** | `web/src/ui/arena/PlayerSettingsPanelView.tsx:356-359, 365-367` & `web/src/ui/arena/QuickSimPopover.tsx:86-88` | ① 手写 `profileId === 'wheel_leg' ? '轮腿步兵' : 'tunnel_sentry' ? '钻洞哨兵'` 绕过 `displayNameKey`；② 用 `/fold\|tunnel/i` 匹配 `capabilitySlots`（`catalog.ts:77` 实际为 `['Chassis','Gimbal',...]`, 根本不含 `fold`），导致钻洞哨兵的折叠能力永远判为 `false`！ | 标题统一走 `robot.displayNameOverride ?? t(robot.displayNameKey)`；折叠判定统一改读 `Boolean(robot.hasFold)`（对齐 `ArenaViewport.tsx:74`） |
| G1-4 | **轮腿专属按键提示硬编码** | `web/src/ui/common/ControlHintStrip.tsx:151-155` | 无论驾驶什么车（哪怕不能跳、无轮腿的钻洞哨兵或自定义步兵），底栏永远显示 `E 跳跃/折叠`、`Q 展开`、`Z/X/C 腿高` | 向 `ControlHintStrip` 传入 `robotCapabilities: RobotInputCapabilities`，按 `canJump / hasFold / hasLegs` 动态生成键帽 |
| G1-5 | **单机成员硬编码车型** | `web/src/ui/arena/HudRoomPanel.tsx:195` | 构造本地成员时硬编码 `profileId: 'wheel_leg'`，无视用户已切换的车型 | 改为读取 `useAppStore(s => s.selectedProfileId)` |
| G1-6 | **裁判默认车型按哨兵 ID 硬编码** | `web/src/sim/referee/RefereeEngine2027.ts:571` | `profileId: isSentryId(id) ? 'tunnel_sentry' : 'wheel_leg'` | 由 `RobotManifestRegistry` 按 `roles`（包含 `'Sentry'` / `'Infantry'`）解析默认车型 |
| G1-7 | **示波器电机节点硬编码** | `web/src/ui/panels/OscilloscopeOverlay.tsx:47-53` | `DEFAULT_MOTOR_NODES` 硬编码 5 个轮腿电机（M3508×2, GM6020×2, M2006）及坐标，切到 4 轮双云台钻洞哨兵或自定义包时完全失真 | 从当前车型的 `RobotManifest.joints` / `mounts` 动态派生 |
| G1-8 | **远端同步重复硬编码关节表** | `web/src/net/RemoteRobotSyncAdapter.ts:52-88` | 复制维护了 `wheel_leg` / `tunnel_sentry` 两套 `syncJoints` 和 `foldFollower`，与 `RobotManifestRegistry.ts` 双源并存 | 从 `RobotManifestRegistry` 动态生成 `RobotJointLayoutSpec`，删除重复静态表 |
| G1-9 | **后端遗留车型硬编码路径** | `backend/SimMaster.Core/AssetSlotLocator.cs:20-21, 135-136` & `backend/SimMaster.Engine/Services/EngineSessionHost.cs:2202-2203` | `WheelLegRobotJsonPath` / `WheelLegRobotXmlPath` 按 `wheel_leg` 命名并硬编码扫描 | 统一经由 `RobotVehicleCatalog.For(_assets)` 枚举全部 `assets/robots/*/robot.json`，删除 `WheelLeg*` 专属字段 |
| G1-10 | **散落探测 `window.simmasterDesktop?.isElectron`** | `ArenaViewport.tsx:216`、`ControlHintStrip.tsx:42-43`、`SimMasterRuntime.ts:177,362,399,442,481,1069,1430,1439`、`LocalEngineClient.ts:182` | 4 个文件 12 处散落访问全局桌面壳对象，且 `ControlHintStrip` 和 `ArenaViewport` 复制了两份一模一样的全屏切换函数 | 封装单一 `web/src/app/PlatformShellAdapter.ts`（统一全屏、GPU 偏好、SHM 桥），UI 组件仅调用 `commands.toggleFullscreen` 或读 `capabilities` |

### 2.2 门禁 2：渲染严格抽象（`IRenderBackend`）

- **直接违规**：`web/src/ui/ArenaViewport.tsx:17` 导入了 `ThreeJsRenderBackend`，并在 `ArenaViewport.tsx:731` 写：
  ```ts
  if (!(backend instanceof ThreeJsRenderBackend)) return;
  const src = backend.getIndustrialCameraSource();
  ```
  然而 `getIndustrialCameraSource()` 早已是 `IRenderBackend` 的标准接口方法（同一文件第 476 行就直接调用了 `backend.getIndustrialCameraSource()` 而无需 `instanceof`！）。
- **修复**：删除 `ThreeJsRenderBackend` 导入和第 731 行 `instanceof` 检查，直接 `const src = backend?.getIndustrialCameraSource();`（纯 2 行改动，零风险）。

### 2.3 门禁 4：同源协议一致性、旧壳残留、死代码与循环依赖

#### A. 本地引擎 WS 协议严重失步（**实时生产故障**）
1. **状态推送名不一致（100% 丢包）**：`EngineSessionHost.cs` 在 7 处（`L561, 604, 663, 665, 699, 724, 742`）发送 `"engine.statePush"`，而 `web/src/net/LocalEngineClient.ts:739` 只监听 `case 'engine.state':`！
2. **局域网中继帧名不一致（100% 丢包）**：`EngineSessionHost.cs:1791, 1795` 发送 `"net.relayFrame"`，而 `LocalEngineClient.ts:762` 只监听 `case 'net.relay':`！
3. **新增 MCU HIL 协议前端零契约**：`EngineSessionHost.cs` 已实现 `mcu.startHil` / `mcu.stopHil` / `mcu.hilPose` / `mcu.hilStatus` / `sim.propSync` / `sim.remotePoses` / `sim.refereeSync` 及 `SMLD` 二进制帧（`L344, 417-441, 836, 1190, 1284`），但 `web/src/contracts/LocalEngineProtocol.ts` 既没有 `type` 联合枚举（仅 `type: string`），也没有对应 Payload 接口，`LocalEngineClient.ts` 也无任何处理分支！
4. **后端保留 7 对旧壳消息别名**（直接违反“同次删除旧壳”）：`EngineSessionHost.cs:417-500` 同时接受 `net.relayFrame`/`net.relay`、`render.simRenderConfigure`/`simrender.configure`、`lan.webServerToggle`/`lan.webserver.toggle`、`logs.bundleRequest`/`logs.bundle`、`mcu.startHil`/`mcu.startSession`、`mcu.stopHil`/`mcu.stopSession`、`sim.refereeSync`/`sim.matchSnapshot`。

#### B. 静态分析检出的结构与死代码清单
| 类型 | 精确位置 (`file:line`) | 详情 |
|---|---|---|
| **模块循环依赖** | `web/src/app/SessionPersistence.ts` ↔ `web/src/store/types.ts` | 双向类型/实现环依赖；将 `BootRestoreDecision` 等持久化类型上移到 `web/src/contracts/` 即可打破 |
| **死代码 / 零引用文件** | `backend/SimMaster.Core/ArenaTunnel.cs`（34 行）、`backend/SimMaster.Core/TaskExtensions.cs`（23 行） | 全 `backend/` 零引用，属于旧版 Avalonia 迁移残留，可直接清理 |
| **无用生产导出** | `web/src/app/SessionPersistence.ts:11,12,312,460`；`web/src/ui/ArenaViewport.tsx:66,85` | `SESSION_STORAGE_KEY`、`DEFAULT_SESSION_MAX_AGE_MS`、`parsePersistedSession`、`clearPersistedSession` 仅测试或无引用；`resolveRobotInputCapabilities` / `derivePenaltyScreenState` 应迁入纯逻辑模块而非挂在组件文件导出 |
| **死 i18n 词条** | `web/src/i18n/fallbackDictionary.ts` | 316 个 `web.*` 词条中 **223 个（70.6%）生产代码零引用**，同时 12 个主力 UI 文件（`SettingsOverlay` 154 行、`hudUtils` 86 行、`HudConsole` 83 行、`PlayerSettingsPanelView` 72 行、`HudRoomPanel` 69 行等）全部硬编码中文、0 次调用 `t()` |
| **残留旧路径 `dist-preview` / `backend/build` / 个人绝对路径** | `AGENTS.md:27`；`scripts/visual-parity-audit.mjs:93,161`；`scripts/package-desktop.mjs:217,224,229`；`EngineSessionHost.cs:2235,2257`；`SimMaster.ps1:99`；`SimMaster.sh:104`；`scripts/verify-e2e.mjs:39` | `publish-preview.mjs` 与 `preview-server.mjs` 已迁至 `tmp/preview/web`，但上述 6 处仍指向已废除的 `dist-preview` 或旧 `build/`；`verify-e2e.mjs:39` 写死本机路径 `E:\rm\code\potential\SimMaster\tools\windows\dotnet\dotnet.exe` |
| **资产加载与 CDN 缓存 Bug** | `web/src/render/AssetModelLoader.ts:16`；`functions/_headers:8-9` | ① `KNOWN_WEBP_CONVERTED_TEXTURE_RE` 仍匹配 `floor-print.png`，触发多余 `.webp` 404；② `functions/_headers` 对 `/assets/*` 设 `immutable` 1 年强缓存，与不带哈希的游戏 3D 资产（`field.glb` / `robot.json`）冲突 |

### 2.4 门禁 3/4：视图与逻辑耦合 + “空转假控件”清查

1. **`ArenaViewport.tsx`（1,009 行，109 Hooks）**：直接运行 60–120 FPS `requestAnimationFrame` 仿真与渲染循环（`L504-644`）、直接调用 `simMasterRuntime.localEngine.sendSimInput` 与 `sendSmicFrame`（`L480, 580`）、直接在 25 Hz 定时循环里向 Zustand 与本地 `useState` 写入 `matchSnapshot` / `minimapRobots` / `observerPose` 导致整个 HUD 树每秒重渲染 25 次，且完全无法无头测试。
2. **`UnifiedMultiplayerLobby.tsx:49-78`**：React 组件内直接手写 `new WebSocket(url)` 探测中继延迟，应抽离为 `web/src/net/relayProbe.ts`。
3. **`SettingsOverlay.tsx` 与 `QuickGraphicsPopover.tsx` 逻辑双份复制且已漂移**：
   - `applyQualityPreset` 在两文件重复（`QuickGraphicsPopover.tsx:78-115` vs `SettingsOverlay.tsx:249-256`）；
   - `applyMainIsp` 在 `QuickGraphicsPopover.tsx:117-125` 会同步调整 `exposureEv/contrast/saturation/bloomStrength`，而 `SettingsOverlay.tsx:764` 只改 `ispProfile`，导致两处切同一个成像预设呈现不同画面！
   - 两处都复制了**错误的垂直同步开关**（`QuickGraphicsPopover.tsx:253-258`、`SettingsOverlay.tsx:547-550`）：开 VSync 强行改 `maxFps: 60`，关 VSync 强行改 `maxFps: 120`。
4. **未接线的“空转假控件”汇总（极易欺骗用户与测试）**：
   - `SettingsOverlay.tsx:1058-1087`：`refereeVoiceVolume` / `voiceMuted` 纯本地状态，拉滑块无任何效果、关面板即重置；
   - `QuickSimPopover.tsx:80-82, 577-588, 626-640`：`mouseSensitivity`、`supplyVoltage`、`batteryResistanceMohm` 纯本地状态，从未传入 `InputAdapter` 或后端；`params` 也是本地 state，重开弹窗即丢；
   - `PlayerSettingsPanelView.tsx:98-106` -> `ArenaViewport.tsx:774-789`：用户调节的 `sensitivity`、`chassisPriority`、`weaponPriority`、`heatLimit`、`initialAmmo`、`spawnSlotIndex` 在点击「登录战车 / 应用设置」时被全部静默丢弃；底栏在纯网页无相机时硬编码假 **`24.0 Mbps`**（`L636`）和假绿色连接灯（`L216`）；
   - `OscilloscopeOverlay.tsx:105-109, 817-909`：整个 Tab 2「3D 位置指示」全部开关和点击聚焦电机均为纯本地 `useState`，对 3D 视口零作用；Tab 1 硬编码假 **`1000 Hz`** IMU 与 **`500 Hz`** 电机闭环（`L705-712`）。

---

## 三、面向用户交付物全仓复查（去 AI 味 / 去历史痕迹 / 去协议词 / 堵模式泄露）

### 3.1 重复按钮与二次点击陷阱

| 场景 | 精确位置 (`file:line`) | 现状缺陷 | 修正建议 |
|---|---|---|---|
| **主菜单点「设置」要连点两次** | `MainMenuPanel.tsx:150-153` -> `App.tsx:53-61` -> `SettingsOverlay.tsx:108, 337-408` | 点主菜单「系统设置」后 `expanded` 默认 `false`，先弹出赛场 Pause Rail，显示荒谬的「继续仿真 (ESC)」「战车与席位 (P)」「返回主菜单」，必须再点「系统设置 ▸」才看到设置 | `App.tsx` 传入 `defaultExpanded={screen !== 'arena'}`；非赛场模式隐藏左侧赛场 Pause Rail（或直接打开居中 3-Tab 设置窗） |
| **「完整设置」按钮同样落入二次点击陷阱** | `QuickSimPopover.tsx:664-671` | 点「战车与操控」里的「完整设置」只调用 `openOverlay('settings')`，仍停在 Stage 1 Pause Rail | `openOverlay('settings', { expanded: true })` 直达 Stage 2 |
| **Splash 死快捷键提示** | `SplashView.tsx:383` + `ControlHintStrip.tsx:136` + `App.tsx:68-78` | 加载屏底栏显示 `[R] 就绪后接入赛场`，但 `App.tsx` 从未传入 `readyToEnter` / `onEnter`，按 R 毫无反应 | 加载态 `context="splash"` 在非 `readyToEnter` 时隐藏 `[R]` 提示，或仅在就绪可交互时展示 |
| **主菜单设置入口重叠** | `MainMenuPanel.tsx:146-154` + `ControlHintStrip.tsx:127-130` | 左侧有「系统设置」，底栏 `ESC 菜单` 也打开同一个 `SettingsOverlay`（且进入 Pause Rail） | 主菜单底栏去掉冗余 `ESC 菜单`（或明确标为 `ESC 设置` 且直达 Stage 2） |

### 3.2 模式不匹配的控件泄露全仓清查（举一反三！）

| 泄露类别 | 精确位置 (`file:line`) | 泄露内容 | 正确门控条件 |
|---|---|---|---|
| **1. 普通直控/主菜单泄露 `VT13 遥控器`** | `SettingsOverlay.tsx:86, 385-397`；`ArenaViewport.tsx:271`；`InputAdapter.ts:1212` | `SimMasterRuntime.ts:1282-1284` 显示 VT13 **仅通过本地引擎 `mcu.vt13` 生效**；在键鼠直控或主菜单打开完全无用 | 仅在 `screen === 'arena' && controlSource === 'mcu' && capabilities.canRunRenodeMcu` 时展示按钮与允许热键打开 |
| **2. 单机模式泄露多人房间/房主控件** | `SoloSetupPanel.tsx:372, 497-598`；`HudRoomPanel.tsx:184-798` | ① `SoloSetupPanel` 在 `mode === 'solo'` 时右侧仍显示「公平竞技与房主规则 / 跟随房主战车参数」、左侧显示「人数上限 14 人」；② 单机局内 `HudRoomPanel` 展开仍是完整多人「房间成员/搜索玩家 ID/局域网多网卡二维码（生成无意义 `localhost` 二维码）」 | 单机模式隐藏「跟随房主参数/人数上限/成员搜索/二维码」；`HudRoomPanel` 在 `!currentRoom` 时仅展示精简单机信息或快捷切场地/邀请建房入口 |
| **3. 非房主联机成员权限全泄露（严重）** | `ArenaViewport.tsx:830-950` -> `ArenaHudRoot.tsx:100,142`、`TopScoreboardBar.tsx:1016`、`HudConsole.tsx` | `ArenaViewport` 未传 `canManageRoom`（默认 `true`），普通队员拥有全图视野、右键裁判改分、免疫黄牌黑屏，且默认展开完整 `HudConsole` | 从 `currentRoom` 与 `roomMembers` 推导真实 `canManageRoom` 并传入 `ArenaHudRoot`；非房主/非管理员隐藏或锁定 `HudConsole` 与右键改分 |
| **4. 纯网页无本地引擎泄露桌面/硬件控件** | `MainMenuPanel.tsx:148`；`QuickGraphicsPopover.tsx:135, 199-203`；`QuickSimPopover.tsx:399-467`；`PlayerSettingsPanelView.tsx:604-649`；`OscilloscopeOverlay.tsx:652-805` | 纯网页无硬件光追却显示「画质与光追」；无本地引擎却展开整块「WSL2 发行版 / 海康 U3V（未禁用！）/ 虚拟串口 CDC / MID-360 雷达」和图传状态条 | 纯网页文案去掉「光追」字样；未连接本地引擎时折叠算法外设区为一行精简提示，并补齐所有子控件 `disabled`；禁止渲染假 `24.0 Mbps` 与假 `1000 Hz` |
| **5. 观战/非轮腿机型泄露驾驶专属提示** | `ControlHintStrip.tsx:151-155`；`ArenaViewport.tsx:969-980` | 钻洞哨兵等无腿/不可跳车型仍展示 `E 跳跃/折叠`、`Z/X/C 腿高` | 按当前车型的 `RobotInputCapabilities` 条件渲染键帽 |
| **6. 赛场外泄露赛场专属诊断工具** | `SettingsOverlay.tsx:371-383`；`App.tsx:63-64` | 主菜单/大厅 Pause Rail 可打开「实时示波器」与「VT13」 | 仅在 `screen === 'arena'`（VT13 另需 `mcu` 模式）允许打开 |

### 3.3 技术协议词、历史纠偏痕迹与“AI 解释型文案”清查

| 类别 | 精确位置 (`file:line`) | 违规原文 | 面向玩家替换建议 |
|---|---|---|---|
| **暴露协议 Scheme** | `CapabilityGateBadge.tsx:92, 95`；`fallbackDictionary.ts:56, 421` | `唤醒本地引擎 (simmaster://)` / `simmaster://` | 改为 `启动桌面版` / `连接本地引擎` |
| **暴露存储/渲染内部词** | `SettingsOverlay.tsx:480-493, 1454, 1516-1529`；`hudUtils.ts:981-983`；`fallbackDictionary.ts:218-219` | `IndexedDB 条数`、`SHM`、`Three.js WebGPU`、`Three.js WebGL2`、裸 `bundleId`（如 `shared_arena_textures`） | 改为 `本地日志条数`、`本地渲染`、`现代显卡加速 (WebGPU)` / `兼容模式 (WebGL2)`；缓存列表改为可读分类或相对路径树 |
| **暴露底层联机协议词** | `UnifiedMultiplayerLobby.tsx:210,223,233-234,281,393,518-597,740,1170,1192,1197`；`SoloSetupPanel.tsx:355-357`；`SettingsOverlay.tsx:1286-1391`；`arenaTheme.tsx:503-514`；`fallbackDictionary.ts:71,105,113-115,135-143` | `公网 WebRTC`、`离线局域网 mDNS`、`IPv4打洞/STUN`、`Relay / TURN`、`Coturn static-auth-secret`、`MQTT / Nostr`、`WebSocket URL must start with...` | 主界面统一用玩家语言：`公网联机`、`局域网联机`、`直连` / `中继加速`、`高级网络设置`；把 STUN/TURN/Coturn/MQTT/Nostr 收进“高级/自建节点”折叠抽屉 |
| **暴露后端工具与开发路径** | `SimMasterRuntime.ts:1051`；`QuickSimPopover.tsx:122`；`PlayerSettingsPanelView.tsx:424,433`；`SoloSetupPanel.tsx:419`；`fallbackDictionary.ts:99-100,318`；`CapabilityGateBadge.tsx:39` | `本地桌面离线包路径：release/win-x64/SimMaster.exe（含便携 Renode）`、`Renode 1.17.1`、`SimMaster.Engine`、无效链接 `github.com/SimMaster/SimMaster-Web/releases/latest` | 面向普通玩家统一表述为 `本地桌面端` / `真机固件仿真`；移除硬编码的内部开发路径与无效外链 |
| **历史版本痕迹 + 术语打架** | `IdentityModal.tsx:180,213,341,347`；`SettingsOverlay.tsx:1182,1222`；`PhysicsBridge.ts:43` | `兼容导入旧版 SMID-1 身份码`、`PKCS#8 PEM`（而设置页叫 `玩家身份码`/`私钥码`）、`物理引擎 (MuJoCo WASM) 加载失败` | 去掉「旧版」二字（写 `支持 .pem 密钥文件或身份码导入`）；全站统一称「选手身份密钥」；物理报错改为 `物理仿真初始化失败：...` |
| **AI 解释型啰嗦文案** | `OscilloscopeOverlay.tsx:800, 865`；`ArenaViewport.tsx:177`；`SettingsOverlay.tsx:1540-1542` | `当前为键鼠直控模式；已启用内部 500 Hz 物理与裁判总线（IMU / Motor 虚拟链路正常）`、`（右手 Z-up，单位米）`、三行长句解释清缓存 | 精简为短句或直接展示状态标签；坐标系单位等开发者说明放 tooltip 或文档 |
| **README / CLI 复查** | `README.md`；`SimMaster.ps1`；`SimMaster.sh`；`SimSensors.py` | `README.md` 客观干净，但未提及唯一体验入口 `./SimMaster.ps1` / `./SimMaster.sh`；`SimSensors.py` 客观专业，仅需随根目录保持精简；`SimMaster.ps1:99` / `SimMaster.sh:104` 仍清理已废除的 `backend/build` 与 `dist-preview` | `README.md` 快速开始首行补充 `.\SimMaster.ps1` / `./SimMaster.sh`；清理两脚本的过时目录项 |

---

## 四、AI 协作基础设施与 `MODULE.md` / `scripts/` 规范核查

### 4.1 `MODULE.md` 覆盖现状（严重缺失，影响跨会话/跨模型接棒）

当前全仓仅 **7 个旧 `backend/` 子目录**存在 `MODULE.md`（长度 3–11 行，风格优秀），**整个 `web/`、`desktop/`、`backend/SimMaster.Engine/`、`scripts/`、`proto/`、`functions/` 的覆盖率为 0%**。新接手的 AI（包括切换 GPT）需要反复 `grep` 和读上千行文件才能理清入口、边界与依赖方向。

**建议补齐的 15 份 `MODULE.md`（每份严控 ≤ 40 行，含「职责边界 / 关键文件入口 / 依赖方向 / 禁止事项」）**：
1. `web/src/app/MODULE.md`（运行时编排、命令注册、会话持久化与 `ViewportController`）
2. `web/src/contracts/MODULE.md`（跨端唯一 TS 契约、能力表、`IRenderBackend`、本地引擎 WS 协议）
3. `web/src/store/MODULE.md`（Zustand 状态切片、目录默认配置与无循环依赖边界）
4. `web/src/render/MODULE.md`（`IRenderBackend` 实现、`ThreeJsRenderBackend`、场景/战车/道具/工业相机流与 `SimRender` SHM）
5. `web/src/sim/MODULE.md`（`WebLocalSession`、`mujoco-js` Worker 物理、2027 裁判、弹道与自瞄、相机状态机）
6. `web/src/net/MODULE.md`（`UnifiedMultiplayerManager`、WebRTC/LAN-WS、房主迁移、`ProtoCodec`、`LocalEngineClient`）
7. `web/src/input/MODULE.md`（`InputAdapter`、键鼠/触控/手柄采样与指针捕获）
8. `web/src/identity/MODULE.md`（Ed25519 PKCS#8 PEM 私钥、12 位 UID、Vault 与挑战签名）
9. `web/src/assets/MODULE.md`（`AssetManager`、CacheStorage/OPFS 分阶段加载与 SHA-256 校验）
10. `web/src/i18n/MODULE.md` + `web/src/audio/MODULE.md` + `web/src/logging/MODULE.md`（合并或各自 ≤ 25 行）
11. `web/src/ui/MODULE.md`（视图目录分层：`panels/`、`arena/`、`hud/`、`common/`、`mobile/` 及严禁含步进/网络逻辑红线）
12. `desktop/MODULE.md`（Electron 主进程、EcoQoS 禁用、`simmaster://` 深链、`koffi` SHM 桥与 `electron-builder`）
13. `backend/SimMaster.Engine/MODULE.md`（WS 服务、控制租约、MCU HIL 协调、外设桥、LAN 服务与协议清单）
14. `scripts/MODULE.md`（构建/打包/资产/预览脚本职责与严禁打入发布包红线）
15. `functions/MODULE.md`（Cloudflare Pages `_headers` 缓存边界与临时 TURN 签发模板）

### 4.2 `scripts/` 目录瘦身与归位审查

当前 `scripts/` 共 11 个文件（总计 4,900+ 行），已明显混入巨型验证/对比脚本：

| 文件 | 行数 | 归属判定与处理建议 |
|---|---:|---|
| `scripts/build-engine.mjs` | 198 | **保留**（长期维护的 RID 隔离 `.NET` 构建编排） |
| `scripts/gen-proto.mjs` | 45 | **保留**（`proto/` -> TS descriptor 单源生成） |
| `scripts/preview-server.mjs` / `publish-preview.mjs` | 205 / 96 | **保留**（常驻 18080 体验服编排） |
| `scripts/assets/*`（3 文件） | 571 | **保留**（声明式资产管线，或随文档明确为离线构建工具） |
| `scripts/package-desktop.mjs` | **991** | **瘦身**：清除过时的 `dist-preview/*` 探测（`L217,224,229`），并将 200 行手写 fallback assembler 与 `electron-builder` 桥拆分为子模块 |
| `scripts/visual-parity-audit.mjs` | **1,680** | **迁出 `scripts/`**：属于一次性/阶段性原版视觉对拍工具，且仍默认指向 `dist-preview/web`（`L93,161`），建议迁至 `tests/parity/` 或归档至 `tmp/` |
| `scripts/stitch-parity-sheets.py` | **858** | **迁出 `scripts/`**：与 `visual-parity-audit.mjs` 配套的拼图脚本，同迁 `tests/parity/` 或 `tmp/` |
| `scripts/verify-e2e.mjs` | **507** | **修复并迁至 `tests/e2e/`**：立刻修复第 39 行硬编码的个人路径 `E:\rm\code\potential\SimMaster\tools\windows\dotnet\dotnet.exe`（复用 `build-engine.mjs` 的动态探测逻辑） |

---

## 五、可执行重构排期（按 ROI = 收益 / 风险 分级）

### P0：立即顺手清零（高确定性、极低风险、立刻修复真实故障）

1. **修复本地引擎 WS 协议失步并补跨端契约单测**：统一 `LocalEngineClient.ts:739,762` 监听 `'engine.statePush'` / `'net.relayFrame'` 并补齐 `mcu.hilStatus` / `mcu.hilPose` 契约定义；同步清理 `EngineSessionHost.cs:417-500` 的 7 对旧壳别名，新增 TS↔C# 消息名一致性测试。
2. **清除幽灵车型与折叠检测 Bug**：将 `UnifiedMultiplayerManager.ts:1053,1544` 的 `'standard_infantry'` 改为默认注册车型；将 `QuickSimPopover.tsx:86-88` 与 `PlayerSettingsPanelView.tsx:365-367` 的 `/fold|tunnel/` 正则改为 `Boolean(robot.hasFold)`；修复 `HudRoomPanel.tsx:195` 硬编码 `'wheel_leg'`。
3. **修复联机权限泄露与二次点击陷阱**：`ArenaViewport.tsx` 计算真实 `canManageRoom` 并传入 `ArenaHudRoot`（同步门控 `HudConsole`）；`App.tsx` 给 `SettingsOverlay` 传 `defaultExpanded={screen !== 'arena'}`，非赛场态隐藏赛场 Pause Rail；修复 `QuickSimPopover`「完整设置」直达 Stage 2。
4. **清除模式越权控件与假控件**：
   - `VT13` 严格限制仅 `arena + mcu + canRunRenodeMcu` 可见及响应热键；
   - 单机模式收敛 `SoloSetupPanel` 与 `HudRoomPanel` 的多人/房主控件；
   - `ControlHintStrip` 按当前车型能力动态显示键帽，去掉 Splash 死 `[R]` 提示；
   - 修复 VSync 篡改 `maxFps`、补接或移除 `SettingsOverlay`/`QuickSimPopover`/`PlayerSettingsPanelView`/`OscilloscopeOverlay` 中 6 处未接线空转状态及假 `24.0 Mbps` / `1000 Hz`。
5. **修复 4 处低成本工程隐患**：
   - 删除 `ArenaViewport.tsx:17,731` 的 `instanceof ThreeJsRenderBackend`（恢复门禁 2 零违规）；
   - 修复 `AssetModelLoader.ts:16` 误重写 `floor-print.png` 为 `.webp`；
   - 修复 `functions/_headers:8-9` 永久缓存撞车（对游戏资产采用 `?v=<sha8>` 或独立前缀）；
   - 清理 `AGENTS.md:27`、`EngineSessionHost.cs:2235,2257`、`package-desktop.mjs:217-229`、`visual-parity-audit.mjs:93,161`、`SimMaster.ps1:99`、`SimMaster.sh:104` 残留的 `dist-preview` / `backend/build`，并修复 `verify-e2e.mjs:39` 硬编码 `E:\rm\...` 路径。
6. **面向用户文案“去协议词/去历史痕迹”清扫**：清理 `simmaster://`、`IndexedDB`、`SHM`、`Three.js`、`Renode 1.17.1`、`旧版 SMID-1`、`release/win-x64/SimMaster.exe` 弹窗、假 GitHub 外链，将 `WebRTC/mDNS/STUN/TURN/Coturn` 收敛至“高级网络设置”折叠区。
7. **补齐 15 份 ≤40 行 `MODULE.md`**：让任何新会话/跨模型 AI 30 秒零幻觉定位全仓模块。

### P1：下一波架构拆解（显著降低 AI 维护心智负担与回归风险）

1. **拆分前端前 5 大巨型文件**（严格按 1.2 蓝图，保留原入口导出兼容）：
   - `ArenaViewport.tsx` -> 抽离无头 `ArenaViewportController.ts`（达成门禁 3 无头可测 + 消除 25Hz 全 HUD 重渲染）；
   - `RefereeEngine2027.ts`（3,226 行）-> 7 个单职责子模块；
   - `SettingsOverlay.tsx` + `QuickGraphicsPopover.tsx` -> 共享画质预设/控件 + 4 个 Tab 子组件；
   - `TopScoreboardBar.tsx`（1,988 行）-> 5 个子组件；
   - `ArenaSceneManager.ts`（1,922 行）& `RobotVisualRig.ts`（1,518 行）-> 各自 4–5 个单职责模块。
2. **拆分后端 & 网络核心巨型文件**：
   - `EngineSessionHost.cs`（2,328 行）-> `McuHilSessionCoordinator` / `SensorsBridgeCoordinator` / `EngineEnvelopeRouter` / `EngineAssetLocator`；
   - `UnifiedMultiplayerManager.ts`（1,773 行）、`HostMigrationController.ts`（1,640 行）、`SimMasterRuntime.ts`（1,615 行）、`MujocoDirectCore.ts`（1,775 行）、`InputAdapter.ts`（1,481 行）；
   - 抽离 `PlatformShellAdapter.ts` 消灭 12 处散落 `window.simmasterDesktop` 访问，打破 `SessionPersistence` ↔ `store/types` 循环依赖。
3. **完成 i18n 双语闭环并清理死词典**：将 `SettingsOverlay`、`HudConsole`、`PlayerSettingsPanelView`、`HudRoomPanel`、`QuickSimPopover`、`QuickGraphicsPopover`、`TopScoreboardBar`、`OscilloscopeOverlay` 全面接入 `t()`，同时删除或复用 `fallbackDictionary.ts` 中 223 个孤立死词条。
4. **收编 `scripts/`**：将 `visual-parity-audit.mjs`、`stitch-parity-sheets.py`、`verify-e2e.mjs` 移至 `tests/`，删除 `backend/SimMaster.Core/ArenaTunnel.cs` 与 `TaskExtensions.cs`。

### P2：长期自动化防退化门禁（让“不长出新屎山”变成机器强制约束）

1. **单文件行数与复杂度 CI 守卫**：在 `pnpm run web:test` 中增加轻量 AST/正则检查（新增文件 >500 行报错，存量巨型文件只降不升；禁止 `web/src/ui/**` 导入 `three`/`ThreeJsRenderBackend` 或 `new WebSocket`）。
2. **协议单一真源自动化**：`ProtoCodec.ts` 的 700 行手写接口改为 `proto/` 自动生成类型；`LocalEngineProtocol.ts` 与 `EngineProtocol.cs` 共享一份 `proto/local-engine-messages.json`（或双向契约测试）校验所有 WS 消息名 100% 匹配。
3. **i18n 与文案门禁单测**：自动校验 `fallbackDictionary.ts` 中英键集一致、无零引用死键、面向玩家默认文案不含 `simmaster://` / `IndexedDB` / `旧版` / `原版` 等禁词。
4. **Git 资产与 `RemoteRobotSyncAdapter` 统一**：清理重复车型关节表（全部单源读 `RobotManifestRegistry`），按 `CORRECTION-LEDGER.md` 推进大体积压缩资产出主仓或 LFS 治理。
