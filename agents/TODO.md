# SimMaster 活跃待办清单（TODO）

> **导航**：全局铁律与发版红线已下沉至 [AGENTS.md](../AGENTS.md) 与 [协作与验证铁律](shared/workflow.md)；技术契约见 [contract.md](shared/contract.md)；领域约定见各域 `notes/conventions.md`；已完成历史全部归档至各领域 `archive/` 与 [REPORT.md](REPORT.md)。  
> **长工单先全量登记，过程逐项打钩**。本轮保留已验项到整单对账完成。待测、待确认、受阻项保留空框及下一步。工单号贯穿 [协作流程](shared/workflow.md)、[完工报告](REPORT.md) 与领域归档。

---

## 2026-12-28 Web 冷启、联机与身份八项

**阶段进度 · 7/8** · 核算至 03:44 · 预计完成 03:54

累计 51m/4h37m ██░░░░░░░░ 18% · Token 估计 18.2/32.0M ██████░░░░ 57%。本机 +08，自 02:53 开始。03:08 起三个子代理分工，墙钟去重，原总工时预算保留。共估 400 次 × 均输入 0.079M、输出 0.001M。无缓存计量接口，按上下文和调用估算，命中/未命中待补。实耗去重留在 `tmp/web-1228/`。
仅 Web、联机、脚本，不改 MQTT/Nostr 传输加密，不留旧路径，不压音频。已查 Node 24.24.0，仓内 Corepack pnpm 9.15.9，跳过 Electron 二进制并生成 Proto。只跑指定五项 CI、定向回归及成品实测，分路径本地提交，不推送、不打标签。

- [x] LOBBY-FAST-DISCOVERY · 17m/28m ██████░░░░ 61% · 3.0/3.2M █████████░ 94% · 40 次
  - [x] 大厅直连 MQTT + BroadcastChannel，去 TURN、Trystero 公共房，菜单空闲预连、托管/销毁回收。
  - [x] 回包、SUBACK 后 query + 800ms、全失败、4500ms 首轮退出，慢握手及空态单测与实测。
- [x] NAT-MDNS-AND-DEDUP · 6m/20m ███░░░░░░░ 30% · 0.9/2.4M ████░░░░░░ 40% · 30 次
  - [x] 真实关联地址优先，隐藏时按 foundation 分组，去重与网卡隔离、701 过滤测试。
  - [x] 真实 Chrome 大厅及设置诊断取样、截图。
- [x] BOOT-SPLASH-ZERO-BLACK-FLASH · 19m/36m █████░░░░░ 53% · 2.4/4.0M ██████░░░░ 60% · 50 次
  - [x] 70/82/96/100 真进度，延后 HDR、800ms、预热后处理、2 帧提交、超时和 220ms 揭幕。
  - [x] 测试与双后端冷启分段截图、亮度/透明度断言，补断网重试。
- [x] BOOT-ASSET-TRIM · 18m/32m ██████░░░░ 56% · 2.4/3.6M ███████░░░ 67% · 45 次
  - [x] 战车、战斗音效与 BGM 按需、固件分离、清单与契约测试，核实单次 HDR。
  - [x] 场馆 Meshopt，验证 WebGPU / WebGL2 及统一光追解码路径，成品菜单稳定 3s 统计请求/字节。光追真机留 Win/Linux。
- [x] UI-NETWORK-AND-MENU-POLISH · 4m/16m ███░░░░░░░ 25% · 0.8/2.0M ████░░░░░░ 40% · 25 次
  - [x] 三模式、STUN 常驻及信令添加行排序，去菜单徽章，布局单测与成品目检。
  - [x] 追加复查信令添加、重置和保存，避免持久化回调递归。
- [x] IDENTITY-PEM-STRICT-AND-UI · 16m/34m █████░░░░░ 47% · 3.1/4.0M ████████░░ 78% · 50 次
  - [x] 统一两处身份 UI、昵称和大小写，严格头部与公钥推导 UID 比对，去裸 PEM 和 SMID-1。
  - [x] 预填、可改名、复制/下载/导入单测，标准解析与成品四态截图。
