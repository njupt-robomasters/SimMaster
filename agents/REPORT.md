# SimMaster 完工汇报日志 (REPORT)

## 2026-12-28 Web 冷启、联机与身份

八项 Web 工单完成。代码里程碑 `2641a45`，指定五项 CI 通过，Web 1166 项全过，脚本 19 项通过、2 项仅 Windows 适用。见[工单归档](net/archive/2026-12-28-web.md)和[复核记录](review/E2E-VERIFICATION-MATRIX.md)。

- 7V7 空缓存至菜单稳定 3s，124 → 87 次请求，响应体 79,978,474 → 40,732,574 B，节省 49.07%。WebGPU、WebGL2 共 267 帧未见黑屏。场馆已用 Meshopt，音频原件不变。Mac 核对原生光追统一解码入口，Windows/Linux 真机待验。
- 大厅慢握手未闪空态，全部拒绝时正常收口。Chrome 两处实测 NAT1-3。公开及密码房连刷保留实例和座位，迟到代理与双代理分区恢复后均收敛。MQTT/Nostr 传输加密不变。
- 网络设置、菜单、两图 F12 和身份各态完成实机目检。身份仅接受带完整头部且 UID 与私钥推导值一致的 Ed25519 备份，删除历史导入路径。

## 2026-12-28 v0.1.0-alpha.8 预发布

