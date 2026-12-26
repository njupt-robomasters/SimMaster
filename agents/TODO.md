# SimMaster 活跃待办清单（TODO）

> **导航**：全局铁律与发版红线已下沉至 [AGENTS.md](../AGENTS.md) 与 [协作与验证铁律](shared/workflow.md)；技术契约见 [contract.md](shared/contract.md)；领域约定见各域 `notes/conventions.md`；已完成历史全部归档至各领域 `archive/` 与 [REPORT.md](REPORT.md)。  
> **本清单仅保留当前真正未闭环事项**（五态：`🔄 进行中` ｜ `❓ 待确认` ｜ `⏳ 待完成`）。

---

## 一、当前版本基线

- **版本基线**：`0.1.0` 主线（预发布 `v0.1.0-alpha.4`、`v0.1.0-alpha.5` 均已全绿通过云端 CI + GitHub Pre-release + Cloudflare Pages `https://preview.simmaster.pages.dev/`；本次收尾发布 `v0.1.0-alpha.6`；CI 与 Release 已拆分为 `.github/workflows/ci.yml` 和 `.github/workflows/release.yml`）。
- **已完成归档**：Wave 1–7D、`WT-1..WT-92` 及 `pvision` `PV-W1..W5`（RTX 3060 CUDA 加速 + 5 路清理重构）均见 [REPORT.md](REPORT.md) 与下方各领域档案。

---

## 二、高优先级待修复 / 交接未完成项（⏳ 待完成）

### 1. 本轮实测新发现缺陷（最高优先）
- [⏳ 待完成] **【工单 MP-1】刷新页面 / 关闭浏览器重开恢复最后页面、联机房间与最后登录机器人席位**：
  - **现象**：① 联机中刷新浏览器（含移交房主后变为管理员的成员）会直接退回单机模式；② 房主或成员关闭浏览器再重开会回到起始主菜单，无法自动回到之前的房间；③ 最后一次登录的机器人席位未跨重开记忆。
  - **精确根因**：
    - `web/src/app/SessionPersistence.ts`（L470–L526）仅把 `SIMMASTER_SESSION_V2` 存 `sessionStorage` 且强门禁 `isReloadNavigation()`，关闭重开必然丢弃最后页面与房间状态；
    - `web/src/app/SimMasterRuntime.ts`（L1185–L1244）在 `instant-restore` 恢复 `arena` 时无条件调用 `handleStartSolo(...)`，完全未消费已保存的 `roomCode` / `wasRoomOwner` 自动回房。
  - **执行建议**：
    - 将「最后页面状态 + 最后联机房间（`roomCode`/`roomName`/`wasRoomOwner`/`savedAtMs`）+ 最后一次登录的机器人席位（`selectedProfileId`/`selectedTeam`/`selectedRobotId`/`controlSource`/`cameraMode`）」持久化到 `localStorage`（仅在用户**主动**点退出房间/返回主菜单时清除 `lastRoom`，刷新或关闭窗口保留）；
    - 刷新/重开时若存在有效期内 `lastRoom`：先按上次赛场与席位加载并后台发起 `joinRoomByCode` 自动重连（原房主自动衔接 `owner-return` 恢复房主权限，普通成员/移交后的管理员无缝回房并尝试恢复上次登录的机器人席位，席位被占则优雅退观战；若房间已解散/超时则温和提示并回落）；
    - 需同步补齐快速刷新重连的 `DUPLICATE_IDENTITY` 宽限窗，避免同身份秒刷时被旧连接未断开误拒；同时注意多开同浏览器标签页防抢房/防覆盖（例如 Tab 级 `sessionStorage` 优先、跨重开才回退 `localStorage`）。
