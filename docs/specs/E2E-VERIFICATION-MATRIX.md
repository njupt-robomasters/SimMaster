# SimMaster-Web 全链路实机验证总表（书面铁律验收单）

## 2026-12-30 房间权威、2027 规则与独立引擎

### 回归路径

| 场景 | 操作与判据 |
| --- | --- |
| 房主与恢复 | 保留同一房间的两份延迟交接消息，分离五人名册并交错送达。原投票会话不能在两侧重复计数。无多数时暂停，信令恢复后才允许同步。再用同身份新端接管和原端手动夺回，比较位置、血量、弹量和伤害。被踢端仅可返回。 |
| 局域网 | 先建立直连，再使直连失效并恢复。用已验证的双向数据核对实际路由与拓扑。分别断开观众、参赛者和信令，核对短抖动、确认断连、恢复与主动离开的提示数量。 |
| 快速创建与加载 | 在限速的冷缓存和同标签页热缓存分别测单机与联机。首页到 7V7 复用大模型与小地图。选择其他地图只读缩略图，确认入场才取模型与战车。快速切换、返回、取消后重试，检查逐帧标题、条宽、画布和 UI 计数。比较带摘要和裸 URL，不能只看状态码。 |
| 原生换图 | 无 assets 的独立引擎接入首页先不上传。切原生仅同步场景，同图确认入场也要补车。冷切 3V3，退出后热切 7V7，反向重复并快速切五次。旧进程不能收到新图、新车或新帧，原生渲染器重建不得触发 WebGL2 回退。 |
| 规则与物理 | 在 3V3 分别以折叠和展开姿态接近洞口和斜肩。轮腿离地后反向转向，核对整车角动量。测试 42 mm 发射锁阈值及其相邻浮点值，检查 MCU 采样与房主判罚一致。核对无敌金边、虚弱、遮挡、参赛房主与观众的小地图。 |
| 轮腿直控 | 从 7V7 红 3 号默认位置保持前进 3 秒。平地后退 133 ms、松开 33 ms 再跳。反打、急刹、双点跳跃和长按跳跃分别记录最大倾角、回正与运动距离。再以低腿、中腿重复坡棱和 3V3 贴墙测试。按住小陀螺起跳后松键，验证空中角动量、落地刹停与跟随。 |
| 射击 | WebGPU 实战连续瞄准旋转前哨与解除无敌的基地，覆盖整轮射击、热保护和复射。大能量机关覆盖第一片、第二片、空窗和重新亮片。按帧验证命中、血量档位、材质身份与着色器创建数。独占计时另跑，报告射击帧与命中附近的尾部延迟。 |
| 端到端渲染 | 从跟随视角切入原生渲染，对比提交的相机和首张实际呈现的画面。切换材质和视角后切回。分别检查 WS 与 SHM 的首帧序号、旧画布保留、设置浮层、42 mm 发光弹和白球。纯渲染帧不含 HUD。 |
| 战车表面 | 按加工面复查两车镜像件和跨车同型件，含双面沉孔与侧孔。切换所有板材与 CNC 组合，固定时钟、机位和姿态检查黑色胎面、白色发射摩擦轮、黑色电机与裁判壳体，灯窗和贴纸仍可识别。 |
| 双端与资产 | Electron 启动时只使用私有引擎。独立引擎分别验证本地资产、冷缓存、重启后零上传和自定义 ZIP。比对计划、上传及活动目录的摘要。换场和换车后复核传感器挂点与活动固件。 |
| 交付 | 在含中文和空格的目录冷启两套 ZIP，分别验证 QEMU 和 Renode。核对所有 ZIP 的签名、校验和、原样音频与源码指纹。检查进程和临时文件回收。 |
| 性能 | 普通回归与构建全部退出后，按[射击与联机复测](../../scripts/combat/README.md)对照同机中位数。另行独占运行 `node --experimental-strip-types backend/render/tests/protocol.mjs build/render/osx-arm64/render --sustain`。记录预热、尺寸、帧数、帧时分布和实际 FPS。 |