经用户授权，推送注释标签 [v0.1.0-alpha.8](https://github.com/njupt-robomasters/SimMaster/releases/tag/v0.1.0-alpha.8)。远端提交 `c7dde2721de3415d628e8ff81eb5d360643fa94d` 与预定提交一致。该版含默认仅 STUN、原生 OpenOCD 转发与 SWD 就绪门禁、WSL 调试和桌面圆角图标。

[Release 工作流](https://github.com/njupt-robomasters/SimMaster/actions/runs/52149898726) 首次运行 10/10，Web 136 套 1121/1121，Windows、Linux .NET 各 122/122，D3D12 和 Vulkan 光追均构建成功。Ubuntu 上桌面 35 项和脚本 16 项通过，6 项 Windows 专属测试按平台跳过，已由本地 Windows 验收覆盖。

Windows 291.78 MiB、Linux 242.29 MiB、Web 50.89 MiB，三个 ZIP 和 [SHA256SUMS.txt](https://github.com/njupt-robomasters/SimMaster/releases/download/v0.1.0-alpha.8/SHA256SUMS.txt) 均已上传。清单三项与发布日志及 GitHub 附件摘要全部一致，记录见 `tmp/final-qa/alpha8-assets.json`。Pages 已跳过托管 TURN 函数检出。[预览站](https://preview.simmaster.pages.dev/) 和[本次部署](https://f12a8d27.simmaster.pages.dev/) 均返回 `index-Corursdx.js` 和 `App-D3Og1NQC.js`，实读版本 `v0.1.0-alpha.8`。

耗时与复盘。02:06–02:15 共 9m/20m、6.9953M/10.0M，含缓存输入。约 1m 核对、1m 推送与回读、7m 云端构建和校验。主要耗时在 Web 测试和双端原生编译，首轮成功。累计 12h13m / 1395.6424M。

## 2026-12-28 STUN、桌面图标与调试外设合流验收

本地成品 `SimMaster-20261228-0117-aad6456-{web,win-x64}.zip`，清单 `release/dist/SHA256SUMS.txt`。直接运行 `release/unpacked/SimMaster-20261228-0117-aad6456-win-x64/SimMaster.exe`。线上按本轮约定保留 `v0.1.0-alpha.7`。后续 `9b91f6b` 只涉及工作流、测试和文档。正式发布及双运营商实网条件见 [活跃清单](TODO.md)。

### 验收结果

- 构建 `.\SimMaster.ps1 build all --test --build-render`，TypeScript、Proto 校验、Web 136 套 1121/1121、桌面 39/39、脚本 19/19、.NET 8 Release `-warnaserror` 122/122、C++17 零编译警告、CTest 2/2。React 测试有 act 提示。MuJoCo 非法状态日志来自主动注入 NaN 的恢复测试。另加 Pages 回归后定向 3/3，日志在 `tmp/final-qa/aad6456-*.log` 与 `pages-after.log`。
- 两包 SHA-256、ZIP 魔数、DEFLATE、中文空格路径解压逐文件通过。Web 164 项，Windows 3600 项，34 份 JS、CSS 和 HTML 跨包一致。126 项资源、26 份原音频、2152 份便携 Renode 原文件、3 项扩展齐全。源码、根目录和 Windows 包 OpenOCD 树 1097 项一致，其中 interface 161 个配置，target 402 个文件含 394 个配置。详见 `tmp/final-qa/zipaad6456.json`。
- Windows 桌面及引擎两个 PE 资源组 ID 分别为 1、32512。两者六档逐帧与 ICO 相同。深浅底可辨，四角透明。离屏程序实切 7V7、3V3、1V1、平地，8 个展开收起状态溢出 0，场地道具仅 7V7 可用，程序退出码 0。已目检 `tmp/final-qa/icon-pe.png`、`aad6456-desktop.jpg`，详见 `tmp/drive-qa/panels-axPMEE/report.json`。
- 三个独立静音无头 Chrome，回环 MQTT，禁用 BroadcastChannel。旧配置均写回 none，57 次 RTC 配置仅 STUN，CF 凭证请求 0 次，刷新 5896 ms 回席，24 个通道全开，红 3 三端一致 200 → 180 → 160 HP。已目检设置、诊断和房内浮层 `tmp/final-qa/aad6456-stun.jpg`。详见 `tmp/drive-qa/rejoin-3-Q6yw0c/report.json`。本机默认网关仅 WLAN，双运营商验证仍待另机。
- Windows 解压包和 Ubuntu 24.04 内 Linux 原生引擎各通过 90 项。EmberProbe 预检、烧写校验、暂停继续和波形采样调用实际模块，GDB 并发读写后恢复 RAM。F407 / H723 分别验证 115444 / 157968 B。Windows 随包 3569 / 1839 个样本，Ubuntu 4836 / 2435 个样本。仿真仅 `simmaster.cfg` 且目标板 SWD 开且就绪时可用，关闭、离线、切板拒写。ST-Link、J-Link、CMSIS-DAP 走系统 OpenOCD，已实测原生转发及芯片配置加载到 noinit，实板烧录待接设备。见 `tmp/openocd-e2e/desktop-1798392090127868600/evidence.json`、`linux4.log` 与 [接线指南](../docs/mcu-and-sensors-guide.md#ide-与-emberprobe)。
- Windows 解压包 → WSL2 与 Ubuntu 原生 Linux 引擎 → 同机 Linux 内核 vhci 均实测。前者仅在测试进程注入回环路由，使用原样挂载脚本。UVC、U3V、CDC 依次断开后自动复挂，Windows 2.886 / 2.097 / 2.869 s，Linux 0.816 / 0.897 / 0.906 s。前后 CDC 每次写 64 B，Windows 读 144 / 216 B，Linux 读 144 / 144 B。测试送入同一张 640×480 光追实拍帧，UVC 平均绝对误差 0.563，U3V 逐像素相同。已目检低曝光蓝 3 朝向、平台与轮底一致，`tmp/final-qa/aad6456-wsl.jpg`。退出释放设备、端口与测试子进程。原始报告见 `tmp/sensor-qa/all-4upiuv72/` 和 `linux-all-9itist7x/`。
- MID-360 两端各实收 20 帧点云和 400 包 IMU。NAT 环境从 Windows 直发 WSL 回环为 0/10。另将 Windows 实发的 UDP 原包经测试管道交给 Ubuntu，再经 Linux UDP 回环验收 420 包，CRC、时间戳与整组摘要一致。生产环境虚拟网卡直发按选路代码推演。

### 各阶段耗时汇总

核算至 01:33。前轮 20 项合计 9h51m / 1324.7575M，23:20 续接至本次核算 2h13m / 63.8896M。STUN 20m / 8.7424M，Windows OpenOCD 37m / 20.4330M，WSL 44m / 14.6455M，桌面图标 10m / 4.9481M，01:11–01:33 双包合流 22m/26m · 15.1207M/19M。本机累计 12h4m/14h14m · 1388.6471M/1431.4M，含缓存输入。按响应去重，分项取整，见 `tmp/final-qa/token-usage.md`。

### 过程问题复盘

- 旧 OpenOCD 预检只列 CMSIS-DAP，虚拟板早于服务就绪开放，恢复后还会读到上一拍状态。现由系统程序响应原生探针，虚拟板等待 GDB、Tcl 就绪，读取当前运行态。Ubuntu ST-Link 按宿主版本选用支持的 transport 名称。
- WSL 项目目录启动时的配置监听耗时最多。固定程序目录后，原 13.045 s 仍未就绪的样本降至 2.052 s，监听从 3612 降至 182。44m 含 14m 会话等待。换窗时曾误报阶段计数，已按会话、TODO 及去重记录续接。
- 原桌面 ICO 复用了网站黑色标志，暗色背景下难辨，已独立导出桌面图标。终验又发现 Wrangler 会自动发现根目录函数。已让网页构建与函数检出共用显式开关，未设置、false、true 三种场景本地检查 164 项静态文件均一致。发布命令用参数记录器替代，证据 `tmp/final-qa/pages-dryrun.json`。

## 2026-12-28 桌面深浅主题图标

01:01–01:11 · 10m/15m · 4.9481M/6.5M。`68e2d00`。原 ICO 的 256 px 帧与网站纯黑 favicon 逐字节相同。保留闪电 S 的两条路径，按参考图改为白标、灰色渐变斜纹与透明圆角。修前独立图标回归失败，修后打包定向 7/7。16、32、48、64、128、256 及 512 px 四角 alpha 全 0，白色采样 255/255/255。使用项目打包器写入 Electron 副本，按 PE 资源组读回六档逐帧比对，已目检深浅两组，16 px 可辨。见 `tmp/final-qa/icon-preview.png` 和 `icons-tests.log`。窗口与引擎共用桌面资源，最终解压包复核归合流。

## 2026-12-28 WSL OpenOCD 与 Windows、Linux 两条外设路径

00:17–01:01 · 44m / 55m · 14.6M / 17M，含 14m 会话等待。提交 `b745f6d`。Ubuntu 24.04.1 的 OpenOCD 0.12 仅接受 ST-Link 的 `dapdirect_*`，按命令能力适配 EmberProbe 的 SWD、JTAG 参数。Windows、Ubuntu 各用原生 OpenOCD 载入 F4、H7 脚本。Linux x64 自包含 Release 零警告，原参数复验 90 项，ST-Link、J-Link、CMSIS-DAP 在 noinit 下完成配置，硬件烧录待接实板。Renode F407 / H723 运行中用 EmberProbe 代码预检、烧录校验、控制、Tcl 连续采样，与 GDB 多架构版同时读写并恢复内存，分别采样 4836 / 2435 点，3920 / 1824 个不同值。见 `tmp/openocd-e2e/linux4.log` 和 `linux-1798390568391739186/evidence.json`。

复盘。WSL 从挂载盘大仓启动时，ASP.NET 遍历工作目录并监听用户工程。13.045 s 时 3612 个监听尚未就绪。固定应用目录后 2.052 s 就绪，182 个监听。工作目录含坏配置的两项测试先复现，修复后 6/6。见 `tmp/sensor-qa/boot-before.log`、`boot_probe.log`。首轮 GDB 缺 Python 数据目录，补齐同版本工具数据后复测通过。

同一 Ubuntu 内运行 Linux 引擎并挂给本机 Linux，原生 vhci 路径 UVC、U3V、CDC 复挂 0.816 / 0.897 / 0.906 s，串口两次写 64 读 144 B。Windows → WSL2 仅注入回环选址，用原样挂载脚本复挂 2.101 / 1.979 / 2.200 s，写 64 读 144 / 216 B。画面同向，蓝 3、地面完整，UVC 平均绝对误差 0.563，U3V 逐像素一致。退出回收完成。见 `tmp/sensor-qa/linux-all-9itist7x/`、`all-qvaj3k65/`、`wsl-rerun.jpg`。

MID-360 两端分别本地 UDP 实收点云 20 帧和 IMU 400 包。WSL2 NAT 下跨系统直发回环 0/10。将 Windows UDP 原包经测试管道交给 Ubuntu 后在 Linux 回环验证，420 包摘要、时间戳和 SimSensors CRC 均匹配。产品的虚拟网卡直发为代码核验，`SensorRoute` 选路及 `SensorsBridgeCoordinator` 临时同网段地址走独立链路。见 `tmp/sensor-qa/lidar-x32ukmdk/report.json`。

## 2026-12-28 OpenOCD 硬件转发、SWD 开关与 EmberProbe

12-27 23:40 至 12-28 00:17，37m / 50m，20.4330M / 24M。提交 `219153f`。参考旧版早期启动器的驱动查询和参数转发。系统 OpenOCD 负责硬件接口，选择 `simmaster.cfg` 进入虚拟 SWD。共 1094 个上游文件，修正 7 处依赖路径，加仿真配置和两份许可共 1097 项。项目根目录与引擎发布目录逐字节一致。Windows Release 零警告，.NET 定向 16/16、打包测试 6/6。

EmberProbe 真实预检由只返回 CMSIS-DAP 恢复为系统 14 个驱动。ST-Link、J-Link、CMSIS-DAP 分别加载原生 F4/H7 目标，含路径优先级、离线、错误退出码。原生验证止于 noinit 配置加载，实体板写入待接实物。Windows Renode F407、H723 覆盖 90 项记录，包括 ELF 烧录与校验、暂停/继续/复位、错板、断开、端口冲突和退出拒写。EmberProbe 调试模式与 ARM GDB 同时读写并恢复 RAM，分别取到 1979 / 1982 个周期样本，其中 629 / 728 个不同值。使用 EmberProbe 源码的启动、烧录、控制与 Tcl 采样模块。详见 `tmp/openocd-e2e/source-1798387914132529700/evidence.json`、`accept-win5.log`、`regression-before.log`、`regression-after.log`。

复盘。最早的代理转发无配置查询，后期把查询直接交给仿真分支，挡住了真板预检。原 SWD 发现文件早于端口绑定，启动失败仍能找到板。改为串行切板和双端口就绪后公布。连续调试发现上一拍 Offline 在恢复后短暂保留。即时读取调试状态，连续 12 次 `halt; poll; resume; poll` 回归通过。Linux 自挂载和最终包另记。

## 2026-12-27 默认仅 STUN 与托管 TURN 暂停

23:20–23:40 · 20m/28m · 8.74/10.5M。去掉按域名自动启用，统一归一化启动、恢复、设置写入与临时 ICE 请求。默认构建隐藏 CF Functions，用户手动配置的自建 TURN 可用。托管服务部署后可用 `VITE_ENABLE_CF_TURN=true` 构建，默认仍为仅 STUN。旧配置加载早于保存命令注册，回归发现未进设置的第三端虽零请求，存储仍是 CF。改为读取时迁移并保留自定义 STUN。

预览和正式域名三项回归先复现，类型检查与 6 套 66/66 通过。Vite 成品静音无头三进程，回环 MQTT 与本地 STUN 超时样本，三端配置与持久化均为 none，56 次 RTC 配置仅有 STUN 地址，凭证请求 0，24 通道全开，蓝 3 刷新 8043 ms。实看四态，默认选中仅 STUN，切换自建 TURN 后首行稳定，诊断显示样本不足，房内名册正常。测试首轮临时预览缺少共享资产，改用仓库资产目录后无报错。见 `tmp/drive-qa/rejoin-3-jwiOft/{report.json,stun-overview.png}`。

## 2026-12-27 v0.1.0-alpha.7 预发布

**阶段进度 · 20/21** · 核算至 23:17 · 预发布已完成，双运营商实网待排期。

已按用户授权推送注释标签 `v0.1.0-alpha.7`，远端指向 `88f5b62323a0c21c9c7e53d06cc2ad9d0d1e9266`。GitHub Actions 23:05–23:13 首次运行 10/10 通过。Web 1119/1119、Windows 与 Linux .NET 各 120/120。两个平台的光追、Web 包和桌面包均构建成功。[工作流](https://github.com/njupt-robomasters/SimMaster/actions/runs/52127359587) · [预发布](https://github.com/njupt-robomasters/SimMaster/releases/tag/v0.1.0-alpha.7)

GitHub Release 状态为预发布，Web、Windows x64、Linux x64 和 SHA256SUMS.txt 共四项均为 uploaded。三个 ZIP 在 [SHA256SUMS.txt](https://github.com/njupt-robomasters/SimMaster/releases/download/v0.1.0-alpha.7/SHA256SUMS.txt) 中的摘要与发布日志和 GitHub 附件摘要逐项一致。预览站与本次部署均指向 `index-BK5BRTr8.js`，入口引用的 `App-V9Lt1AzW.js` 返回 HTTP 200，实读版本 `v0.1.0-alpha.7`。[预览站](https://preview.simmaster.pages.dev/) · [本次部署](https://16705868.simmaster.pages.dev/)

06:11 起累计 9h51m / 11h20m、1324.8M / 1354.4M，含缓存输入。发布与追加核查 19m / 35m、7.34M / 10.0M。GraphQL 一度返回 EOF，改用远端 Git 引用和 GitHub REST 核实结果。临时旧版解压目录清理被本机策略拦截，Windows 新包改为流式解压并逐项对照展开目录。预览站 POST `/api/turn-credentials` 于 23:15 返回 503 `TURN_NOT_CONFIGURED`。按本轮最后约定，原生 OpenOCD 配置与圆角桌面图标排入下一轮。

## 2026-12-27 全链路攻坚与追加工单总对账

本地成品 `88f5b62` 经中文空格路径、三端联机实测与看图验收。房主自己行 0 个管理按钮，NAT 和连接标签间隔 4 px，三端授权前后与撤销共 27 行。实测与复盘见下文和[实机矩阵](review/E2E-VERIFICATION-MATRIX.md)。

### 各阶段耗时汇总

- [联机](net/archive/2026-12-multiplayer-webrtc-and-identity.md) · MP-7 本机与 MP-6 诊断 26m，MP-1～5、MP-8 2h05m。覆盖刷新重开、身份互斥、移交、当事人权限通知、BGM、权限色、信令与 NAT。双 NAT3 仅反射候选路径由模拟测试覆盖。
- [引擎](engine/archive/2026-12-engine-mcu-and-sensors.md) · 操控分源与 OpenOCD 1h31m，外设与 Renode 56m，随包复挂 12m。双板 VT13 登高后基地 50% 到期，高地 25%。F407 / H723 调试桥 65 项通过。
- [渲染](render/archive/2026-12-migration-and-rt-polish.md) · 道具、冷启和限频 1h07m，蓝 3 接地 11m，并发 6m。两组实时段主视口均 59.998 FPS，工业相机 59.931 / 59.998 FPS。饱和推理负载下相机最低 56.78 FPS。
- [仿真](physics/archive/2026-12-sim-referee-and-audio-parity.md) · 席位车型 34m、空中位 12m、射击 10m、资产 44m。四图、双车、空中位拦截、ZIP 重登与双后端点射均复核。[界面](hud/archive/2026-12-hud-parity-and-ui-polish.md) · 品牌 27m、名册 15m。
- [合流](desktop/archive/2026-12-desktop-packaging-and-ci.md) · 审计 1h49m，接手 39m，规则与审图 15m，归档 6m，压缩交接 49m，合流 2h12m / 37.77M。全量基线 `41f69fb` 通过 build all --test，Web 1114/1114，.NET Release 120/120，原生渲染构建零警告、CTest 2/2，桌面 39/39、脚本 17/17。后续 HUD 变更按模块验证，最终类型检查与 7 套 74/74 通过。测试日志有 React act 和 Node DEP0190 提示。

### 过程问题复盘

前段三个并行会话共 1001.75M，长上下文重复输入用量较高，后续改为单会话。跨窗曾误报进度，已按 TODO 和去重台账恢复。名册将连接标签混入操作区并额外绘制禁用占位，旧断言固化了该表现。终验改量 NAT 间距和可用按钮数量。三人拓扑补测发现缓存旧节点、对径遮线和小窗星标重叠，已补真机截图和最小画布回归。

双运营商实网需另一运营商机器和可用 TURN，预览站接口返回 503 TURN_NOT_CONFIGURED。正式发布另需 Linux 实机、Livox Viewer 2 和正式标签授权。架构提案及下一轮 OpenOCD 和图标需求见[后续清单](TODO.md)，pvision 提交待用户验收。

## 2026-12-27 `88f5b62` 房间名册三端终验

22:39–22:54 · 15m / 18m · 4.32M / 8.0M，含上节的成员行修改与测试。`SimMaster-20261227-2248-88f5b62-{web,win-x64}.zip` 通过魔数与 SHA-256。Web 中文空格路径解压 164 项，Windows 流式解压并逐项与 `release/unpacked/` 对账 2506 项，跨包 34 份 JS、CSS、HTML 相同，126 项资源、26 份原样音频、2152 份上游 Renode 与 3 项扩展齐全。见 `tmp/final-qa/ziproster.json`。

三进程 Chrome 静音无头、禁用 BroadcastChannel，回环随机端口。蓝 3 刷新回席 5638 ms，24 条通道全开，红 3 血量三端均为 200 → 180 → 160。授权前、授权后、撤销后三端共 27 行，NAT 与连接标签均相隔 4 px，右侧操作距行边 9 px，溢出 0。房主本机行 0 按钮，自授权、自撤销、自移出均返回 false。实点连接标签选行、授权和撤销，悬停 NAT 提示在视口内。已目检 `tmp/drive-qa/rejoin-3-sVCi43/roster.png`，四态标签与操作分布正确，通知发给当事人。报错、残留进程均为 0，退出码 0/0/0。详见同目录 `report.json`。

## 2026-12-27 房间名册连接信息与本机管理按钮

22:39–22:46 · 8m · 1.90M。参赛与观众列表共用的连接标签原先跟随右侧按钮组，造成 NAT 和链路类型之间留空。本机行另渲染两个禁用占位。将连接状态与时延放到 NAT 后面，有效操作独立靠右。房主、代理与管理员的本机行隐藏管理按钮，联机命令继续拦截自授权、自移出。旧断言先复现两处占位，改后类型检查与 7 套 74/74 通过，详见 `tmp/final-qa/roster-{before,after}.log`。

## 2026-12-27 `e79b819` 双包与三端四态复验

22:24–22:36 · 12m · 3.54M，含看板格式与缩窗修复。`SimMaster-20261227-2232-e79b819-{web,win-x64}.zip` 重建 Web、沿用已验原生组件，中文空格路径解压对账 164 / 2506 项。34 份 JS、CSS、HTML 跨包相同，资源 126、原样音频 26、上游 Renode 文件 2152 及扩展 3。见 `tmp/final-qa/zipstar.json`。

三独立 Chrome 静音无头，禁用 BroadcastChannel，回环 MQTT。蓝 3 刷新回席 6251 ms，24 条通道开放。射击前后弹号 196609 / 589825，红 3 三端血量均为 200 → 180 → 160。缓存 3 / 4 / 3 个节点，浮层均显示 3 人 3 边、全直连。三端默认、悬停、最小窗口、最小窗口悬停共 12 次检查，标签、昵称、房主星标和节点均无重叠、无越界。跨中心连线与本机中心最短距离 94.78 / 62.72 px。平移 20 px 实移 19.81 px，复位误差 0。错误为零，进程退出 0/0/0，残留 0。目检 `tmp/drive-qa/rejoin-3-j1OdSE/links.png`，两种尺寸三个标签分离、悬停路径高亮、星标在昵称下方。原始数据见同目录 `report.json`。

## 2026-12-27 最小拓扑画布复核

22:16–22:24 · 8m · 2.54M。`cc3ab65` 中文空格解压两包，164 / 2506 项与 34 份 Web 跨包文件逐项核准。`tmp/drive-qa/rejoin-3-dJn471/links.png` 三条线和三张标签已分开。测量脚本最初将圈内席位与设备文字计为圈外标注，调整为仅测外部文字。`tmp/drive-qa/rejoin-3-PVm50L/report.json` 三端默认画布无重叠，房主端最小画布的星标与上方昵称重叠 11.03 px。补拖动缩窗回归，改用等比适配并换算平移距离。`tmp/final-qa/star-{before,final}.log` 修复前失败，修复后 7 套 67/67、类型检查通过。

## 2026-12-27 组网拓扑连线与标签避让

22:00:06–22:15:49，15m43s / 3.823025M，计入合流。三人全连接时两个外侧成员位于本机正上方和正下方，第三条线与前两条完全重合。原尺寸 `tmp/drive-qa/rejoin-3-3fx5fm/HostQA-graph.png` 底部两张标签相交。几何回归在默认与最小画布量得标签离中心仅 13 / 35 px。保留本机居中和原有节点排序，跨中心的连线按二次曲线绕行，标签沿同一曲线定位，为房主标记、昵称和相邻标签预留空间。排查调用点为同一拓扑浮层，2、3、5、6 节点回归、类型检查和 7 套 67/67 通过，见 `tmp/final-qa/edge-{before,final}.log`。

## 2026-12-27 `e1edb7c` 名册与拓扑成品复验

21:52:34–21:57:42，5m08s / 1.858593M。重建 Web，复用此前已验原生组件，`SimMaster-20261227-2154-e1edb7c-{web,win-x64}.zip` 逐项解压对账 164 / 2506 项，双包 34 份 JS、CSS 和 HTML 逐字节相同，126 项资源、26 项音频、2152 份上游 Renode 文件与 3 份扩展齐全。见 `tmp/final-qa/zipmesh.json`。

21:57:42–22:00:06，2m24s / 0.736130M。禁用 BroadcastChannel、静音无头三独立 Chrome、回环 MQTT，蓝 3 刷新 5.963 s。三端路由缓存各有 4 条记录含 1 条旧通告，名册和拓扑均为 3 人、3 边、全直连、均 1 ms。24 通道全开，前后首发弹号 196609 / 589825，红 3 在三端均为 200 → 180 → 160 HP，报错和残留均为 0。目检 `tmp/drive-qa/rejoin-3-3fx5fm/mesh.png`，三端房间汇总与节点一致，三点共线导致两名客机间的连线穿过本机节点，需核对绘制与标签边界。

## 2026-12-27 刷新后组网汇总复核

21:42:47–21:52:34，9m47s / 3.434096M，计入成品合流。`41f69fb` 三端重现，刷新蓝 3 用时 6.033 s。三端均有 3 名成员，路由器仍缓存旧连接的链路通告，面板将旧连接当作第 4 名在线成员，绘出 5 条边并报“部分受限”。拓扑改为名册与现用中继路径，剔除过期边，延迟和可达性只统计名册内在线目标。核查覆盖战车、房间面板、拓扑浮层和路由恢复判断。两条回归先复现，补测直连与 TURN 混合，定向 7 套 59/59，类型检查通过。证据 `tmp/drive-qa/rejoin-3-IMAWcW/report.json`、`tmp/final-qa/topo-{regression,fix}.log`，新成品待复验。

## 2026-12-27 `41f69fb` 合流与审图

21:07:38–21:14:51 构建与交接 7m13s / 1.835949M，21:16:49–21:26:58 验证与审图 10m09s / 3.207141M。类型检查、Web 136 套 1114/1114、`build all --test`、.NET Release 120/120 零警告。中文空格目录解压 Web 和 Windows，164 / 2506 文件逐项对账。单机、导入与双端共 42 次车型核对，禁用空中位菜单 162 点，双后端各 15 组射击和桌面四图通过。原生锁鼠在无头环境返回错误，射击使用应用捕获分支。

三端蓝 3 刷新 5.832 s，24 通道全开，红 3 血量 200 → 180 → 160。目检 `tmp/final-qa/41-{seat,roster,shot}.jpg` 和 `tmp/drive-qa/rejoin-3-v59j5V/contact.png`，房主名册两条直连，组网汇总显示“部分受限”。加入刷新前后节点与汇总核对。见[实测矩阵](review/E2E-VERIFICATION-MATRIX.md)。

## 2026-12-27 反向挂载随包脚本复验

21:14:51–21:16:49，1m58s / 0.639621M，外设合计 11m51s / 3.983183M。`41f69fb` 中文空格目录解压，随包原样脚本与仓库 SHA-256 相符。测试进程加载包内 EngineServer，仅指定 SensorRoute.Local，经本机 WSL NAT 的 localhost 转发连接 Ubuntu vhci，原生 NAT 网卡选址由单测覆盖。UVC、U3V、Renode CDC 复挂 2.637 / 1.981 / 2.205 s，前后各取 5 / 3 帧，串口前后均写 64、读 144 B。MID-360 点云 20/20、IMU 400/400 校验通过。禁用、退场卸载、端口回收通过，两个引擎退出 0，vhci 空闲，子进程残留 0。目检低曝光画面，原图、UVC 复挂前后及 U3V 的蓝 3 装甲、轮底与平台边界一致。证据 `tmp/sensor-qa/all-3gex1puz/{report.json,contact.png}`。

## 2026-12-27 WSL 反向挂载与断线复挂

20:57:45–21:07:38，9m53s / 3.343562M（预算 20m / 6.0M，含后续解压包复测）。反向脚本现随预期宿主选择本机接口。镜像模式绑定 127.0.0.1:0，NAT 模式取到 Windows 网关的出口地址，Python 2/2。此机 WSL 为 NAT，实测通过测试进程仅注入 SensorRoute.Local，加载 425650a 解压包的引擎组件与新版脚本，经 localhost 转发走真实反向握手和 Ubuntu vhci。UVC / U3V / CDC 强制断开后分别 2.535 / 2.045 / 2.846 s 自动复挂，重新配置次数均为零。UVC 前后各 5 帧，U3V 前后各 3 帧像素逐字节一致，曝光回传 4100 μs。Renode CDC 前后写 64 / 64、读 144 / 168 B。主动禁用与退出释放通过，vhci 占用归零。目检低曝光蓝 3、平台与朝向一致，见 `tmp/sensor-qa/camera-newxm0a_/contact.png` 和 `tmp/sensor-qa/cdc-qlx9g9cy/report.json`。复核结果见上节。

## 2026-12-27 光追与 CUDA 并发复核

20:50:10–20:55:56，5m46s / 1.671262M。425650a 中文路径解压包，RTX 3060 Laptop 插电，D3D12 硬件光追高画质均衡，1980×1046 主视口和 1440×1080 工业相机，WSL pvision CUDA Graph。目检场地、蓝 3 轮底及完整装甲，低曝光与设置相符。默认 68° 和显式预设 1 的 60° 各连续 15 s，主视口均 59.998 FPS，相机 59.931 / 59.998 FPS，独立帧检出 899/899 和 901/901。实时段两路序号连续，零黑帧，主视口 P99 为 17.79 / 18.46 ms。饱和循环推理 161.44 / 157.00 Hz，主视口 59.998 / 59.999 FPS，相机 59.89 / 56.78 FPS，轮询各跳过 1 / 4 帧。渲染与推理退出码均为 0。见 `tmp/final-qa/rt-compare.jpg`、`tmp/drive-qa/pvision-rt/{load-d2ju1gfs,load-dboaz_xu}/summary.json`。

18:18 样本平均渲染 21.52 ms，超出 16.67 ms 后触发 500 ms 相机 30 FPS 背压。两次复测平均 2.92 / 3.04 ms，负载样本核心频率中位 1912 / 1938.5 MHz，功耗 108.5 / 107.9 W。预设 0 会钳制到 1，切回同视角后未复现慢帧。历史样本缺少当时的频率与供电记录，慢帧上游原因待出现时同录核实。

## 2026-12-27 COMBAT-SINGLE-SHOT 首轮连发与弹丸预热

20:38:44–20:47:20，8m36s / 3.334144M，含双端实测。预热按可见性遍历，漏掉弹丸池。首次 250 ms 长按中，WebGPU 曾有 180 ms 帧间隔，仿真按上限仅推进 50 ms，丢了第 3 发。17/42 mm 飞行、拖尾和静止共六组实例在原场景和目标格式中提前编译，逐个还原可见性。相同管线复用。类型检查通过，渲染 3 套 24/24。

独立静音无头 Chrome，生产 WebGPU 和 WebGL2 各 15 组。无头原生锁鼠返回 pointerlockerror，测试仅在该页禁用原生锁鼠接口，使用应用自带捕获分支、CDP 可信鼠标事件和实发弹订阅。10 Hz 亚帧、50、80、250 ms 为 1/1/1/3 发，两后端分别连测三次长按均 3 发。15/25 Hz 亚帧与冷却内短按均 1 发。右键未锁定 0 发、锁蓝 3 点按 1 发、长按 3 发，双键松开 600 ms 无补发。红 1 重装 360、60 ms 各 1 发。目检十字线、热量环、蓝 3 与重装 HUD 正常，退出 0/0，见 `tmp/final-qa/shots.jpg`、`tmp/drive-qa/shotqa-{yJC5Dl,m1Wzzs}/report.json`。

## 2026-12-27 SEAT-VEHICLE 成品复验

20:27:12–20:35:35，8m23s / 3.298034M。补回单人设置和战车面板的 ZIP 拖入。导入只注册目录，主动选车后变更当前席。兼容单个 BIN 对应的 Meshopt 虚拟缓冲，保持外部文件限制。2 套 16/16，类型检查通过。独立 Chrome WebGPU 拖入 6,414,072 B 过洞变体，换型、重登、切红 7 再回红 3，4 次均通过。两进程禁用 BroadcastChannel，回环 MQTT 入房 243 ms，四通道连通。红 7 / 蓝 7 登录、蓝 7 切轮腿留空、移交、刷新管理员、红 3 切过洞后换人，双端 24 次车型与物理核对通过，进程退出 0/0。目检 `tmp/final-qa/seat-zip-room.jpg`，详见 `tmp/drive-qa/{ziptest-8NPw8M,models-2-8UQdKc}/report.json`。

## 2026-12-27 SEAT-AERIAL 成品复验

20:21:47–20:27:12 交接与层级修复 5m25s / 1.696586M，计入合流。裁判台和计分栏处于同一层，后绘制的裁判台遮住计分栏内的菜单。计分栏置于常驻 HUD 上方，7V7 与 LAB 各测红 6、蓝 6、蓝 7，162/162 命中，WebGPU 退出码 0。4 套 61/61 与类型检查通过。已目检 `tmp/final-qa/aerial-fixed.jpg`。

## 2026-12-27 合流回归

- 20:10:19–20:15:30 单机 5m11s / 1.559948M，解压包观战登录红 7、红 3、强制上线蓝 7 和红 7、换型、登出重登、快速三次换型、刷新后跨席，共 14 次核对下拉框、裁判、物理、WASM 和输入能力。见 `tmp/drive-qa/seats-d1waFv/report.json`。20:15:30–20:21:47 空中位 6m17s / 4.502655M，发现 LAB 手写名单漏列 6、106，改为按裁判名册生成。四套 51/51 与类型检查通过。WebGPU 两图四席禁用、直接选座及两种强制上线指令均拦截。目检 `tmp/final-qa/{seats,aerial}.jpg`，按钮、型号和卡位正确，裁判台压住蓝方右键菜单底部，待处理。
- 20:01:06–20:07:40，6m34s / 2.816271M。最新本地成品 `SimMaster-20261227-2005-425650a`，Web 全量 136 套 1108/1108，协议生成复核通过，`.\SimMaster.ps1 build all --test` 类型检查与 .NET Release 120/120 通过。C++ 沿用本轮 `--build-render` 零警告产物，CTest 2/2、桌面 39/39、脚本 17/17。中文空格解压校验两包 164 / 2506 个条目、126 项资源、26 份原样音频和 2152 个上游 Renode 文件。详见 `tmp/final-qa/{final-web.log,425650a-build.log,zip425.json}`。联机及单机交互待验。
- 19:50:25–20:01:05，10m40s / 3.919692M。`81f34be` 修复房主切图时管理员迟到的房规或参数覆盖新赛场、已清空的道具被旧检查点带回。密码房恢复测改用选座命令，HDR 冷加载改验 24 ms 仍在等、25 ms 触发回退。6 套 48/48 与收紧切图断言后 2 套 16/16，类型检查通过，.NET Release 契约 12/12。详见[联机记录](net/archive/2026-12-multiplayer-webrtc-and-identity.md)。

## 2026-12-27 追加席位与射击工单

- COMBAT-SINGLE-SHOT 17 mm 只消费当前帧触发，42 mm 保留上升沿和自瞄等待。输入、弹道、自瞄 4 套 53/53，类型检查通过。19:26:00–19:27:25，1m25s / 0.564082M。成品浏览器待验。
- SEAT-AERIAL 7V7、LAB 保留 6/106 卡位，旧登录转观战，P 面板与裁判强制上线禁用。类型检查与 5 套 64/64 通过，19:20:25–19:26:00，5m35s / 1.895191M。此前压缩与恢复 31m41s / 0.435328M 单列，成品复核待验。
- SEAT-VEHICLE 登录沿用目标席位车型，主动换型走独立命令。单机按席恢复，房间空席配置复用既有 RoomMeta。9 套定向 87/87，类型检查通过。代码阶段 20m26s / 9.018271M，成品交互待验。见[物理归档](physics/archive/2026-12-sim-referee-and-audio-parity.md)。

## 2026-12-27 全量工单对账与六域归档

- 18:40:30–18:41:45（1m15s / 0.636388M）换窗后曾误报 0/3。已将看板续接写入[根入口](../AGENTS.md)与[协作流程](shared/workflow.md)，压缩前带完整看板，缺失时按 TODO 与用量记录还原。复算 12/19，首个未验项为 SEAT-VEHICLE。根入口 4935 B。
- [全目标清单](TODO.md) 以 19 个一级项跟踪原工单与追加要求，12 项已验。重复需求按最新约定合并。根入口和[协作流程](shared/workflow.md)约定先登记、随验收打钩、逐阶段归档、完工对账。核验 10 份文档的本次链接和一级计数。
- 06:11:12–17:55:47（UTC+8）四会话有效时段并集 4h30m30s，3,501 次调用共 1233.979526M，含缓存 1214.740934M、未命中输入 17.799338M、输出 1.439254M。按工单切换时间估算归属，65 段各归一处，分域时间存在重叠。高用量主要来自多会话长上下文重复输入。17:55:47 以后按单会话核算。
- [联机](net/archive/2026-12-multiplayer-webrtc-and-identity.md)、[引擎](engine/archive/2026-12-engine-mcu-and-sensors.md)、[渲染](render/archive/2026-12-migration-and-rt-polish.md)、[物理与资产](physics/archive/2026-12-sim-referee-and-audio-parity.md)、[界面](hud/archive/2026-12-hud-parity-and-ui-polish.md)、[桌面与合流](desktop/archive/2026-12-desktop-packaging-and-ci.md)已记录时间、用量、根因和复验数据。此前清单做完即删，换窗容易漏掉局部待验项。改为保留整单完成状态，按原工单和追加要求核对后再精简。
- 17:55:47–18:10:24 用量、看板与审图 14m37s / 4.804495M，18:10:24–18:21:30 蓝 3 复查 11m06s / 3.455596M，18:32:39–18:37:07 全量归档 4m28s / 1.101780M（预算 8m / 2.0M）。席位、射击、光追并发、出厂外设与实网进度见活清单。

## 2026-12-27 七目录资产迁移与 `8bfe733` 解压包终验

- 蓝 3 陷地源于并发测试固定底盘 z=0.20 m，左右轮底低于赛场 89.19 / 148.96 mm。临时脚本改为在平台中线按 MuJoCo 18 点射线与零关节几何摆放，底盘 z=0.348956 m。解压包光追实测双侧轮胎接地，装甲下缘完整，UVC / U3V 复挂 1.667 / 1.483 s。见 `tmp/final-qa/blue3.png`、`tmp/sensor-qa/camera-igztxida/report.json`。本次另测 CUDA 并发视口 / 相机 46.53 / 30 FPS，记录见 `tmp/drive-qa/pvision-rt/load-kawvkf9p/`。
- 已目检 [五模块成品复查](review/E2E-VERIFICATION-MATRIX.md) 的 8 组拼图。三端刷新回席 5.646 s，两发后红 3 为 160 HP。两种后端前哨停转后均保持角度，四图面板可见性正确。临时测试脚本调整制动和车身姿态后，双板 VT13 连跳着地 x=3.102、z=0.484 m，高地金盾 25%。WSL 的 UVC 与 U3V 断开前后分别各 5 和 3 帧，CDC 写 64、读 144 字节，三路复挂均低于 1.8 s。外设测试用隔离回环桥，随包反向脚本已静态复查。
- `8ef3ca0`、`c93f0f7`、`d175440`、`9cbc6ac` 合并目录和文件索引。七目录的第七项采用跨场馆共享的 `textures/`。单份 `assets/manifest.json` 覆盖 126 个文件共 71,260,252 B。修正 15 份 GLB 的 57 个引用，26 份音频逐项同源。四图两车 MuJoCo 各跑 100 步。Chrome 从 `4b07722` 原地升级，IndexedDB 128 → 126，旧条目 0，第二次全量预缓存 126 次命中、下载 0 B。
- `.\SimMaster.ps1 build all --test --build-render` 通过。TypeScript、协议校验通过，C++ 与 .NET Release 零编译警告，.NET 115/115、桌面 39/39、脚本 17/17、CTest 2/2。Web 全量 1091/1094，`8bfe733` 更新赛场原子选择与已确认暖橙色的三条旧断言，两套受影响测试复跑 24/24。测试日志保留 jsdom act 与 Node DEP0190 提示。
- `release/dist/SimMaster-20261227-1031-8bfe733-{web,win-x64}.zip` 的文件数 164 / 2506，魔数、散列、资源均匹配。Windows 包含完整 Renode 原文件 2152 份及插件、板卡描述 3 份。中文空格目录解压启动，`openocd_proxy/bin/openocd.exe` 运行 F407 / H723 的 GDB、Tcl、EmberProbe、ELF、离线及透传共 65 条检查。见 `tmp/final-qa/zip.json`、`tmp/openocd-e2e/desktop-1798338866708456800/evidence.json`。
- 复查转由主会话执行。阶段结束、审图后与 0.10M 上下文触发压缩，工单按 10 分钟与 80% 预算检查点核算。用量和分时归属见本地 `tmp/final-qa/token-usage.md`。

## 2026-12-27 断线恢复、快速入场与同席首发复验

- `5f20287`、`4b07722` 使未完成身份验证的成员保持等待，临时断线保留恢复资料。快速加入 7V7 时按房主最新场景完成加载，五处赛场值一致。两独立 Chrome 实测，密码房断信令 13.019 秒后再次刷新，恢复信令 612 ms 回蓝 3，主动退出清空记录。普通房在身份应答前房主退出，客机保持等待并超时退出选举。目检 7V7 小地图、7:00、蓝 3 和 3V3 观战态。见 `tmp/drive-qa/room-recovery.png`。
- `fc4ceb5` 按本次入房序号与本地发射顺序区分网络弹号，同弹贯穿发射、命中和落地。HIL 实发判据随弹，直控热保护独立。定向合流 51/51，快速入房 72/72。主线成品禁用 BroadcastChannel，回环 MQTT 三独立 Chrome 24 通道，蓝 3 刷新 5.778 秒回到原席位，前后本地首发均为 1，网络弹号 196609 / 720897，三端每次各 1 枚、红 3 血量 200 → 180 → 160，三端退出码 0。目检成员浮层、席位、场景与血量。见 `tmp/drive-qa/rejoin-3-euldsc/`。

## 2026-12-27 切图与切席、备用信令、外设复查

- `f0a03ae` 修复 HIL 启动即丢控制标识、旧停止通知覆盖新席位、切席瞬间额外启动红 1。桌面 WebGPU、真 Renode 双板，裁判仅将红 3 放到高地前地面，VT13 两跳峰值 0.603 / 0.687 m，落地 x=3.424、z=0.484 m。离开基地后金盾 50% 倒计时消失，登高只显示 25%。P 面板红 3 → 红 4 的启动列表为 [3,4]，退出发送一次停止，1.25 秒迟到帧 78 → 0。见 `tmp/drive-qa/climb-Yu6pZ9/{drive,seat}.png` 和 `hil-key-llEDiW/report.json`。定向 58/58，音频浮层实点两次试听，2 个滑条、溢出 0、播放游标 6.89 → 8.60 秒且保调。见 `tmp/drive-qa/audio-k9EcWF/`。
- `055a08b` 雷达遵守指定回环地址与临时端口，20 帧点云、400 包 IMU 校验通过，5 个 UDP 端口回收。成品引擎经隔离回环管道接入真实 WSL vhci，UVC 断流前后各 5 帧，误差 0.47，U3V 各 3 帧逐字节一致，曝光反控 4100 μs。真 Renode 上板 CDC1 各写 64、读 144 字节。三者自动复挂 1.854 / 1.585 / 1.749 秒。实拍蓝 3、装甲灯与朝向一致。见 `tmp/sensor-qa/{lidar-qdcj4ufc,camera-duxp6u5j,cdc-73aly7pg}/report.json`。出厂反向 helper 仅做静态复核。
- 非 7V7 的裁判台隐藏道具标签、接管标记、调试面板与折叠提示并释放订阅。独立光追控制台按已装配场景决定道具入口。成品 Electron WebGPU 从打开的 7V7 道具页依次切 3V3、1V1、平地，再回 7V7，裁判操作可用，溢出 0 px，页面错误 0。独立渲染器强制开启道具面板复测四图，仅 7V7 显示。原图见 `tmp/drive-qa/panels-oQGRbl/`、`tmp/drive-qa/native-panels-ik5z65xq/`。
- `f6f184b` 房间信令接入 Nostr 备选，双方需支持 WebCrypto 并启用共同可达的中继。两独立 Chrome 进程使用本地 MQTT、NIP-01 与 TURN-TCP，实测正常 MQTT 229 ms，Nostr 发布 0；房主、客机、两端 MQTT 不通及 broker 隔离时 1181～1242 ms 入房，四通道收发，注销 14/14，定向 90/90。见 `tmp/wt-mp1-room/tmp/nostr-V8stdc/report.json`。
- `8f4c8dd` 采集权绑定控制租约，串口和相机失联至多重试三次，MID-360 独立开关。外设定向 8/8，Web 4/4。Windows 与 Linux 便携 Renode 分别 2152、2075 个原文件逐项 SHA-256 匹配，另含插件及两块板卡描述。见 `tmp/wt-mp2-host/tmp/renode-review/hashes.json`。
- `c138fbf` HIL 过功率通过房主按席位、赛场和重置代号裁决。缓存改名、换包和并发清理定向 73/73，真实 Chrome 复用 51 个文件共 5,176,605 字节，回源 0，并发清理后剩余 0。见 `tmp/cache-idb-YjbSCc/report.json`。
- RTX 3060 Laptop 6 GB，D3D12 硬件光追 + WSL pvision ONNX Runtime 1.32 CUDA Graph，对 1440×1080 实时 SHM 工业相机推理 15 秒，891 个独立帧中 889 帧检出蓝 3。主画面 59.998 FPS，相机 59.865 FPS，推理 59.398 Hz，主帧间隔 P95/P99 17.57/19.03 ms，900/898 双路序列连续。原始帧循环饱和推理 153.66 Hz 时主画面 59.999 FPS、P99 21.50 ms。目检低曝光横向画面和装甲板清晰。见 `tmp/drive-qa/pvision-rt/load-l4lt4t65/summary.json`。

## 2026-12-27 桌面操控、品牌与光追阶段验收

- `6e16748` 接入直控、HIL 和远端操控服务，`d4778c4` 实现隔离配置的 Electron 持续离屏渲染。真实 Renode 轮腿车从基地起步并跳跃，基地增益从持续 50% 变为 2 s 倒计时再消失。独立用裁判开局位置复核高地，x=3.489 m 仅显示 25%，切回直控图元 44 → 0。见 `tmp/drive-qa/hil-rXKpfr/report.json`。
- `ac7726b`、`2b31482`、`7d0160b` 完成口令证明、观众图元和远端连续插值。桌面和 Chrome 观众均收到 44 图元，密码房重开后实测 11,239 个非透明像素，切直控后画布卸载，主动退出清空房间凭据。见 `tmp/wt-mp4-audio/tmp/drive-qa/sight-vzfhqG/report.json`。`fd0390b` 对资源做大小、类型与摘要校验，实测损坏的 79,573 B 语言包自动重取。`4542c80` 按用户要求撤回本轮移动端修改。
- `dddee7e`、`7d07701` 生成原生 `openocd_proxy/bin/openocd.exe` 和脚本，复用引擎运行时。源码、桌面运行时各 65 条记录，双板 F407 / H723 真 Renode、3333 GDB 写读及还原、6666 Tcl 离散采样、中文空格 ELF 烧录校验、EmberProbe 身份和控制、断线、占用、透传真实 OpenOCD 均通过。定向 13/13，见 `tmp/openocd-e2e/`。
- `b05be2a` 独立 S、双色字标、启动页与双语 README。浏览器明暗单行中心差 0.008 px，16/32 px favicon 像素纯黑，桌面 PE 六档图标一致。定向 63/63，见 `tmp/wt-mp1-room/tmp/brand/`。
- `4ec4aa5`、`c278f49` 修复托管道具权威及四级双臂随机规划失败。相同 12 个种子修前红方失败 6 次、蓝方 7 次，修后两队各 22 个种子均通过，定向 12/12。成品前哨站停转 1.8 秒角度恒定 2.808333 rad，像素平均绝对差 2.764 → 0.013，基地展开 1、能量机关锁定 31、科技核心双臂 4 级、飞镖闸门 1。见 `tmp/drive-qa/props-rvav5R/`。
- `d315792` Diligent 并行编译、按赛场延迟装配、相机独立限频和背压。Windows C++ 零警告、CTest 2/2。RTX 3060 Laptop，D3D12 1980×1046 硬件光追高画质，独立新缓存启动 6.416 s、热启 4.614 s。相机 1440×1080 请求 150 FPS，热态 9 s 视口发布 59.78 FPS，相机 59.11 FPS，稳态遥测 P99 帧间隔中位数 16.68 ms。请求 15 FPS 且持续上送高频挂点，修前 59.8 FPS，修后 15.0 FPS。含实验平地的 4 张赛场切换 17～335 ms。见 `tmp/drive-qa/bench-{tidcuodr,y97qj8o3,giwoh574}/report.json`。上述测量为独立渲染器和工业相机双路。

## 2026-12-27 MP-1～5、MP-8 房间恢复与主机交接

- `cd829b5`、`b9b92db` 持久化页面、房间实例和席位，验签回房并限制同源重复恢复。独立 Chrome 三端成品实测，原房主移交后刷新 4.8 s 恢复管理员和红 3，接任房主关闭重开 9.9 s 恢复房主与蓝 3。第二标签页停在主菜单。
- `4cd50d0`、`cf24619` 区分永久移交、代理移交和原房主回归，战车右键移交后三端各收到一次提示。单独授权、撤销与全部撤销按同房已验证的成员状态触发，排除入房与交接。权限文字 `#E09F5A`，成员 `#9EB5CE`，代理接管使用蓝框与在线绿点。联机指令和 HUD 定向 28/28。
- `1999d0b` 至 `7783604` 接入主机时钟、暂停游标与可靠检查点，校正跨通道乱序。双端成品 BGM 暂停偏差 0.3 ms、恢复偏差 6.5 ms。记录见 `tmp/room-qa/audio-report.json`。
- `ac6eb69` 统一 MQTT 大厅、信令和房间摘要到 v1。混合版本三端验证大厅可见，按房号加入收到升级提示，回大厅后名册与连接清空。已目检 `tmp/room-qa/review.jpg`。报告见 `tmp/room-qa/run-3-4FPyA0/report.json`。

## 2026-12-27 MP-6 联机诊断阶段记录

- 共用 NAT 探测器和异步结果，联网只发送类型与统计数。按同一 UDP 地址、端口和传输实例比较多台 STUN。四端测试覆盖成员增量、房主迁移与大厅统计。分支定向 Web 套件分别 25/25、59/59、84/84，C# Release 跨端向量 4/4。Chrome 成品三种模式下 STUN 位置一致，3/3 返回反射地址，107～118 ms，端口遮蔽时显示待定，成员行与悬停溢出 0 px。目检 `tmp/mp7-qa/run-2-XBJ3dw/contact.jpg`。

## 2026-12-27 MP-7 跨网连接阶段记录

- `2cf7c9b`、`4992024`、`1400766` 补齐 MQTT 晚到候选和完成列表重发、连接超时分段、失败诊断、TURN 重启与局中续期。5 个相关套件 30/30，含双向仅 srflx 可达且首次晚到候选和完成帧均丢失、重试切换 relay、离房时丢弃异步续期。禁用 BroadcastChannel 的三独立 Chrome 同机 WebRTC 实测 24 条通道全开，客机单发三端各记录一枚，红 3 血量 200 → 180。目检 `tmp/mp7-qa/run-3-v2jS4m/contact.jpg`。预览站凭据接口实测 503 TURN_NOT_CONFIGURED，双机实网待补。

> 各领域按主题整理的完整历史归档见：[render](render/archive/2026-12-migration-and-rt-polish.md) · [physics](physics/archive/2026-12-sim-referee-and-audio-parity.md) · [hud](hud/archive/2026-12-hud-parity-and-ui-polish.md) · [net](net/archive/2026-12-multiplayer-webrtc-and-identity.md) · [engine](engine/archive/2026-12-engine-mcu-and-sensors.md) · [desktop](desktop/archive/2026-12-desktop-packaging-and-ci.md)。

## 2026-12-27 全栈深修、三渲染器工业相机、光追进度条、RTX 3060 `pvision` CUDA 与 `v0.1.0-alpha.4/5/6` 发布 (`WT-70..WT-92` + `PV-W1..W5`)

- **SimMaster 核心合入（全部零警告构建并通过单测）**：
  - **独立审查与全端 50+ P0/P1 修复（`WT-70..WT-81B`）**：统一非比赛 `00:00` 前缀与 2027 播报、迁移 `refs/` 与 `cad/`（STEP 不入库）、消除 `Mid360Bridge` Windows 防火墙 `0.0.0.0:56000` 绑定与速率窗可见性竞态、修复 `usbip_attach.py`/`U3vDevice`/`SerialDevice`/`RenodeSession`/`IndustrialCameraBridge` 后端缺陷、修复自动更新死循环与 Linux Vulkan/SHM 边界、修复前端 15 项 P0/P1、物理/裁判/音频 18 项缺陷、海康 GenICam 曝光/增益实时回传，以及全部 **10 项真实广域网跨网联机 P0 + 3 项安全 P0**。
  - **品牌焕新与文档升级（`WT-73 / WT-74 / WT-82 / WT-83 / WT-89 / 00658b8 / e4caffa`）**：全新六边形 `S` Logo（6 帧 PE 图标）、统一标题 `SimMaster 机甲大师软件全流程仿真`（青蓝渐变层次）、重写图文并茂的中英 README（经典 `flat` Shields.io 徽章 + 7 张实景截图，清除 RMLAB 残留）、21 条中文随机彩蛋口号（`assets/i18n/splashes.zh-CN.txt`，启动预加载零双闪、英文隐藏）、清理 5 个历史废弃 npm 依赖。
  - **三渲染器工业相机与光追体验（`WT-84 / WT-86 / WT-87 / WT-88 / WT-91 / 75dafa8`）**：修复 WebGPU `1440×1080` 256B 对齐纯黑帧 Bug；打通 **光追渲染器 (`render.exe`) 原生零拷贝 SHM 工业相机**（CPU `< 1.5 ms/帧`）；**`WT-91` 根治 13 FPS 瓶颈**：WebGPU/WebGL2 新增 GPU 端 4× 打包 `BayerRG8`（`6.22 MB → 1.55 MB`）+ `SmicCodec.BayerRg8` 零转换直通 + 2-slot 双缓冲 WebGPU staging 读回 + `UsbIpServer` 4 MiB 缓冲合并发送 + `EngineServer` 1 MiB WS 缓冲；接入 `render.exe` 真实编译计数（`1/9..9/9`）与 **30 秒平滑进度条**；实现桌面版 **「清空缓存」真实删除浏览器、MuJoCo 与 `render.exe` 着色器缓存**（保留 Ed25519 私钥与 `settings.json`）；放宽 `render.configure` 超时至 30s 修复二次启动偶发误中断。
  - **交互与启动体验打磨（`WT-85 / WT-92 / f8762f7 / dfe7947 / 4428bef`）**：外设重排为 `USB 串口 → 工业相机 → MID-360 雷达`、默认关闭记忆自动挂载、琥珀色挂载态、整数目标帧率、海康 U3V 置顶且默认、去海康预览框上方文字；局域网 `http://` 放开原生 Pointer Lock 并给 `cursor-none` 加原生锁门禁；房主独自在房间退出改提示关闭房间；重开网页无下载走底部小进度条（显示完整 `assets/...` 路径），首次/更新首帧即显全屏启动页；图传卡片「链路状态」按 `.NET` 原版替换为灰色不可选「信道配置」；`.github/workflows/` 拆分为 `ci.yml` 与 `release.yml`。
- **`pvision` 外部自瞄仓库 (`E:\rm\code\potential\pvision`, `PV-W1..W5`)**：
  - 接入深大官方 `Infantry-v8n` `.onnx` + ONNX Runtime 1.32 CUDA EP + CUDA Graph + Tensor Core FP16（完整保留 OpenVINO 回落），满分辨率 `1440×1080` 推理从 `30.9 ms` 降至 **`2.35 ~ 2.71 ms`（~320–365 FPS，提速 >12×）**，Renode 稳跑 `1.00×`；同步完成 C++ IO 最新帧队列/去休眠、EKF `R_dig[3]` 与 NIS 阈值、Shooter 越界/俯仰校验、黄金分割 PnP、Web `ImageBitmap` 防显存泄漏与 `LiveLink` 并发锁，全套编译零错误、`ctest` **8/8 PASS**。
- **线上与本地交付**：`v0.1.0-alpha.4`、`v0.1.0-alpha.5` 已云端全绿发布至 GitHub Pre-release 与 `https://preview.simmaster.pages.dev/`；收尾推送 `v0.1.0-alpha.6` 并同步产出本地最终 `win-x64` 免安装 `SimMaster.exe` 与 `.zip`。

## 2026-12-27 跨网联机、光追零拷贝、架构收口与 `0.1.0-alpha` CI 闭环 (`WT-49..WT-65` → `158d447`)

- **核心合并里程碑（全部已合入主线，0 残余 worktree）**：
  - **联机与零防火墙弹窗（`WT-49 / WT-55 / WT-60 / WT-61`）**：自研直连 MQTT Trickle-ICE 信令（`DirectMqttSignalingTransport`，W3C Perfect Negotiation）+ 国内 STUN 池、彻底根治客机未握手假冒房主与跨网握手自杀；移除 mDNS 与桌面内嵌局域网 Web 服使引擎严格 `127.0.0.1` 回环（Windows USB/IP 同步回环绑定，消除防火墙弹窗）；修复 7 项复杂 NAT/ICE 重启/中继/局中检查点/离线恢复缺陷并补齐混沌测试套件。
  - **光追渲染器 60 FPS 与全局更名（`WT-51 / WT-54 / WT-58 / WT-63`）**：C++17 `render` 原生直读 Meshopt+WebP 共享压缩资产并接入 CI 双端（Win D3D12 / Linux Vulkan）构建；Electron preload 零拷贝 SHM + 1080p 预算突破 14 MB IPC 瓶颈、支持热切显卡与可取消「启动中…」；全仓将 `SimRender` 统一更名为 `render` / `Render`（用户 UI 称「光追渲染器」）。
  - **桌面交互、引擎去重与完整 Renode（`WT-50 / WT-52 / be610bb / WT-56 / WT-57 / WT-59`）**：根治打包版首启握手卡死；观众未选在线车禁按 `1`/`2`、示波器（去 `F9`）与 `3D 位置指示` 拆独立窗、单片机启动标黄与板卡先上后下、`QuickSimPopover` 开关浮层保活；`SimMaster.ps1`/`SimMaster.sh` 升级 1–10 编号交互菜单；去重 `runtime/{mujoco,render}` 且拍板**完整保留未裁剪便携 Renode 1.17.1**；WSL2 外设补齐保活、陈旧挂载自愈与 socket-first 快速卸载，`SimSensors.py` 移除 Livox Viewer 2。
  - **目录/许可证收口、命名统一与本地 CI（`WT-62 / WT-64 / WT-65 / 0d6115b / 527ee6d / 0e0c1ae / 158d447`）**：桌面资源与许可证收口至 `resources/app/icons/`、`resources/runtime/scripts/usbip_attach.py` 及根 `LICENSE` + `THIRD-PARTY-LICENSES.md`；清理全部 `SimMaster-Web` 残余引用为 `SimMaster`；新增本地预跑 `SimMaster ci` 与优化 GitHub Actions 缓存/CF Pages `npx wrangler@3` 部署；版本初始化为 `0.1.0` 并经 `v0.1.0-alpha.3` 验证流水线。

## 2026-12-26 Wave 7C 全量合流与五模块 26/26 真机实测验收 (`70383e4`)

- **最终清洁提交**：`70383e4`（0 `-dirty`，0 残余外置工作树；严守未打 Tag、未 push、未触发 Cloudflare Pages 部署红线）
- **全量自动化测试**：`797 / 797` 全绿（Web `95/95` 文件 `720/720` + Desktop `26/26` + `.NET 8 Release 51/51` 零警告）
- **铁律 #1 五模块真机实测 + 逐图目检 (`agents/review/E2E-VERIFICATION-MATRIX.md`)**：
  1. **模块一（单机真 Chrome `1.1–1.9`）**：9/9 ✅ PASS（主菜单/子页 `SimMaster` 大小写、UID `#7CE6FC` 0px 对齐、系统设置清爽无废话、静音零红底+F5 持久化、轮腿激进驾驶 0 `NaN`、42mm TPE 高尔夫球与全 5 类装甲反弹、右键 5 项直输+覆写藏等级+重置恢复、四色语义提示条、`H` 远程兑换 `0.00 px` 居中、示波器 `0/0` 空默认+右列+1/10Hz 整型量化、3V3 长边三席与 1V1 空排布、非比赛前哨 500 血重建、原版队徽与统一 `#1CE08A` 绿灯）。
  2. **模块二（双独立 Chrome 真 P2P 联机 `2.1–2.6`）**：6/6 ✅ PASS（免刷新自动发现 1.4s 直入观战、拓扑图显真实战车席位+双方 60 FPS 实操移动、过洞车切换、客机射击单倍扣血、`买活[ F1 ]` 与 `免费复活[ Y ]` 实点立即消卡复活、客机 `H` 远程兑换 `0.00 px` 居中、重置比赛同步、非比赛登出变 `未参战`）。
  3. **模块三（真打包 `SimMaster.exe` + 原生 `SimRender` `3.1–3.3`）**：3/3 ✅ PASS（离线直启零 `Rejected colliding clientId`、无云端更新提示/无浏览器字样、画质弹窗 3+4 分段栏完全等宽无挤扁、切显卡温和提示零静默杀窗、真切 `SimRender` 主菜单 `47.2 FPS` / 7V7 赛场 `43.4 FPS` 流畅运行零报错零残留 + 5/5 离线独立包验收全绿）。
  4. **模块四（清场低负载 Renode MCU + VT13 + `0x0301` 自定义 UI `4.1–4.3`）**：3/3 ✅ PASS（`wheel_leg` 稳态 `0.998–1.004×` / `tunnel_sentry` 稳态 `1.000–1.003×` 均达 `1.00×` 实时、VT13 顶栏无刷新图标、鼠标 Y 抬头正向不反转、浮点 `sim.refereeSync` 零 `JsonException`、真实固件 45 图元 `0x0301` 自定义 UI 在 FPV 清晰实绘）。
  5. **模块五（真 WSL2 `Ubuntu` 算法外设 `5.1–5.5`）**：5/5 ✅ PASS（`Ubuntu` + `dialout` 识别、UVC `/dev/video0` 5/5 有效 `640×480` MJPEG 帧、海康 U3V `2bdf:0001` USB 3.0 枚举、CDC `/dev/ttyACM0` 与真实 Renode 固件 `64B TX / 144B RX` 双向收发、MID-360 UDP `56301` 点云 19 包 + `56401` IMU 399 包 `10 Hz / 198 Hz` 实收 + 前端升级 200 Hz IMU 批量推流、结束 `vhci_hcd` `ZERO_ATTACHED` 零残留、全程零防火墙弹窗）。
- **清洁成品产出 (`70383e4`)**：
  - Web 预览服：`http://localhost:8080`（直服 `build/web/`）
  - 免安装桌面版：`release/unpacked/SimMaster-70383e4-win-x64/SimMaster.exe`
  - 静态网页版：`release/unpacked/SimMaster-70383e4-web/index.html`（含根目录 `_headers`）
  - 纯净发布包：`release/dist/SimMaster-70383e4-win-x64.zip`、`release/dist/SimMaster-70383e4-web.zip`、`release/dist/SHA256SUMS.txt`

## 2026-12-26 Wave 7D 第 1+2 波全端滚动交付与实窗截图验收 (`SimMaster-20261226-2143-1413c58`)

- **最终清洁提交**：`1413c58`（零 `-dirty`，合并 `WT-22..WT-35, WT-37..WT-43, WT-45..WT-47` 合计 24 路外置工作树；严守未打 Tag、未 push、未触发 Cloudflare Pages 部署红线）
- **自动化验证全绿**：Web 全量（109 套件）+ `launcher-naming` `5/5` + Desktop `26/26` + `.NET 8 Release` `0 警告 54/54` + OpenOCD/Renode 插件零警告构建打包全通
- **铁律 #1 真机实窗 + 6 张 PNG 逐图目检 (`tmp/qa-wave2-1413c58/`)**：
  - `w2-01-menu-graphics-mute.png`：主菜单 `1413c58`（零 `-dirty`）、画质面板显示 `60 FPS · 负载 30%`（无原始 ms）、顶部静音图标为清爽中性冷灰（无暗黄/暗红）；
  - `w2-02-fpv-reticle-power-hover.png`：FPV 未开火初速显示 `-`、左下三路电源灯（`底盘 / 云台 / 17mm电源`）全绿、活体按 `F1` 静默无锁死、悬停红 3 卡片显示登录者/可复制 `#7CE6FC` UID/延迟/本机连接且零增益；
  - `w2-03a-supply-modal.png`：17mm 补给面板 `0/1000` 与纯整数步进器，零多余文字/零 `ESC` 字样，点空白不关闭、按 `ESC` 静默关闭；
  - `w2-03b-yellow-card.png`：官方 1:1 `R3违规` + `黄牌警告` + `红方3号机器人违规，扣血15%，5s后解除界面遮挡`（`z-8` 仅遮图传，顶栏/底栏/裁判台清晰可点）；
  - `w2-03c-red-card-power-off.png`：3 黄转红牌，黑白灰度图传 + `罚下 / 严重违反规则规定；被处以红牌警告，不可复活`（零不透明黑红遮挡），左下 `底盘 / 云台 / 17mm电源` 全部转红断电；
  - `w2-04-identity-modal-import.png`：导入私钥 `显示昵称 *（必填）`、零「华南虎」占位词、空昵称准确报错拦截；
  - **免安装桌面端冷启烟测**：`release/unpacked/SimMaster-20261226-2143-1413c58-win-x64/SimMaster.exe` 与 `SimMaster.Engine.exe` 回环握手正常、`0` 错误日志、`0` 残留进程。
- **双端成品产出（零 `-dirty`）**：
  - Web 预览服：`http://localhost:8080`
  - 静态网页版：`release/unpacked/SimMaster-20261226-2143-1413c58-web/` + `release/dist/SimMaster-20261226-2143-1413c58-web.zip`（`50.95 MiB`，含 21 条官方原声 SFX、根目录 `_headers`、`≤25 MiB/file`）
  - 免安装桌面版：`release/unpacked/SimMaster-20261226-2143-1413c58-win-x64/SimMaster.exe` + `release/dist/SimMaster-20261226-2143-1413c58-win-x64.zip`（`416.66 MiB`） + `release/dist/SHA256SUMS.txt`