- [⏳ 待完成] **【工单 MP-2】移交房主弹出矛盾双弹窗（“移交成功”+“原房主已重连”）& 右键机器人补齐“移交房主”**：
  - **精确根因**：
    - `HostMigrationController.ts`（L238–L300）`transferAuthorityToPeer()` 复用了 `owner-return` 的 `host_handover_snapshot` 通道并把 `originalHostPublicId` 改写为新房主；
    - 新房主在 `ownerReturnVerifier.ts`（L749–L752）收到后无条件发射 `'owner-return-completed'` 并广播 `host_claim`，原房主及其他成员在 L390 因 `claimedByPublicId === originalHostPublicId` 同样判成 `'owner-return-completed'` → `RuntimeCommandRegistrar.ts` L1428 弹出「原房主已重连并恢复房主权限」，叠加 `HudRoomPanel.tsx` L573 手动弹的「已将房主权限移交至 XX」，导致矛盾双弹窗；
    - `web/src/ui/hud/scoreboard/RobotPrecisionRefereeMenu.tsx`（L310–L350）成员管理区目前只有「设为/撤销管理员」和「踢出战车」，缺少「移交房主」。
  - **已确认**：代理房主移交后接任者仍为代理房主，原房主保留验签回归资格。正式房主主动移交时永久归属变更。
  - **执行建议**：
    - 在 `host_handover_snapshot` / `host_claim` 增加显式区分字段（如 `transferKind: 'voluntary-transfer' | 'owner-return'`）并引入独立事件 `'host-transferred'`，将「主动移交」与「断线回归」彻底解耦；由单一事件源按角色（原房主/新房主/其他成员）各自仅弹 1 条精准中文提示，删除 `HudRoomPanel.tsx` 重复手动 `pushToast`；
    - 在 `RobotPrecisionRefereeMenu.tsx` 与 `ArenaViewport.tsx` 扩展 `onMemberAction` 支持 `'transfer-host'`，当本地是房主且右键其他在线成员操控的战车时显示「移交房主」。
- [⏳ 待完成] **【工单 MP-3】授予 / 撤销管理员时通知当事成员**：
  - **精确根因**：`HudRoomPanel.tsx`（L551）与 `ArenaViewport.tsx`（L1021）仅在操作者（房主）本地弹 Toast；被设/被撤销成员在 `RuntimeCommandRegistrar.ts` `bindMultiplayerStoreSync` 收到 `mpSnap.members` 更新后未做 `isAdmin` 状态跃迁检测。
  - **执行建议**：在 `bindMultiplayerStoreSync` 中按 `roomId` 追踪本地成员上一次的 `{ isOwner, isActingHost, isAdmin }`（忽略首次入房初始化及移交房主降级），当同房间内 `isAdmin` 从 `false → true` 弹「房主已将你设为管理员」，`true → false` 弹「你的管理员权限已被撤销」（覆盖单个操作与「一键撤销全部管理员」）。
- [⏳ 待完成] **【工单 MP-4】联机 BGM 播放时间轴同步与时钟漂移平滑缩放（`playbackRate` 追赶）**：
  - **精确根因**：`SimMasterRuntime.ts`（L1440–L1506）`syncBgmForCurrentContext()` 仅在 `MatchStage` 切换瞬间触发 `playBgm`，未同步房主播放偏移，导致网络延迟、晚加入、AudioContext 解锁时机差与本地时钟误差引起各端 BGM 明显不同步。
  - **执行建议**：
    - 房主广播/同步权威 BGM 锚点（注意 `proto/room.proto` `RoomMeta` 已有 `int64 bgm_epoch_unix_ms = 27`，可直接复用或扩展为含 `trackId`/`stage`/`paused`/`anchorHostTimeMs`/`anchorTrackOffsetSec`/`generation`；比赛期可直接挂钩权威阶段起止时间与暂停累计）；结合心跳 RTT 维护平滑低通的 `hostClockOffsetMs`；
    - 在 `web/src/audio/AudioManager.ts` 对 `bgmElement` 开启 `preservesPitch = true`（变速不变调）并运行 250–500 ms 闭环追赶（处理循环点环形最短误差）：`|err| < 40 ms` 保持 `1.0`；`40..800 ms` 平滑比例缩放 `playbackRate ∈ [0.96, 1.04]` 悄无声息拉齐；`|err| > 800 ms`（如刚入房/刚解锁/切后台回来）直接 `currentTime` 硬对齐后再交回倍速微调；`countdown_5s` / `match_end` Cue 同样按房主剩余时间校准或过期跳过。