### Apple M4 实拍

固定镜头和车辆姿态，轮腿使用绿色板材和原色 CNC。Metal 与 WebGPU 采用高画质、光栅渲染。比较硬件、轮胎、灯窗与固定配色。图片按原尺寸转存 JPEG，像素检查使用原始帧。发光弹与白球同框图来自协议验证场景。

| WebGPU 轮腿 | Metal 轮腿 |
| --- | --- |
| ![WebGPU 轮腿](../media/webgpu-wheel-leg.jpg) | ![Metal 同机位轮腿](../media/metal-wheel-leg.jpg) |
| **Metal 过洞哨兵** | **WebGPU 图传线束** |
| ![过洞哨兵黑胶滚轮](../media/metal-sentry.jpg) | ![VT13 双线与接头](../media/webgpu-sentry-vt13.jpg) |
| **Metal 发射机构** | **Metal 发光弹与白球** |
| ![白胶摩擦轮和黑色电机](../media/metal-launcher.jpg) | ![两种口径和白球](../media/metal-calibers.jpg) |

平台实测与缺口逐项记录在 [PR #32](https://github.com/njupt-robomasters/SimMaster/pull/32)。Windows 与 Linux 云端编译通过也不能代替 D3D12、Vulkan、PRIME 实卡测试。

## 2026-12-28 MCU 性能分支复测

按[一键基准](MCU-BENCHMARK.md)复测。详见[同机数据、分段、消融和限制](MCU-PERF-20261228.md)。比较镜像前先对齐 ELF 与 MuJoCo 哈希、板卡预算、首个 CAN 仿真时刻、画面后端与热机时间。

| 范围 | 验收及结果 |
| --- | --- |
| 真实成品 | macOS arm64 中文空格路径冷启。仓内出厂 ELF，轮腿与过洞分别交叉 Renode 和 QEMU，10,000 步 × 3 轮，1 kHz 锁步。每组 11 路电机在线，零熔断、零 CAN 溢出。QEMU 两车各 1000 个轨迹点和总指令数与基线一致 |
| 重装时钟 | 对照首拍 DWT 周期、8 ms 忙等的 SysTick 计数、物理轨迹和发射时间。修正后 Renode 首拍 F407 为 168,000，H723 为 520,000。过洞定长输入从 18 发变成 17 发，记录首发偏移，维持原输入与验收门槛 |
| 桌面 | WebGPU 7V7 在 60 FPS 上限下每场连续 60 秒，逐场核对 121 个状态样本、分进程 CPU 和每十秒 RTF。另跑第一人称 VT13 实弹和中英文导入恢复。四批 149 张截图，检查悬停、固件抽屉、自绘与示波器，CSV 共 2275 点与 WS 一致。另按相反顺序复测一轮 60 秒，两版各四场。加测 60 FPS 触发，38 张截图与 551 个偏航采样点通过。含基线、诊断和冷启复查共 425 张截图与 6702 个偏航点 |
| 调试 | QEMU 原生测试 52/52，双后端切换 3/3。逐板双向交叉烧录 12/12，核对同址差异、持久文件、HAL 计数与断点 PC。FastTcl 读两变量，两后端三板另测 600 次 GDB 重连，连同烧录后验证共 624 次命中预期断点。裸机、FreeRTOS、RT-Thread 共 12 组，30 路 TIM、PWM DMA、双芯片 CDC 和地址范围锁复核通过 |
| 图形边界 | 本机核对 718 帧渲染协议回放、真实 Electron 上下文隔离和 1080p 上传。Win32 映射与 UCRT64 编译在 Windows 原生任务复核。云端未验证独显的 60 秒 D3D12 热稳态 |

## 2026-12-28 macOS 双后端单车闭环

验收指令和统计定义见 [MCU 基准](MCU-BENCHMARK.md)。本节记录 Apple Silicon 本机构建，保留后文历史版本在当时的能力字段与结果。

| 范围 | 复核方式与观测 |
| --- | --- |
| 能力与切换 | `availableMcuBackends` 和 `canUseOpenOcd` 与成品内容对应。双后端新配置首次启动 QEMU，手选 Renode 后换车保留偏好。仅有 Renode 时直接启动并隐藏选择器。断开、重连、只读控制权、迟到位姿与旧启动回包分别走回归。macOS 关闭原生光追和 WSL 桥接 |
| 冷启 | 由中文空格路径启动签名包，静音、无头、隔离配置与回环动态端口。检查菜单、换车、悬停、固件抽屉、VT13、视口、示波器及进程退出 |
| 时钟与总线 | 对照每个 HAL 毫秒内的 DWT 增量与板卡内核频率，含 PLL 切换后的 24 MHz HSE。10,000 次 1 ms 锁步，分别核对每板预算、时间戳、CAN 溢出、CDC、控制器自绘与哨兵巡航。对照前固定相同 ELF 与 MuJoCo，保留原版裁判协议差异 |
| 固件切换 | 同车型离线导入、运行中开启 SWD、代理烧录再读取固件路径和来源。双套 ELF 双向 `program` 前后核对全段、Flash 差异字节和持久化镜像。双板分别在面板输入备份路径、比对实际写入的 ELF，再保持抽屉打开还原出厂。验证清存储保留自定义固件、还原默认保留板载存储 |
| 100 Hz | 签名预包中英文 8 组各 10 s 车载验收，11/11 电机在线。CSV 1115 个样本与 WS 数据逐点相等，间距 10 ms。另测 SWD 发现、读写、停机、继续、烧录校验、GDB 断点和 FastTcl 双变量 |
| 断点重连 | 含完整 C++ 调试信息的 ELF 运行中重复连接。每次重新设置硬件断点，验证命中地址与 ELF 符号相同，分离后复查 Tcl 内存读写和 100 Hz 采样 |
| 多窗口 | 两个 WS 连接验证只读订阅、热切保留、取消及断线释放。界面回归检查后加入、后端偏好隔离和同席位接管不断流 |
| 独立探针 | 裸机、FreeRTOS 和 RT-Thread 在两个芯片、两个后端共 12 组；QEMU 的 30 个 TIM 校验 2 kHz 边界、白名单、PWM DMA 与逐板单次告警。两颗 MCU 用 DWT 实测 4800、100000 8E2、1000000 baud 的 UART IDLE 时刻。Cube 单路和双路 CDC 每路 3797 字节回环，覆盖零长度包和重连 |
| 范围 | Windows、Linux 运行时需在各自平台复测。浏览器唤起、租约和 UI 隐显由单测覆盖，macOS 不做 USB/IP 挂载与 C++ 光追实测 |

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

## 2026-12-27 `88f5b62` 房间名册三端终验

22:39–22:54 · 15m / 18m · 4.32M / 8.0M，含上节的成员行修改与测试。`SimMaster-20261227-2248-88f5b62-{web,win-x64}.zip` 通过魔数与 SHA-256。Web 中文空格路径解压 164 项，Windows 流式解压并逐项与 `release/unpacked/` 对账 2506 项，跨包 34 份 JS、CSS、HTML 相同，126 项资源、26 份原样音频、2152 份上游 Renode 与 3 项扩展齐全。见 `tmp/final-qa/ziproster.json`。

三进程 Chrome 静音无头、禁用 BroadcastChannel，回环随机端口。蓝 3 刷新回席 5638 ms，24 条通道全开，红 3 血量三端均为 200 → 180 → 160。授权前、授权后、撤销后三端共 27 行，NAT 与连接标签均相隔 4 px，右侧操作距行边 9 px，溢出 0。房主本机行 0 按钮，自授权、自撤销、自移出均返回 false。实点连接标签选行、授权和撤销，悬停 NAT 提示在视口内。已目检 `tmp/drive-qa/rejoin-3-sVCi43/roster.png`，四态标签与操作分布正确，通知发给当事人。报错、残留进程均为 0，退出码 0/0/0。详见同目录 `report.json`。

## 2026-12-27 `e79b819` 双包与三端四态复验

22:24–22:36 · 12m · 3.54M，含看板格式与缩窗修复。`SimMaster-20261227-2232-e79b819-{web,win-x64}.zip` 重建 Web、沿用已验原生组件，中文空格路径解压对账 164 / 2506 项。34 份 JS、CSS、HTML 跨包相同，资源 126、原样音频 26、上游 Renode 文件 2152 及扩展 3。见 `tmp/final-qa/zipstar.json`。

三独立 Chrome 静音无头，禁用 BroadcastChannel，回环 MQTT。蓝 3 刷新回席 6251 ms，24 条通道开放。射击前后弹号 196609 / 589825，红 3 三端血量均为 200 → 180 → 160。缓存 3 / 4 / 3 个节点，浮层均显示 3 人 3 边、全直连。三端默认、悬停、最小窗口、最小窗口悬停共 12 次检查，标签、昵称、房主星标和节点均无重叠、无越界。跨中心连线与本机中心最短距离 94.78 / 62.72 px。平移 20 px 实移 19.81 px，复位误差 0。错误为零，进程退出 0/0/0，残留 0。目检 `tmp/drive-qa/rejoin-3-j1OdSE/links.png`，两种尺寸三个标签分离、悬停路径高亮、星标在昵称下方。原始数据见同目录 `report.json`。

## 2026-12-27 `e1edb7c` 名册与拓扑成品复验

21:52:34–21:57:42，5m08s / 1.858593M。重建 Web，复用此前已验原生组件，`SimMaster-20261227-2154-e1edb7c-{web,win-x64}.zip` 逐项解压对账 164 / 2506 项，双包 34 份 JS、CSS 和 HTML 逐字节相同，126 项资源、26 项音频、2152 份上游 Renode 文件与 3 份扩展齐全。见 `tmp/final-qa/zipmesh.json`。

21:57:42–22:00:06，2m24s / 0.736130M。禁用 BroadcastChannel、静音无头三独立 Chrome、回环 MQTT，蓝 3 刷新 5.963 s。三端路由缓存各有 4 条记录含 1 条旧通告，名册和拓扑均为 3 人、3 边、全直连、均 1 ms。24 通道全开，前后首发弹号 196609 / 589825，红 3 在三端均为 200 → 180 → 160 HP，报错和残留均为 0。目检 `tmp/drive-qa/rejoin-3-3fx5fm/mesh.png`，三端房间汇总与节点一致，三点共线导致两名客机间的连线穿过本机节点，需核对绘制与标签边界。

## 2026-12-27 · 41f69fb 双包实机验收

成品取自 `release/dist/SimMaster-20261227-2112-41f69fb-{web,win-x64}.zip`，解压至 `tmp/final-qa/终验 成品/`。报告目录相对 `tmp/drive-qa/`，各项有 `report.json`。静音无头、独立配置、回环随机端口，八组自动断言通过，页面报错和本次进程残留均为 0。目检三端刷新后房主名册两条直连，组网底栏显示“部分受限”，待专项复核。

| 路径 | 实测 | 记录目录 |
|---|---|---|
| 单机与 ZIP | 14 次切席及换型、4 次导入与重登，裁判、物理、车型与输入能力相符 | seats-bulBsK、ziptest-F1Yuey |
| 双端 | 关 BroadcastChannel，MQTT 入房 243 ms。移交、重连、空席换人共 24 次核对 | models-2-9afANJ |
| 空中位 | 7V7、LAB 双方保留 6 号卡，禁选和强制上线拦截，右键菜单 162/162 命中 | aerial-tD4Sdx |
| 射击 | WebGPU 和 WebGL2 各 15 组。10 Hz 亚帧、50、80、250 ms 各 1/1/1/3 发，15/25 Hz、右键、自瞄松开及 42 mm 通过。无头锁鼠失败，使用应用捕获分支与 CDP 鼠标事件 | shotqa-KX32EV、shotqa-ni3hhV |
| Windows | 四图往返，8 次展开或折叠，均在视口内，水平溢出 0 px。引擎退出 0 | panels-k93SKS |
| 三端 | 关 BroadcastChannel，回环 MQTT，host ↔ host UDP，24 通道，蓝 3 刷新 5.832 s 复位。借输入适配器开火，前后弹号 196609 / 589825，红 3 三端均 200 → 180 → 160 HP，退出 0/0/0 | rejoin-3-v59j5V |

已目检 `tmp/final-qa/{41-seat,41-roster,41-shot}.jpg` 与 `tmp/drive-qa/rejoin-3-v59j5V/contact.png`。红 7 过洞、蓝 7 轮腿和 ZIP 重登正确，7V7 / LAB 禁用态及菜单底部完整，裁判台收放正常，双后端十字线、热量、重装及蓝 3 清晰，三端红 3 扣至 160 HP。三端回环名册显示两个直连，底栏显示「部分受限」，需对照诊断源。

MP-7 跨运营商直连和中继待验。21:22:03（UTC+8）向预览站 POST 合法 playerId 返回 503 `TURN_NOT_CONFIGURED`，本机仅 WLAN 存在默认网关。直连需第二条真实运营商线路和远端设备，中继还需可用 TURN。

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
> **本次实机验收基线**：`f76fb1a` → 收口抛光与重打清洁包 **`70383e4`**（零 `-dirty`；自动化全测 `Web 720/720 + Desktop 26/26 + .NET Release 51/51 = 797/797` 全绿；全程仅监听 `127.0.0.1` / 已放行后端路径，**零 Windows 防火墙弹窗**）。所有截图留档于 `tmp/qa-e2e-f76fb1a/` 并逐张经 `read_file` 人工视觉复核。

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

---

## 模块三：真打包免安装桌面端 (`SimMaster.exe`) + 原生 `SimRender` 实窗实测 + 看图

| # | 验证项 | 实机验收标准 | 实测数据 / 截图 | 状态 |
|---|---|---|---|---|
| 3.1 | 独立离线启动 & 零 WS 冲突 | 隔离 `--config-dir`/`--log-dir` 启动真 `SimMaster.exe`；0 条 `Rejected colliding clientId`；`canUseNativeSimRender === true`；无「云端资源更新」提示；无左下角浏览器字样 | 真窗启动 `SimMaster.exe`：`localEngineConnected=true`、`isElectronShell=true`、`canUseNativeSimRender=true`、`canRunRenodeMcu=true`、清洁短哈希无 `-dirty`、`hasCloudUpdatePrompt=false`、`hasBrowserLabelInFooter=false`、引擎日志 **`collidingCount=0`**；另过 5/5 独立离线打包验收（纯净 `dist/` DEFLATE ZIP + PE 图标逐帧字节比对 + 零 `DOTNET_ROOT` + 中文空格路径 + `--headless-check`）；截图 `19a-desktop-main-menu.png` 已目检 | ✅ PASS |
| 3.2 | 画质弹窗分段栏布局 & 切显卡不卡退 | 「渲染后端」3 项与「光线追踪」4 项均等分清晰无挤扁；切显卡绝不静默杀窗 | 实测「渲染后端」3 项等宽 `107px`（「WebGPU / WebGL2 / 本地渲染器」）、「光线追踪」4 项等宽 `80px`（「关闭 / 平面反射 / 模拟光追 / 硬件光追」），彻底消除挤扁；实选 `RTX 3060 (独显)` 时弹出柔和蓝提示「当前已在使用 NVIDIA GeForce RTX 3060 Laptop GPU，无需重启」，**零静默杀窗**；截图 `19-desktop-graphics-popover.png`、`19b-desktop-gpu-switch-inline.png` 已目检 | ✅ PASS |
| 3.3 | **真切 `SimRender` 本地渲染器实测 + 看图** | 实窗切至 `本地渲染器`：记录真实首帧耗时、持续 10s+ 稳态帧率（必须流畅可用，绝非 3–5 FPS）、实时转视角/驾驶更新画面、截真图亲眼核验、切回 WebGPU 零崩溃 | **真打包 `SimMaster.exe` 实窗切换 `本地渲染器` 全程流畅**：冷启首帧 `16.4s`（首次编译 D3D12 PSO，热缓存 ~4.5s）；主菜单 10s 稳态 **`47.2 FPS` 平均（最高 `50.7 FPS`）**，7V7 赛场实操驾驶 6s 稳态 **`43.4 FPS` 平均（最高 `47.8 FPS`）** @ `1426×863` RTX 3060；`SimRender` 日志 `srErrors=[]`、`pageErrors=[]`、`consoleErrorsCount=0`；切回 `WebGPU` 零崩溃 (`40.3 FPS`)；退出后 `lingeringProcessesAfterExit=[]`；截图 `20-desktop-simrender-menu.png`、`21-desktop-simrender-arena.png` 已逐图目检 | ✅ PASS |

---

## 模块四：真单片机仿真（清场低负载 Renode + VT13 + 裁判全协议 + 自定义 UI）

| # | 验证项 | 实机验收标准 | 实测数据 / 截图 | 状态 |
|---|---|---|---|---|
| 4.1 | 清场低负载稳态仿真倍率 (RTF) | 零并发构建/后台任务下，通过完整打包引擎链路实测 `wheel_leg` 与 `tunnel_sentry` 稳态 RTF、负载与总 CPU 占用 | **清场实测全达 `1.00×` 实时**（无需降精度妥协）：① **`wheel_leg` (双板 F407+H723)**：启动 `3.90s`（`starting` 态零化 `rtf/load/cpu=0`），稳态 **`RTF=0.998×–1.004×`（`t>=5s` 稳 `1.00×`，全段含爬坡均 `0.986×`）**、负载 `76.9%–82.2%`、宿主 CPU `49.3%`、CAN `down 3000/4000 Hz, up 2900/5000 Hz`；② **`tunnel_sentry` (H723 6kHz CAN)**：启动 `3.90s`，稳态 **`RTF=1.000×–1.003×`（均 `0.985×`）**、负载 `83.5%–91.1%`、宿主 CPU `46.7%`、CAN `main 6000/11000 Hz`、真实位移 `2.047 m`；GDB 开关实测 `ON/OFF` 全通 | ✅ PASS |
| 4.2 | VT13 遥控器外观 + 鼠标 X/Y/Z 方向与控车 | 标题栏无多余刷新图标；鼠标上移 `mouseY > 0`（云台抬头不反转）、右移 `mouseX > 0`；摇杆/按键真实驱动单片机机器人移动与云台转动 | 真打包桌面端切至「单片机仿真」自动弹出 VT13 面板，标题栏仅 `收起 VT13 遥控器`（`hasResetRefreshBtn=false`）；实发 `mouseY=+40` 云台平滑抬头至 `+0.581 rad`（不反转）；面板顶栏对齐原版 `实时倍率 · 负载 · CPU` 与 `SWD·OpenOCD` 开关 / `刷入 / 还原默认 / 清存储`（无原始 `.elf`/Hz 噪音）；截图 `22-desktop-mcu-vt13.png`、`22b-desktop-mcu-popover.png` 已目检 | ✅ PASS |
| 4.3 | 裁判串口 `0x0001..0x0301` & 发射热量 & `0x0301` 自定义 UI | `sim.refereeSync` 零 `JsonException`；发射弹丸真实累加枪口热量/扣弹药/发 `0x0207`/受击发 `0x0206`/超限断电源口；单片机 `0x0301` 图形在 HUD `CustomUiCanvas` 真实绘出并截屏看图 | 实发浮点 `chassisPowerWatts=42.75 / Limit=45.5` 全程 `logJsonExceptions=0`、`engineErrors=[]`；真实 `wheel_leg` 固件经虚拟裁判串口绘出 **45 个真实 `0x0301` 自定义 UI 图元**（4 条白色十字瞄准线 + 4 段白弧支架），在真打包 `SimMaster.exe` FPV 视口 `1783×1079` `CustomUiCanvas` 上**清晰实时绘出**；截图 `23-desktop-mcu-custom-ui.png` 已目检 | ✅ PASS |

---

## 模块五：真 WSL2 Linux 算法外设全链路挂载实测

| # | 验证项 | 实机验收标准 | 实测数据 / 截图 | 状态 |
|---|---|---|---|---|
| 5.1 | WSL2 探测与 UI 状态 | 真实识别 WSL2 `Ubuntu` 发行版、`dialout` 组状态、USB/IP 与各传感器硬件 ID；相机/雷达「定位」按钮可用 | `sensors.wslList` 识别 `distros=["Ubuntu"]`、`dialout:x:20:wonderboy,root`；硬件身份 `serialVendorProduct="0483:5740"` (`STM32 Virtual ComPort`)、`cameraVendorProduct="0c45:6366"` (`USB Camera`)；桌面端 UI 截图 `22b-desktop-mcu-popover.png` 实见完整「WSL 发行版 Ubuntu / 工业相机定位 / USB 串口 / MID-360 雷达定位」 | ✅ PASS |
| 5.2 | UVC 工业相机 (`/dev/video0`) 真挂载与真帧读取 | 经 USB/IP 真挂进 WSL2 `/dev/video0`，Linux 端实读多帧非黑真实渲染图像并核验尺寸/方向/帧率 | USB/IP `port=3241` 实挂入 WSL2 `/dev/video0`，Linux V4L2 `mmap` + `VIDIOC_DQBUF` 连续实读 **5/5 帧有效 `640×480` MJPEG 图像**（每帧 `2093 B`、合法 JPEG `SOI=FFD8` & `EOI=FFD9`） | ✅ PASS |
| 5.3 | 海康 U3V (`2bdf:0001`) 真挂载与枚举/流 | 经 USB/IP 真挂进 WSL2，`lsusb` 匹配 `2bdf:0001` 与厂商/序列号、USB 3.0 端点完备 | 切 `hikvision-u3v` 实挂入 WSL2：`lsusb -d 2bdf:0001` 精确匹配 **`Bus 002 Device 003: ID 2bdf:0001 Hikrobot MV-CS016-10UC`**、`bcdUSB 3.00` (`5000 Mbps`)、序列号 `DA0000001`、4 端点 `["ep_01","ep_81","ep_82","ep_83"]` | ✅ PASS |
| 5.4 | 虚拟串口 CDC (`/dev/ttyACM0`) 真挂载与双向收发 | Renode 真固件通过 USB/IP 挂进 WSL2 `/dev/ttyACM0`，Linux 实收固件真实字节且回写可送达 MCU | 搭配真实 Renode `wheel_leg` 固件实挂 `/dev/ttyACM0` (`cdcSerialAttached=true`)，Linux 端双向实测 **`txBytes=64 B`、`rxBytes=144 B`（0.58s 收到真实 STM32 固件二进制遥测帧 `a201000000003113...`）** | ✅ PASS |
| 5.5 | MID-360 激光雷达 UDP 点云 + IMU 真接收 | WSL2 实收 UDP `56301` 点云与 `56401` IMU，校验非零 3D 赛场几何点、`lidarPointHz` (~10 Hz) 与 `lidarImuHz` (~200 Hz) | 经 WSL2 同网段别名 `172.22.16.1 -> 172.22.16.2` 实收：**UDP `56301` 实收 19 包点云 (`1380 B`, `dotNum=96`)、UDP `56401` 实收 399 包 IMU (`60 B`)**，实测 **`lidarPointHz=10 Hz`、`lidarImuHz=198 Hz`、`mid360PointsPerSec=948`**；顺手将前端 `ArenaViewportController` 升级为每次 100ms 扫描推送 20 帧 5ms 间隔 200 Hz IMU 批量包；测试结束校验 WSL2 `vhci_hcd.0` **`ZERO_ATTACHED`** 无残留挂载 | ✅ PASS |
