# SimMaster 完工汇报日志 (REPORT)

> 各领域按主题整理的完整历史归档见：[render](render/archive/2026-12-migration-and-rt-polish.md) · [physics](physics/archive/2026-12-sim-referee-and-audio-parity.md) · [hud](hud/archive/2026-12-hud-parity-and-ui-polish.md) · [net](net/archive/2026-12-multiplayer-webrtc-and-identity.md) · [engine](engine/archive/2026-12-engine-mcu-and-sensors.md) · [desktop](desktop/archive/2026-12-desktop-packaging-and-ci.md)。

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