- [⏳ 待完成] **【工单 MP-5】左上角联机胶囊去告警黄，统一沉稳蓝框与非焦虑权限区分色**：
  - **精确根因**：`web/src/ui/arena/room/RoomCapsuleTrigger.tsx`（L39–L58）与 `HudRoomPanel.tsx`（L768）在代理房主/迁移态把外框、状态点及面板顶边染成告警感强的 `SM_THEME.amber` / `#F4A261`（容易让用户误以为异常告警）。
  - **执行建议**：
    - 胶囊外框与在线状态点**始终保持沉稳科技蓝边框 + 在线绿点**（仅异常断链/未连接才用错误态），代理房主只在徽章文案标明「代理房主」，不再把整个边框/顶边/横幅变成焦虑感告警黄；
    - 角色徽章文字做清晰且安心的权限区分：**房主 / 代理房主 / 管理员** 统一用柔和高级的暖橙金（低刺眼度、无警示感，例如 `#E09F5A` 或柔和暖橙），普通成员用中性冷灰蓝 `#9EB5CE`，直观区分权限又不制造焦虑。
- [🔄 进行中] **【工单 MP-6】NAT 类型（NAT1~NAT4）探测、系统设置 STUN 打洞诊断、连接页分布与房内全员可见**：
  - **当前进度**：探测、Proto、房内上报与大厅信标、设置与悬停已接线。Chrome 159 实测 3/3 STUN 获取 IPv4 反射地址，本地端口遮蔽时标记待定。待整合成品看图。
  - **需求**：① 房间内每位成员（含房主、代理房主、管理员、普通成员、观众及本机自己）在房间成员列表中展示自己的 NAT 类型（`NAT1` / `NAT2` / `NAT3` / `NAT4`），并且**房间内所有人互相可见**彼此的 NAT 类型；② 在联机大厅 / 加入比赛（连接页 `LobbyRoomBrowserView.tsx`）展示本机 NAT 类型（可点击复测），并在每个房间卡片上展示该房间现有成员的 NAT 类型人数分布（例如 `NAT1 1人 · NAT3 2人 · NAT4 1人`）；③ 在系统设置「工具与网络」（`web/src/ui/settings/SystemNetworkAndToolsTab.tsx`）新增**「STUN 打洞与 NAT 诊断」**模块，一键实测各 STUN 服务器可达性、映射公网端口一致性、是否支持 IPv6 直连、TURN `relay` 分配（若已配）以及本机 `NAT1~NAT4` 结论与打洞建议。
  - **执行建议**：
    - **单一权威异步探测模块（三处共享缓存，非阻塞、零防火墙弹窗）**：新增 `web/src/net/NatTypeDetector.ts`，利用 `DEFAULT_STUN_URLS`（及用户自定义 STUN）中 ≥2 个独立 STUN 服务器发起并发 WebRTC ICE 探测并缓存（网络切换 `online` 时刷新），同时输出结构化诊断报告（每个 STUN 的连通状态/耗时/`srflx` 反射 IP:Port、是否具备公网 IPv6、各 STUN 映射端口是否一致、`iceCandidateErrors` 与汇总 NAT 类型）：
      - 存在公网非保留 IPv4 `host`（或 `srflx` IPv4 与本地 `host` 一致）→ `NAT1`；
      - 同一本地端口（`rport`）访问不同 STUN 服务器返回不同外网映射端口/IP → `NAT4`（对称型，需 TURN 中继）；
      - 同一本地端口映射一致（锥型 NAT）：若桌面端本地引擎能以**零 Windows 防火墙弹窗**的方式完成 RFC 3489/5780 过滤探测则精确区分 `NAT1` / `NAT2` / `NAT3`（务必先验证不会触发防火墙弹窗，否则禁止绑定外网监听端口）；纯浏览器受 WebRTC API 限制无法发 `CHANGE-REQUEST` 时，诚实展示锥型探测结论（如 `NAT1-3` 或明确标注说明，绝不瞎编错误等级），并在诊断详情/Tooltip 给出简明中文含义与穿透建议；
    - **协议与状态全员同步**：按 `AGENTS.md` 单源同更原则，在 `proto/room.proto`（`HelloReq` / `RoomMember` 及轻量成员属性更新消息）、`web/src/contracts/NetworkTypes.ts`（`RoomMemberView.natType` + `RoomDirectoryEntry.natSummary`）、`web/src/net/ProtoCodec.ts` 与 C# Proto 侧同步扩展字段（含契约单测）；各端入房时携带已测结果、探测异步完成后再增量上报房主，房主汇总写入权威 `RoomMeta.members` 广播全房（含房主迁移时随快照继承），确保**所有人互相可见**；
    - **大厅信标与连接页聚合**：房主在 `buildHostedLobbyEntry()`（`web/src/net/multiplayer/multiplayerStateSync.ts`）汇总当前在线成员的各 NAT 类型人数写入 `RoomDirectoryEntry.natSummary`（同步经 `WebRtcLobbyDirectory` MQTT 信标与 `BroadcastChannelLobbyDirectory` 广播，做好旧版无该字段时的兼容）；`web/src/ui/panels/lobby/LobbyRoomBrowserView.tsx` 在顶部展示本机 NAT 状态与一键重测按钮，在每个房间卡片展示各 NAT 类型人数（仅显示人数 > 0 的项，如 `NAT1 1人 · NAT3 2人 · NAT4 1人`；待探测时简洁展示，不拥挤换行）；
    - **系统设置「工具与网络」布局改版与 STUN 打洞诊断（`web/src/ui/settings/SystemNetworkAndToolsTab.tsx`）**：
      - 右侧 STUN/TURN 中继配置卡片**取消折叠**（常驻展开），将 **STUN 服务器输入框始终固定放在最前面**（三种模式下位置都不跳动），选中 `CF Functions` 或 `自建 TURN` 时在其**后方**顺次追加对应的几行配置字段；
      - 在同区/下方新增「STUN 打洞与 NAT 诊断」面板，点击「开始检测」展示本机 NAT 类型、逐条 STUN 反射 IP:端口/耗时、IPv6 公网状态、TURN `relay` 可用性（如已配）及一句直白的跨网联机结论；
    - **房内成员列表呈现（`web/src/ui/arena/room/RoomMembersAndAdminsSection.tsx`）**：在成员行展示紧凑等宽标签（如 `NAT1` / `NAT2` / `NAT3` / `NAT4` / `NAT1-3`），本机行也显示自己的 NAT 标签；配色克制（`NAT1`/`NAT2` 青绿、`NAT3`/`NAT1-3` 中性青蓝、`NAT4` 柔和暖橙，悬停 Tooltip 说明类型与联机穿透建议），零视觉拥挤或溢出换行。