- [x] HUD-F12-OFFICIAL-PARITY · 1m/12m █░░░░░░░░░ 8% · 0.2/1.6M █░░░░░░░░░ 13% · 20 次
  - [x] 按工单 2×2、双图文案，按住松开与组合键回归，实机截图。
- [ ] ROOM-OWNER-REFRESH-AND-HEAL · 34m/1h39m ███░░░░░░░ 34% · 5.3/11.2M █████░░░░░ 48% · 140 次，含合流验收
  - [x] 有效原房主快照和单/多人回归窗口、同 ID/号/密码重建、密库、席位视角与成员超时收口。
  - [x] 密码房心跳，Ed25519 回归、配置与成员合并、纪元、双代理收敛，补自动化与实机多端。
  - [x] 修复接管后名册已在线但 HUD 仍离线，复验三端战车、席位冲突与物理位置。
  - [ ] 五项 Web CI，实际构建无头静音回环、先断言再审图、清场，缺陷库/矩阵复核、归档与报告。

---

## 一、当前版本基线

- **版本基线**：`0.1.0` 主线（预发布 `v0.1.0-alpha.4`、`v0.1.0-alpha.5` 均已全绿通过云端 CI + GitHub Pre-release + Cloudflare Pages `https://preview.simmaster.pages.dev/`；当前预发布 [`v0.1.0-alpha.8`](https://github.com/njupt-robomasters/SimMaster/releases/tag/v0.1.0-alpha.8)，标签提交 `c7dde27`，本地验收包 `aad6456`；CI 与 Release 已拆分为 `.github/workflows/ci.yml` 和 `.github/workflows/release.yml`）。
- **已完成归档**：Wave 1–7D、`WT-1..WT-92` 及 `pvision` `PV-W1..W5`（RTX 3060 CUDA 加速 + 5 路清理重构）均见 [REPORT.md](REPORT.md) 与下方各领域档案。

---

## 二、2026-12-27 全链路攻坚与追加工单

**阶段进度 · 26/27** · 核算至 02:15 · alpha.8 发布完成，双运营商实网待排期

06:11 起累计 12h13m/14h34m · 1395.6M/1441.4M。02:06 用户授权发布 alpha.8，新增 20m / 10.0M。沿用上一轮 9h51m/11h20m · 1324.8/1354.4M。本轮于 23:20 续接，原增加 1h38m / 30.0M。23:50 用户追加旧版对照、EmberProbe、WSL OpenOCD 及 Windows → WSL、WSL 内 Linux 自挂载，追加 41m / 18.0M。历史核算按并行时段并集与调用去重，详见 [完工记录](REPORT.md)、[实机矩阵](review/E2E-VERIFICATION-MATRIX.md) 与本机 `tmp/final-qa/token-usage.md`。

- [x] **MP-7 本机链路、MP-6 网络诊断** · 26m · 104.8M
  - [x] 补发候选与结束帧、分段超时、失败诊断、双 NAT3 模拟、TURN 回落和续期。三进程 24 通道。
  - [x] STUN 三模式首行常驻、诊断复测、NAT 类型与不确定区间、大厅分布、房内全员标签、双端契约和迁移。
- [x] **MP-1～5、MP-8 联机体验与信令** · 2h05m · 291.4M
  - [x] MP-1 刷新与重开恢复页面、房间、席位、角色，快速重连与多标签互斥。
  - [x] MP-2 区分移交与原房主回归，右键移交单次通知。MP-3 当事成员授权、撤销、全部撤销提示。
  - [x] MP-4 房主 BGM 锚点、时钟校正、保调追赶与暂停。MP-5 蓝框绿点与暖橙权限色。
  - [x] MP-8 MQTT v1 话题和房间摘要、混合版本可见与升级提示、备用信令、快速加入同步赛场。
- [x] **ARCH-DRIVE、MCU 增益、MCU-OPENOCD** · 1h31m · 198.9M
  - [x] 直控、HIL、远端操控分源，切席清理。VT13 双跳离开基地 50% 到期，高地金盾 25%。
  - [x] 源码与随包根目录 `openocd_proxy/bin/openocd.exe`、三份脚本、复用运行时和指南。F407/H723、EmberProbe、GDB、Tcl、烧录、离线及透传 65 项。
- [x] **光追五类道具、冷启与相机限频** · 1h07m · 93.7M。前哨站、科技核心、基地、闸门、能量机关托管同步，四图按需装配、并行编译、独立背压。
- [x] **P1 与独立审计** · 1h49m · 273.9M。SMA1、观众 0x0301、插值、三端首发与热量、资产校验复用和逐出。长期架构提案见第四节，待拍板。
- [x] **外设复挂与 Renode** · 56m · 80.4M。隔离回环至真实 WSL vhci，UVC/U3V/CDC、雷达、退出回收及双端文件核对。
- [x] **UI-BRAND 与范围调整** · 27m · 53.2M。无框 S、黑色网站图标、亮暗字标、双语 README。移动端另期，`4542c80` 已撤回适配。
- [x] **资产独立里程碑** · 44m · 99.9M。七目录、单清单、CAD 与跨端路径，126 文件、旧缓存升级。
- [x] **接手与前版成品复查** · 39m · 37.9M。核对基线和方案，三渲染器与五模块解压包复查。旧断言已修，Web 全量复跑计入新版终验。
- [x] **用量、协作规则与审图** · 15m · 4.8M。单会话、核算与看板格式、拼图及压缩。
- [x] **蓝 3 接地** · 11m/18m · 3.5/3.6M。试验摆位按射线与轮底几何修正，复挂后画面完整。
- [x] **全目标清单与分域归档** · 6m/8m · 1.9/2.0M
  - [x] 合并原始与追加工单，按最后约定覆盖重复需求。
  - [x] 根入口、协作流程、六域时间与用量、报告及链接核验。
  - [x] 压缩前交接完整看板，恢复先读交接与本表，核对计数、预算和下一项再续报。根入口 4935 B，本表 12/19，续接 SEAT-VEHICLE。· 1m · 0.6M
  - [x] 18:48–19:20 压缩等待和交接 · 32m/32m · 0.44/0.70M。19:20 起恢复 12/19。
  - [x] 19:33–19:50 压缩中断与恢复 · 17m/18m · 0.63/1.0M。恢复到四端乱序切图回归。
- [x] **SEAT-VEHICLE** · 34m/57m · 14.2/21.0M（换窗复核、联机空席车型与异步换型补测，25m / 7.0M → 32m / 11.0M）
  - [x] P 面板与运行命令分离登录和主动换型，单机保存各席配置，房主保留空席车型并随检查点同步。类型检查与 9 套定向 87/87。· 20m · 9.0M
  - [x] 单机观战、R3、R7/B7、强制上线、快速换型、折叠与横移跳跃能力、重登已通过 14 次模型核对，目检 `tmp/final-qa/seats.jpg`。· 5m · 1.56M
  - [x] 拖入 ZIP 及 Meshopt 虚拟缓冲修复，16/16，实测换型、重登、换席 4 次。
  - [x] 两进程 24 次核对名册、空席车型、快照、移交、重登与物理。含 ZIP 共 8m · 3.30M，见 `tmp/final-qa/seat-zip-room.jpg`。
- [x] **SEAT-AERIAL** · 12m/18m · 6.4/6.5M（12m / 3.5M → 18m / 6.5M，LAB 展示项补全）
  - [x] 统一限制 6/106 的选座、单机启动、建房、历史恢复、指令、房主受理与裁判强制上线，5 套 64/64，类型检查通过。· 6m · 1.9M
  - [x] 7V7/LAB 保留卡位、P 面板禁选、右键及直接命令实测，LAB 漏列修正，类型检查与 4 套 51/51。· 6m · 4.50M
  - [x] 修复裁判台遮挡右键菜单，6 组 162 点命中、61/61、类型检查与目检通过。见 `tmp/final-qa/aerial-fixed.jpg`，耗时计入合流。
- [x] **COMBAT-SINGLE-SHOT** · 10m/18m · 3.9/6.0M（12m / 4.0M → 18m / 6.0M）
  - [x] 复核指针至仿真消费，去掉 17 mm 尾随补发，覆盖 42 mm 半自动。4 套 53/53，类型检查通过。· 1m · 0.6M
  - [x] 补齐 17/42 mm 六组实例材质预热，渲染 24/24。WebGPU、WebGL2 各 15 组，原生锁鼠不可用时走应用捕获分支。· 9m · 3.33M
  - [x] 10 Hz 亚帧、50、80、250 ms 实测 1/1/1/3 发，15/25 Hz 短按、右键自瞄松开及 42 mm 通过。见 `tmp/final-qa/shots.jpg`。
- [x] **光追并发复核** · 6m/10m · 1.67/3.0M。旧记录帧超时触发 30 FPS 背压。插电实测两视角主视口均 59.998 FPS，工业相机 59.931 / 59.998 FPS，蓝 3 检出 1800/1800，详见 `tmp/final-qa/rt-compare.jpg`。
- [x] **外设出厂路径** · 12m/20m · 4.0/6.0M。
  - [x] 限定反向挂载的监听地址，回环和 NAT 路由选择 2/2，实机通过本地路由注入和反向握手。10m · 3.343562M。
  - [x] `41f69fb` 原样脚本 UVC / U3V / CDC 2.637 / 1.981 / 2.205 s 自动复挂，雷达、主动禁用和退出释放通过。测试进程指定 WSL 回环路由，原生 NAT 选址单测覆盖。2m · 0.64M。
- [x] **新版成品合流验收** · 2h12m/2h21m · 37.77/46.5M（22m / 4.0M → 35m / 8.0M → 42m / 12.0M → 48m / 15.0M，补测乱序切图和恢复指令、跨端契约、成品复跑与交接，LAB 更正后再出包）
  - [x] `fede024` build all --test --build-render 通过，.NET 115/115，Web 1104/1107。HDR 单独复跑通过。
  - [x] `81f34be` 修复管理员更新带回旧地图、检查点重放已清空的道具，更新恢复选座和 HDR 时间断言。Web 定向 48/48、复跑 16/16，.NET 契约 12/12。· 11m · 3.92M
  - [x] `425650a` 类型检查、Web 全量 136 套 1108/1108、Proto 对账、`.\SimMaster.ps1 build all --test` 与 .NET Release 120/120。复核 C++、桌面 39/39、脚本 17/17 和 CTest 2/2。ZIP 中文空格解压逐文件对账，见 `tmp/final-qa/zip425.json`。· 7m · 2.82M
  - [x] 20:21–20:27 审图与交接、空中位层级修复及成品复验。· 5m · 1.70M
  - [x] `41f69fb` Web 136 套 1114/1114，类型检查、build all --test、Release 120/120 零警告、两个 ZIP 逐文件对账通过。· 7m · 1.84M，见 `tmp/final-qa/zip41.json`。
  - [x] 终验包静音无头八组测试，单机与联机 42 次车型核对、空中位 162 点、双后端各 15 组射击、三端刷新 5.832 s 及桌面四图，进程回收完成。
  - [x] 已目检四张拼图，座位、名册、右键菜单、双后端开火与血量正常，见 `tmp/final-qa/41-*.jpg` 和 `tmp/drive-qa/rejoin-3-v59j5V/contact.png`。
  - [x] 三端复现旧连接残留，名册 3 人、拓扑 4 节点 5 边。按现有名册与在用中继建图，类型检查、7 套 59/59，缺陷库已更新。10m · 3.43M。
  - [x] `e1edb7c` 重新构建 Web、复用已验原生组件，中文空格路径解压两包 164 / 2506 项，全部 34 份 JS、CSS 和 HTML 跨包相同。5m · 1.86M，见 `tmp/final-qa/zipmesh.json`。
  - [x] `e1edb7c` 三端刷新 5.963 s，路由缓存 4 节点时，名册和浮层均 3 节点 3 边，全直连，三端血量一致。2m · 0.74M，见 `tmp/drive-qa/rejoin-3-3fx5fm/mesh.png`。
  - [x] `tmp/drive-qa/rejoin-3-3fx5fm/HostQA-graph.png` 原尺寸复核，蓝 3 与红 4 之间的线穿过红 3，两张 LAN 标签重叠。
  - [x] 22:10 默认与最小画布回归均复现遮挡，中心间距 13 / 35 px，所需大于 67 px。合流 1h40m / 28.92M，累计 8h45m / 1304.25M。
  - [x] 拓扑图连线和标注避让，最小与默认画布、2/3/5/6 节点回归，类型检查与 7 套 67/67。16m · 3.82M。22:15 合流 1h45m / 2h01m、30.16M / 38.5M，余下估计 55 次调用，每次平均输入 0.105M、输出 0.001M。
  - [x] `cc3ab65` 22:16 双包解压 164 / 2506，34 份 Web 文件一致，见 `tmp/final-qa/zipfinal.json`。22:20 复核合流 1h50m / 2h01m、31.62M / 38.5M。
  - [x] `tmp/drive-qa/rejoin-3-dJn471/links.png` 默认与最小画布悬停已目检，连线距本机 94.78 / 58.41 px，三张标签分开。修正验收脚本将圈内文字算作圈外标注的问题，核实小窗昵称与房主星标。
  - [x] `cc3ab65` 第二次复测 `tmp/drive-qa/rejoin-3-PVm50L/report.json`，排除圆圈内部文字后，默认三端正常，最小画布仅房主端中心星标和上方昵称垂直重叠 11.03 px。8m · 2.54M。
  - [x] 看板标题同行紧跟核算时间和预计完成时间，精度到分钟，满小时转 h+m，已同步根入口和协作流程。
  - [x] 最小窗口为昵称与房主标记留足画布，拖拽缩小回归复现后，类型检查与 7 套 67/67 通过。
  - [x] `e79b819` 双包解压、三端四态 12 次检查、悬停与拖拽实测，目检 `tmp/drive-qa/rejoin-3-j1OdSE/links.png`。12m · 3.54M。复核累计 9h11m / 1311.57M、合流 2h06m / 36.24M。
  - 预算记录。22:24 总计 8h59m / 1308.03M，合流 1h53m / 32.70M，复核双项超八成，追加 20m / 8.0M 至 2h21m / 46.5M，总计 10h27m / 1336.4M，预计 85 次，每次平均输入 0.10M、输出 0.001M。
  - [x] 实机矩阵、分域归档和完工报告对账。
- [x] **房间名册连接标签和权限** · 15m/18m · 4.32/8.0M，预计 60 次调用，平均输入 0.13M、输出 0.001M。合计 10h45m / 1344.4M。
  - [x] 参赛与观众连接标签紧跟 NAT，管理按钮靠右，本机和房主受保护行隐藏管理占位。已核验权限与约定，修复前两条回归复现，修复后类型检查与 7 套 74/74。8m · 1.90M。
  - [x] `88f5b62` 双包校验，三端 27 行，NAT 与链路标签均相隔 4 px，自操作按钮 0 个，授权与撤销、悬停、选中通过。见 `tmp/drive-qa/rejoin-3-sVCi43/roster.png`。
- [x] **用户授权预发布 v0.1.0-alpha.7** · 19m/35m · 7.34/10.0M。
  - [x] 本地 88f5b62 双包与三端实测完成，已提供测试路径。推送前最新标签为 alpha.6。
  - [x] 已推送 `v0.1.0-alpha.7` 至 `88f5b62`，核对远端标签一致。
  - [x] 云端 Web 1119/1119，Windows、Linux .NET 各 120/120，双端光追与 Web 包通过。
  - [x] [Release](https://github.com/njupt-robomasters/SimMaster/actions/runs/52127359587) 10/10，三端 ZIP 附件与校验和匹配。[预览站](https://preview.simmaster.pages.dev/) 实读 v0.1.0-alpha.7。
- [x] **STUN 默认与托管 TURN 暂停** · 20m/28m · 8.74/10.5M。23:36 复核 16m / 7.08M，三端零请求，未操作设置时一端旧值未回写。20m / 6.5M → 28m / 10.5M，补启动前迁移，余下估计 20 次，平均输入 0.15M、输出 0.001M。
  - [x] 各域名和旧 CF 配置统一为 STUN，暂停托管模式入口、检测和凭证请求；保留明确配置的自建中继。
  - [x] 类型检查与 6 套 66/66，三端回写 none，托管凭证请求 0，24 通道全开。见 `tmp/drive-qa/rejoin-3-jwiOft/stun-overview.png`。
- [x] **OpenOCD 真板配置与仿真开关** · 37m/50m · 20.4/24.0M，原 35m / 9.0M，含旧版逐项对照与波形、预检复验，预计共 140 次，均输入 0.113M、输出 0.001M。
  - [x] 对照旧仓现有入口、历史 `fd15fb0` 启动器和同步脚本、调试桥验收及 EmberProbe 的真实调用顺序。旧原型会让原生 OpenOCD 回答驱动列表，后期入口和当前入口只报 CMSIS-DAP。旧项目仅读取分析，生产代码自包含。
  - [x] 复现 EmberProbe 驱动预检错误。ST-Link 与 J-Link 配置均返回 `PROBE_DRIVER_MISSING`，复现脚本见 `tmp/openocd-e2e/drivers.cjs`。
  - [x] 修正无配置预检和真板选择，覆盖 ST-Link、J-Link、CMSIS-DAP、PATH 代理在前、显式系统程序以及未装系统 OpenOCD 时独立仿真。仅显式选择 `simmaster.cfg` 走虚拟板。
  - [x] 00:10 追加 EmberProbe 继续执行后偶发读到上一拍 halted 的回归和修复。46m / 16M → 50m / 24M，余下估计 50 次调用，均输入 0.165M，输出 0.001M。
  - [x] 统一项目及桌面包 `openocd_proxy/scripts/` 的完整上游脚本和许可、替换 F4/H7 同名占位，验证传递依赖。
  - [x] 实测转发至系统 OpenOCD、参数和返回码，仿真关闭、目标板 SWD 关闭、开启后的 F407 / H723 烧录与调试。
  - [x] 软件内目标板 SWD · OpenOCD 打开且可用时允许烧录与调试。关闭、切板、启动失败、退出后验证拒绝写入与回收。实板限配置加载与转发，记录实接设备条件。
  - [x] 实际调用 EmberProbe 预检、读取芯片信息、ELF 烧录校验与复位、暂停/继续、Tcl 波形连续采样，GDB 同时读写并恢复 RAM。Windows 两板同时采样与 GDB 读写恢复，1979 / 1982 点。WSL 另见下项。
  - [x] 同步打包门禁、手册、CI 与测试。`219153f`，.NET 16/16，打包 6/6，1097 项对账，`tmp/openocd-e2e/source-1798387914132529700/evidence.json` 共 90 项，实体板验证到配置加载。
- [x] **WSL OpenOCD 与两种外设挂载** · 44m/55m · 14.6M/17.0M。00:18–00:32 会话等待计入累计，Linux 原生环境需要准备工具与依赖，30m / 11M → 55m / 15M。00:57 复核补测启动、旧驱动和跨系统雷达，15M → 17M。余下预计 34 次，均输入 0.12M、输出 0.001M。优先实测，用户允许代码核验及推演，具体区分实测、推演、待外设条件。
  - [x] Ubuntu 24.04.1 Linux 原生 OpenOCD 转发及仿真调试 90 项，F407/H723 中文空格 ELF 与波形 1279 / 1162 点。`tmp/openocd-e2e/linux3.log`。
  - [x] `b745f6d` Ubuntu OpenOCD 0.12.0 的 ST-Link 支持 EmberProbe `swd` 和 `jtag`。新旧两版配置载入通过，Linux F407/H723 原参数 90 项，4836 / 2435 点。见 `tmp/openocd-e2e/linux4.log`。
  - [x] WSL 以大仓为工作目录启动超时。改为按程序目录加载宿主配置。13.045 s 未就绪、3612 个监听 → 2.052 s 就绪、182 个监听。异常配置回归先复现 2 项，修复后 6/6。`tmp/sensor-qa/boot_probe.log`。
  - [x] Windows → WSL2。原样脚本，回环路由注入，UVC / U3V / CDC 复挂 2.101 / 1.979 / 2.200 s，CDC 写 64 读 144 / 216 B。雷达在 Windows 回环 20 帧点云及 400 包 IMU。`tmp/sensor-qa/all-qvaj3k65/`。
  - [x] Windows → WSL 雷达分段实测。NAT 下直发对端回环 0/10。Windows 引擎 UDP 原包经测试标准输入传给 WSL 再走 Linux UDP 回环，20 帧点云、400 包 IMU 的 CRC、时间戳和整组摘要匹配。生产走 WSL 网卡同网段地址，跨网卡直发按代码推演。`tmp/sensor-qa/lidar-x32ukmdk/report.json`。
  - [x] WSL 内 Linux 原生自挂载（用户 23:51 澄清）。Ubuntu 内 Linux 版 SimMaster.Engine 直连本机 vhci，UVC / U3V / CDC 复挂 0.810 / 0.819 / 0.899 s，CDC 两次写 64 读 144 B。MID-360 20 帧点云、400 包 IMU。`tmp/sensor-qa/linux-all-79ja8b0n/`。
  - [x] 两路复挂、主动卸载、退出清理、端口及子进程释放，Linux 新构建复挂 0.816 / 0.897 / 0.906 s，六态图已目检。`tmp/sensor-qa/linux-all-9itist7x/`、`tmp/sensor-qa/wsl-rerun.jpg`。
- [x] **桌面程序图标** · 10m/15m · 4.95M/6.5M。`68e2d00`。换窗核对和引擎共用图标复核，5.0M → 6.5M。定向 7/7，写入 PE、读回六档和目检通过，见 `tmp/final-qa/icon-preview.png`。参考用户附图 `codex-clipboard-97ac6ae9-1369-499a-9bf6-0d4c85182dfd.png`，保留闪电 S 轮廓。白色前景、深灰渐变底与斜切暗纹、圆角外透明，核验打包程序各档 PE 图标及深浅主题。
- [x] **新一轮双包合流复验** · 22m/26m · 15.1M/19.0M，预计 110 次，均输入 0.126M、输出 0.001M。原 20m / 5.5M，补引擎 PE、双板与两路外设核查。双端构建、测试、压缩包核对与桌面实测、分域归档及本地提交。解压 Windows 包复验 OpenOCD 烧录、EmberProbe 波形调试和 WSL 外设，校验脚本树及 PE 图标。本轮追加修改经后续授权随 `alpha.8` 上线。看板标题含核算和预计时间，末尾去掉「本机」，满 60m 转 h+m。压缩前和变更时同步本表及证据。
  - [x] `aad6456` Web 1121/1121、桌面 39/39、脚本 19/19、.NET Release 122/122、C++ 零警告与 CTest 2/2，build all --test --build-render，ZIP 中文空格解压 164 / 3600，34 项 Web 入口与脚本树 1097 项逐文件一致。见 `tmp/final-qa/zipaad6456.json`。· 9m
  - [x] 双 PE 六档一致。三端仅 STUN，托管凭证请求 0，刷新 5896 ms，24 通道，红 3 血量 200 → 180 → 160。桌面离屏四图八态，控制台溢出 0。已目检 `tmp/final-qa/icon-pe.png`、`aad6456-stun.jpg` 和 `aad6456-desktop.jpg`。
  - [x] Windows 随包 90 项，F407 / H723 波形 3569 / 1839 点。WSL2 复挂 UVC / U3V / CDC 2.886 / 2.097 / 2.869 s，雷达分段验 420 包，已目检 `tmp/final-qa/aad6456-wsl.jpg`。
  - [x] `9b91f6b` Pages 与前端共用 `VITE_ENABLE_CF_TURN`。默认静态，离线核验未设置、false、true 三态，164 项均一致，定向 3/3。`tmp/final-qa/pages-dryrun.json`。14.0M → 19.0M，预计增加 32 次，均输入 0.155M、输出 0.001M。
  - [x] 记入 [REPORT](REPORT.md)、桌面/联机/引擎归档及实测矩阵。`SimMaster-20261228-0117-aad6456` Windows 与 Web 本地交付，SHA-256 二次核对通过。
- [x] **用户授权预发布 v0.1.0-alpha.8** · 02:06–02:15，9m/20m · 7.0M/10.0M。
  - [x] 远端最新为 alpha.7，核对候选提交 `c7dde27` 和合流成品差异、发布工作流及默认静态配置。
  - [x] 已推送注释标签 `v0.1.0-alpha.8`，远端解析为 `c7dde27`。[Release 运行](https://github.com/njupt-robomasters/SimMaster/actions/runs/52149898726) 10/10 成功。
  - [x] Web 136 套 1121/1121，Windows 与 Linux .NET 各 122/122，双端光追通过，Web ZIP 完成。Ubuntu 跑桌面与脚本时共跳过 6 项 Windows 专属检查，已在本地 Windows 验证。
  - [x] [预发布](https://github.com/njupt-robomasters/SimMaster/releases/tag/v0.1.0-alpha.8) 三端 ZIP、SHA256SUMS.txt 对账通过。Pages 跳过托管函数，[预览站](https://preview.simmaster.pages.dev/) 实读 `v0.1.0-alpha.8`。
- [ ] **MP-7 双运营商实网** · 待外部条件。01:23 复查仅 WLAN 有默认网关。需两台不同运营商机器互换房主，记录 STUN 直连、首发、掉线及迁移，托管 TURN 暂停。

### 外部项目待验收

- [ ] **外部 `pvision` 仓库（`E:\rm\code\potential\pvision`）工作区提交**：
  - 本轮已完成 `PV-W1 ~ PV-W5`（RTX 3060 ONNX Runtime 1.32 CUDA EP + 深大 `szu_v8n.onnx` + 保留 OpenVINO 回落 + 全部 C++/Web Bug 修复与清理，`ctest 8/8 PASS`），当前改动留在工作区待用户实测确认后提交。

---

## 三、正式 `v0.1.0` 发布就绪检查清单（⏳ 待完成 / 待实测）

- [ ] **双机真实公网跨网联机验收**：复用第二节 MP-7 实网记录，补第三端开火与单次扣血。
- [ ] **Livox Viewer 2 官方上位机实测**：本机未安装 Livox Viewer 2（协议与 `SimSensors.py lidar check` + `0x0000` 广播发现已通过，零防火墙弹窗），待在装有官方上位机的电脑实测 `SIM360_0001` 点云显示。
- [ ] **Linux (`linux-x64`) 实机端到端验收**：验证 `SimMaster-*-linux-x64.zip` 权限位（`0o100755`）、Vulkan `render` 光追、Renode 1.17.1 与原生 Linux USB/IP。
- [ ] **正式版 `v0.1.0` Tag 发布授权**：待上述全部验收无回归后，经用户明确授权再打正式 `v0.1.0` Tag（自动推送生产分支 `simmaster.org` 与正式 Release）。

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