- [🔄 进行中] **【工单 MP-7（P0 跨网阻断）】局域网可连，但跨网双端均为受限端口型（NAT3）时双向均报「P2P 连接穿透失败」**：
  - **当前进度**：候选重放与按代结束、超时预算、失败日志、TURN 回落与续期定向 30/30。预览站接口实测 HTTP 503 TURN_NOT_CONFIGURED，需配置中继。待实际成品及双机 NAT3 跨网复验。
  - **实测现象**：用户实测同一局域网联机正常；但跨网测试时，两端网络经测均属于 **IP 和端口受限锥型（NAT3 / Port-Restricted Cone）**，无论哪一端开房，另一端加入均在发现房主后失败并提示 `JOIN_TIMEOUT_ICE_FAILED`（“已发现房主，但 P2P 连接穿透失败”）。理论上双端 NAT3 仅靠 STUN Trickle-ICE 即可直连打洞，双方向全失败高度提示存在信令/ICE 实现缺陷、STUN/候选收集问题或超时/诊断盲区。
  - **重点排查与修复方向**：
    1. **完整链路审计 `DirectMqttSignalingTransport.ts` + `UnifiedMultiplayerManager.ts`**：
       - 检查 `offer` / `answer` / `ice`（尤其是晚于 `host` 50–600 ms 到达的 `srflx` 候选）在多 MQTT Broker（`emqx`/`hivemq`/`mosquitto`）上的投递、去重、顺序与重传：`signalingState === 'stable'` 后若 `srflx` 候选在 QoS 0 MQTT 丢包目前**不会被重传**，且 `ev.candidate === null`（end-of-candidates）被直接丢弃；建议补齐 `srflx`/关键候选可靠补发与 `end-of-candidates` 透传、必要时 SDP 携带或短窗口汇聚重放；
       - 检查 `UnifiedMultiplayerManager.ts`（`joinTimeoutMs = 12_000`）与 `DirectMqttSignalingTransport.ts`（`handshakeTimeoutMs = 25_000`）超时倒挂问题：在跨网多 STUN（含国内可能被阻断的 `stun.l.google.com:19302`）与多网卡场景下，12s 看门狗会在第一次 ICE 重启生效前就提前判定 `JOIN_TIMEOUT_ICE_FAILED`；
       - 检查 `DEFAULT_STUN_URLS`（剔除国内易超时拖慢收集的不可达项或优化顺序，保留国内低延迟可用 STUN 并确保 IPv4/IPv6 `srflx` 均能快速收集）以及双栈/虚拟网卡（WSL/代理 TUN）对打洞的影响；
       - 检查 `pc.onicecandidateerror`、DTLS/SCTP 协商（4 路 `negotiated: true` DataChannel）与 Trickle-ICE 并发双端打洞时序（必要时在跨网连接失败前自动触发一次 ICE restart 并发出最新候选）。
    2. **把黑盒错误变成可定位的结构化诊断**：扩展 `DirectMqttSignalingDiagnostics`（并在连接失败详情/展开区或日志面板中可查）：记录本端/对端收发的 `offer`/`answer` 状态、`host`/`srflx`/`relay` 候选数、`iceGatheringState` / `iceConnectionState` / `connectionState`、`iceCandidateErrors` 以及本端/对端探测到的 NAT 类型，彻底定位“是没拿到 `srflx`、还是候选没送达、还是 NAT/防火墙实际阻断了 UDP 打洞”。
    3. **验证与 TURN 兜底**：先确保标准双端 NAT3 跨网直连打洞 100% 通畅（补齐模拟双 NAT3 仅允许 `srflx ↔ srflx` 连通的集成/回归测试）；同时核查 Cloudflare Pages `/api/turn-credentials`（`functions/api/turn-credentials.ts`）与 `DEFAULT_TURN_CONFIG` 在线上部署时的自动探测/启用策略，确保真正遇到对称 NAT / 运营商 CGNAT / 校园网 UDP 拦截时可无缝平滑降级到 TURN 中继。
- [⏳ 待完成] **【工单 UI-BRAND】品牌纯 `S` Logo（去外框对标大疆 `R`）、斜体 `SimMaster` 艺术字标、网站纯黑 `S` Favicon 与 README 顶部单行重排**：
  - **独立 `S` Logo（无额外边框）**：基于当前令人满意的 `desktop/resources/icon.svg` 内闪电斜切 `S` 字形精修比例与张力，**彻底去掉外层六边形框与古铜边框**，做成对标大疆官方 `R` 标的纯净独立 `S` 标；
  - **网站 Favicon（`web/index.html`）**：对标大疆官网黑 `R`，使用**纯黑色独立 `S`（无任何外框）**作为网站图标（同步更新 `assets/images/brand/`、`desktop/resources/icon.{svg,png,ico}` 与打包图标；暗底场景如应用内红蓝队徽/启动页与 GitHub 暗色主题准备对应白 `S` 变体，确保亮/暗底均锐利清晰）；
  - **斜体 `SimMaster` 艺术字标（Wordmark SVG）**：严格对标大疆官方 `RoboMaster` 斜体硬核机甲几何字体风格制作矢量 `SimMaster` 艺术字标（**严格仅 `S` 和 `M` 大写**，避免连续两个大写 `MM` 难看；倾斜角、切角与 `S` 标统一，提供亮/暗主题双色版）；
  - **README 顶部重排（`README.md` / `README.en.md`）**：
    - 第一行居中放独立无框 `S` Logo（`<picture>` 适配 GitHub 亮底黑 `S` / 暗底白 `S`）；
    - 第二行**同一行单行横排**：左侧放斜体 `SimMaster` 艺术字标 SVG + 空格间距 + 右侧紧跟 **`机甲大师全流程仿真平台`**（垂直居中对齐、一行写完，不再分两行大标题）；完成后按 `workflow.md` 拼图目检确认亮/暗底视觉质感与对齐。
- [⏳ 待完成] **MCU 仿真模式跳上高地后 50% 防御增益进度条不掉**（根因已 100% 锁定；官方防御增益图标已核对 1:1 准确）：
  - **官方图标结论**：对照 `refs/裁判系统/RoboMaster 2026 机甲大师超级对抗赛选手端界面说明手册-学生版（202607）.pdf` 第 6/9 页，官方「防御 100%/25%/50%」图标**确为金色盾牌内嵌闪电 (`⚡`)**，现有 `BottomLeftStatusPanel.tsx` SVG 已 1:1 一致，无需修改；
  - **精确根因**：MCU 仿真模式下浏览器 WASM Worker 停在基地出生点（`ZoneKind.Base` 持续 50% 防御增益），每帧 `PhysicsBridge.step()` 用 `latestWorkerState.position` 覆盖刚写入的 HIL 位姿，导致 `WebLocalSession.stepFrame()` 每帧按基地坐标刷新 `Base 50% (2.0s/2.0s, isSustainedActive=true)`；
  - **明确改法**：`PhysicsBridge.ts` 新增 `setExternalLocalPose(pose | null)` 接管 `fallback` 位姿 → `WebLocalSession.ts` 透传并在切席/停赛清空 → `ArenaViewportController.ts` 在 `stepFrame()` 前设置并在 `applyAuthoritativeHilPoseToFrame` 移除重复的 `referee.updateField` → `matchEconomyAndBuffs.ts` 补齐 `RefereeBuff.ForDisplay` 同值排序与 `sustained: true` 透传。
- [⏳ 待完成] **光追渲染器（`render.exe`）场地道具控制失效**：
  - 复现：切换至光追渲染器后，UI 中场地道具控制（能量机关、基地护盾、科技核心、补给站等动画/状态切换）未同步到 `render.exe` 画面；
  - 排查链路：`RenderShmBackend.ts` → `RenderProcessManager.cs` (`props.setState` / `frame.props`) → `backend/render/ipc/hosted_session.cpp` / `payload.cpp` / `pipeline/transforms.cpp`。
- [⏳ 待完成] **光追渲染器高负载下帧率抖动与冷启优化**：
  - 现状：同时开启 `1980×1046` 硬件光追主视口 + `1440×1080 @ 150 FPS` 工业相机离屏二次渲染 + `pvision` CUDA 推理时，6GB RTX 3060 帧时间剧烈抖动；
  - 建议：为工业相机增加与主视口解耦的帧率限频/默认 60 FPS 节流选项，并实现着色器冷编译并行化 + 按当前赛场按需加载（将冷启从 ~27s 压至 <10s，热启压至 ~4s）。

### 2. 已拍板待执行结构优化与审查积压
- [⏳ 待完成] **`assets/` 7 文件夹目录规整（用户已拍板方案）**：
  - 根目录单一 `assets/manifest.json`（合并 SHA-256 索引与赛场/环境目录，移除 `catalog.json`）；
  - 7 个顶层目录：`i18n/`、`audio/{bgm,sfx}/`、`images/{ui,stickers}/`（移除 `wordmark.png`、`atlas.png`、`robots/common/`）、`environments/default_studio/{stadium.glb,env.hdr}`、`arenas/`（`physics/mujoco.xml`）、`robots/<id>/{robot.json,ecu.json,model/,physics/mujoco.xml,firmware/}`。
- [⏳ 待完成] **联机 / 安全 / 移动端 / 缓存 P1 积压（来自独立审查官 #7/#8）**：
  - 联机：刷新快速重连 `DUPLICATE_IDENTITY` 宽限窗、局中 TURN 凭证自动续期 + 4G/5G 对称 NAT 自动 `iceTransportPolicy: 'relay'` 回落、Nostr 备选信令、`0x0301` 联机同步、远程位姿连续插值；
  - 安全与缓存：`SMA1` 房间密码改 HMAC 挑战响应、`AssetManager` 大小/MIME/SHA-256 校验与 IDB 超额逐出、移动端刘海横屏 `ResizeObserver` + OS `blur` 摇杆归零。
- [⏳ 待完成] **外部 `pvision` 仓库（`E:\rm\code\potential\pvision`）工作区提交**：
  - 本轮已完成 `PV-W1 ~ PV-W5`（RTX 3060 ONNX Runtime 1.32 CUDA EP + 深大 `szu_v8n.onnx` + 保留 OpenVINO 回落 + 全部 C++/Web Bug 修复与清理，`ctest 8/8 PASS`），当前改动留在工作区待用户实测确认后提交。

---

## 三、正式 `v0.1.0` 发布就绪检查清单（⏳ 待完成 / 待实测）

- [⏳ 待完成] **双机真实公网跨网联机验收**：使用 `https://preview.simmaster.pages.dev/` 验证跨网直连/TURN、3 端开火权威与无双发弹丸、断线重连与房主迁移。
- [⏳ 待完成] **Livox Viewer 2 官方上位机实测**：本机未安装 Livox Viewer 2（协议与 `SimSensors.py lidar check` + `0x0000` 广播发现已通过，零防火墙弹窗），待在装有官方上位机的电脑实测 `SIM360_0001` 点云显示。
- [⏳ 待完成] **Linux (`linux-x64`) 实机端到端验收**：验证 `SimMaster-*-linux-x64.zip` 权限位（`0o100755`）、Vulkan `render` 光追、Renode 1.17.1 与原生 Linux USB/IP。
- [⏳ 待完成] **正式版 `v0.1.0` Tag 发布授权**：待上述全部验收无回归后，经用户明确授权再打正式 `v0.1.0` Tag（自动推送生产分支 `simmaster.org` 与正式 Release）。

---

## 四、远期演进索引（不占活跃待办，见 [agents/future/BRIEF.md](future/BRIEF.md)）

| 远期方向 | 说明 | 文档 |
|---|---|---|
| **架构演进路线（审查官 #9 备忘）** | 单一权威 `ISimulationRuntime`、统一 `proto/` 代码生成、声明式 `PeripheralRegistry`、版本锁 MuJoCo + `<site name="muzzle"/>`、`latest.json` 增量更新 | 见本轮审查摘要与后续 RFC |
| **合成视觉数据集采集管线** | 基于 `render` RPC 采集工业相机无损帧 + 装甲板 2D/3D/深度/分割自动真值 + YOLO/COCO 导出 | [synthetic-cv-dataset-pipeline.md](future/notes/synthetic-cv-dataset-pipeline.md) |
| **去中心化多跳覆盖网二期合入** | 动态扩容内环骨干 + 外环只读观众分发树 + 三段式断链降级 | [overlay-mesh-routing-rfc.md](future/notes/overlay-mesh-routing-rfc.md) |
| **弹丸万弹同步与地面交互** | 按需全量快照、平滑滚动收敛、车轮碾压踢弹与踩弹动态降摩擦打滑 | [projectile-sync-and-tire-slip-rfc.md](future/notes/projectile-sync-and-tire-slip-rfc.md) |
| **实拍画质尺子与实时 ISP** | 真实赛场照片量化尺子、图传/海康低曝光 ISP 后期与盲测闭环 | [photoreal-ruler-and-isp-pipeline.md](future/notes/photoreal-ruler-and-isp-pipeline.md) |
| **MID-360 905 nm 实测校准** | 物理近红外反射模型、真机实测点云标定与 GPU 射线演进 | [mid360-reflectivity-calibration.md](future/notes/mid360-reflectivity-calibration.md) |
| **移动端 PWA & Capacitor APP** | 标准 `/manifest.webmanifest` PWA、移动端低内存画质档与 Capacitor 打包 | [mobile-pwa-and-app-packaging.md](future/notes/mobile-pwa-and-app-packaging.md) |
| **MCU `__WFI()` 提速与 QEMU 备选** | `rmpp` 休眠提速 + 真板 Timer 时基防踩坑；未来高并发 QEMU 备选核 | [rmpp-wfi-speedup.md](future/notes/rmpp-wfi-speedup.md) |
| **赛事转播与仪式体验** | 赛后自动高光、AI 导播/数字人解说与实时颁奖典礼 | [broadcast-ceremony.md](future/notes/broadcast-ceremony.md) |
| **开放生态扩展** | 多体育馆包、macOS 适配、飞镖/无人机、车包 JS 沙箱 | [roadmap.md](future/notes/roadmap.md) |

---

## 五、历史归档索引

| 领域 | 领域约定真源 | 已完工历史归档 |
|---|---|---|
| **渲染（render）** | [render/notes/conventions.md](render/notes/conventions.md) | [2026-12-migration-and-rt-polish.md](render/archive/2026-12-migration-and-rt-polish.md) |
| **物理 / 裁判 / 资产音频** | [physics/notes/conventions.md](physics/notes/conventions.md) | [2026-12-sim-referee-and-audio-parity.md](physics/archive/2026-12-sim-referee-and-audio-parity.md) |
| **HUD 与界面** | [hud/notes/conventions.md](hud/notes/conventions.md) | [2026-12-hud-parity-and-ui-polish.md](hud/archive/2026-12-hud-parity-and-ui-polish.md) |
| **联机与身份** | [net/notes/conventions.md](net/notes/conventions.md) | [2026-12-multiplayer-webrtc-and-identity.md](net/archive/2026-12-multiplayer-webrtc-and-identity.md) |
| **本地引擎 / MCU / 外设** | [engine/notes/conventions.md](engine/notes/conventions.md) | [2026-12-engine-mcu-and-sensors.md](engine/archive/2026-12-engine-mcu-and-sensors.md) |
| **桌面壳 / 打包 / CI** | [desktop/notes/conventions.md](desktop/notes/conventions.md) | [2026-12-desktop-packaging-and-ci.md](desktop/archive/2026-12-desktop-packaging-and-ci.md) |

- 阶段性全链路验收与交付总日志：[agents/REPORT.md](REPORT.md) · [E2E-VERIFICATION-MATRIX.md](review/E2E-VERIFICATION-MATRIX.md) · [LIVE-BUG-DOSSIER.md](review/LIVE-BUG-DOSSIER.md)
