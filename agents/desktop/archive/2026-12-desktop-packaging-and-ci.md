# 桌面壳、输入与打包发布域历史归档 · 2026-12（`electron-builder`、目录/许可证规范与全自动 CI 收口）

> 归档自 `agents/TODO.md` Wave 1–7D 及 2026-12-27 收口波次（已全部合入主线并实机验图）。当前有效桌面与打包约定见 [conventions.md](../notes/conventions.md)。

## 2026-12-28 v0.1.0-alpha.8 预发布

经用户授权，推送注释标签 [v0.1.0-alpha.8](https://github.com/njupt-robomasters/SimMaster/releases/tag/v0.1.0-alpha.8)。远端提交 `c7dde2721de3415d628e8ff81eb5d360643fa94d` 与预定提交一致。该版含默认仅 STUN、原生 OpenOCD 转发与 SWD 就绪门禁、WSL 调试和桌面圆角图标。

[Release 工作流](https://github.com/njupt-robomasters/SimMaster/actions/runs/52149898726) 首次运行 10/10，Web 136 套 1121/1121，Windows、Linux .NET 各 122/122，D3D12 和 Vulkan 光追均构建成功。Ubuntu 上桌面 35 项和脚本 16 项通过，6 项 Windows 专属测试按平台跳过，已由本地 Windows 验收覆盖。

Windows 291.78 MiB、Linux 242.29 MiB、Web 50.89 MiB，三个 ZIP 和 [SHA256SUMS.txt](https://github.com/njupt-robomasters/SimMaster/releases/download/v0.1.0-alpha.8/SHA256SUMS.txt) 均已上传。清单三项与发布日志及 GitHub 附件摘要全部一致，记录见 `tmp/final-qa/alpha8-assets.json`。Pages 已跳过托管 TURN 函数检出。[预览站](https://preview.simmaster.pages.dev/) 和[本次部署](https://f12a8d27.simmaster.pages.dev/) 均返回 `index-Corursdx.js` 和 `App-D3Og1NQC.js`，实读版本 `v0.1.0-alpha.8`。

耗时与复盘。02:06–02:15 共 9m/20m、6.9953M/10.0M，含缓存输入。约 1m 核对、1m 推送与回读、7m 云端构建和校验。主要耗时在 Web 测试和双端原生编译，首轮成功。累计 12h13m / 1395.6424M。

## 2026-12-28 STUN、桌面图标与调试外设合流验收

核算至 01:33。前轮 20 项合计 9h51m / 1324.7575M，23:20 续接至本次核算 2h13m / 63.8896M。STUN 20m / 8.7424M，Windows OpenOCD 37m / 20.4330M，WSL 44m / 14.6455M，桌面图标 10m / 4.9481M，01:11–01:33 双包合流 22m/26m · 15.1207M/19M。本机累计 12h4m/14h14m · 1388.6471M/1431.4M，含缓存输入。按响应去重，分项取整，见 `tmp/final-qa/token-usage.md`。

本地 `aad6456`，`build all --test --build-render` 通过。Web 1121、桌面 39、脚本 19、.NET 122、CTest 2，另有 Pages 定向 3 项。中文空格路径下两包 164/3600 项与发布目录完全一致。Windows 应用与引擎 PE 图标组 ID 分别为 1、32512，读取两端六档与 ICO 相符。首版工具固定 ID 1，复核两种资源组后通过。四赛场 8 态控制台溢出 0，名册和桌面图标已目检。`9b91f6b` 共用前端与 Pages 开关，静态包原样解压。临时图 `tmp/final-qa/{icon-pe.png,aad6456-desktop.jpg,aad6456-stun.jpg,aad6456-wsl.jpg}`。详见[合流实测和复盘](../../REPORT.md)。

## 2026-12-28 桌面深浅主题图标

01:01–01:11 · 10m/15m · 4.9481M/6.5M。`68e2d00`。原 ICO 的 256 px 帧与网站纯黑 favicon 逐字节相同。保留闪电 S 的两条路径，按参考图改为白标、灰色渐变斜纹与透明圆角。修前独立图标回归失败，修后打包定向 7/7。16、32、48、64、128、256 及 512 px 四角 alpha 全 0，白色采样 255/255/255。使用项目打包器写入 Electron 副本，按 PE 资源组读回六档逐帧比对，已目检深浅两组，16 px 可辨。见 `tmp/final-qa/icon-preview.png` 和 `icons-tests.log`。窗口与引擎共用桌面资源，最终解压包复核归合流。

## 2026-12-27 v0.1.0-alpha.7 预发布

**阶段进度 · 20/21** · 核算至 23:17 · 预发布已完成，双运营商实网待排期。

已按用户授权推送注释标签 `v0.1.0-alpha.7`，远端指向 `88f5b62323a0c21c9c7e53d06cc2ad9d0d1e9266`。GitHub Actions 23:05–23:13 首次运行 10/10 通过。Web 1119/1119、Windows 与 Linux .NET 各 120/120。两个平台的光追、Web 包和桌面包均构建成功。[工作流](https://github.com/njupt-robomasters/SimMaster/actions/runs/52127359587) · [预发布](https://github.com/njupt-robomasters/SimMaster/releases/tag/v0.1.0-alpha.7)

GitHub Release 状态为预发布，Web、Windows x64、Linux x64 和 SHA256SUMS.txt 共四项均为 uploaded。三个 ZIP 在 [SHA256SUMS.txt](https://github.com/njupt-robomasters/SimMaster/releases/download/v0.1.0-alpha.7/SHA256SUMS.txt) 中的摘要与发布日志和 GitHub 附件摘要逐项一致。预览站与本次部署均指向 `index-BK5BRTr8.js`，入口引用的 `App-V9Lt1AzW.js` 返回 HTTP 200，实读版本 `v0.1.0-alpha.7`。[预览站](https://preview.simmaster.pages.dev/) · [本次部署](https://16705868.simmaster.pages.dev/)

06:11 起累计 9h51m / 11h20m、1324.8M / 1354.4M，含缓存输入。发布与追加核查 19m / 35m、7.34M / 10.0M。GraphQL 一度返回 EOF，改用远端 Git 引用和 GitHub REST 核实结果。临时旧版解压目录清理被本机策略拦截，Windows 新包改为流式解压并逐项对照展开目录。预览站 POST `/api/turn-credentials` 于 23:15 返回 503 `TURN_NOT_CONFIGURED`。按本轮最后约定，原生 OpenOCD 配置与圆角桌面图标排入下一轮。

## 2026-12-27 `41f69fb` 合流与审图

21:07:38–21:14:51 构建与交接 7m13s / 1.835949M，21:16:49–21:26:58 验证与审图 10m09s / 3.207141M。类型检查、Web 136 套 1114/1114、`build all --test`、.NET Release 120/120 零警告。中文空格目录解压 Web 和 Windows，164 / 2506 文件逐项对账。单机、导入与双端共 42 次车型核对，禁用空中位菜单 162 点，双后端各 15 组射击和桌面四图通过。原生锁鼠在无头环境返回错误，射击使用应用捕获分支。

三端蓝 3 刷新 5.832 s，24 通道全开，红 3 血量 200 → 180 → 160。目检 `tmp/final-qa/41-{seat,roster,shot}.jpg` 和 `tmp/drive-qa/rejoin-3-v59j5V/contact.png`，房主名册两条直连，组网汇总显示“部分受限”。加入刷新前后节点与汇总核对。见[实测矩阵](../../review/E2E-VERIFICATION-MATRIX.md)与 `tmp/final-qa/zip41.json`。

## 2026-12-27 全链路攻坚

分时归属按工单切换估算，域内重叠时段取并集。Token 含缓存，分列依次为命中输入、未命中输入、输出。详见[完工报告](../../REPORT.md)与[实测矩阵](../../review/E2E-VERIFICATION-MATRIX.md)。

- **接手核验、合流、解压包复查与压缩核算** · 06:11:12–17:55:47 内累计 39m22s · 37.881904M（35.915473M / 1.907266M / 0.059165M）。`8bfe733` 解压包对照五模块矩阵。中文空格目录启动、Renode 2,152 份、OpenOCD 65 项。旧断言三处按新赛场和权限色更新，定向 24/24。打包前核对全量运行基线。
- **用量与验收记录** · 17:55:47–18:10:24 · 14m37s · 4.804495M。`00b1aca`、`3dec7e5`。按调用去重、先断言再拼图。17:55 前四会话用量中缓存占 98.44%，后续单会话按阶段压缩。
- **全目标对账与分域归档** · 18:32:39–18:37:07 · 4m28s/8m · 1.101780/2.0M（1.022559M / 0.067829M / 0.011392M）。原清单提前移除已验项导致续做难以核对全貌。改为验收后勾选、逐阶段回写领域和报告、整单核对后精简。

## 1. Electron 壳、冷启修复与自动更新（Wave 1–7D / WT-57, 58）
- **跨平台壳与防后台节流**：基于 Electron 35 + `koffi` 落地 Windows/Linux（预留 macOS）桌面壳，注入 `--disable-features=UseEcoQoSForBackgroundProcess` 等参数禁用 Win11 EcoQoS 与后台节流，配置 `simmaster://` 协议唤醒与无感权限移交，废除 `--background-engine` 静默后台模式。
- **Magpie 风格 GitHub Releases 自动更新**：支持启动自动查更、`SHA256SUMS.txt` 强制校验、备份失败回滚不误删原文件与 Win32 带空格参数安全重启。
- **WT-57（`ee1798c` · 根治桌面包首次冷启必重启 Bug）**：修复 `LocalEngineClient.connectToPort` 握手失败永久卡死 `handshaking` 态、`onEngineEndpoint` 丢包与 `renderer-ready` 补发，补齐新包 GPU 偏好继承与 MCU 冷启 35s 窗口。
- **WT-58（`cd0eb89` · preload 零拷贝 SHM 帧管线）**：`desktop/src/preload.cjs` 直读 `render` SHM 双缓冲并经 `rAF` 零拷贝渲染，突破 Electron 14 MB Mojo IPC 瓶颈。

## 2. 目录收口、规范许可证、命名统一与 CLI 菜单（WT-22, 50, 63, 64, 65）
- **统一 `build/` 与对称 2 目录 `release/`**：全部编译产物收口 `build/{web,backend/<rid>,render/<rid>,desktop}`；`release/` 严格对称 `release/dist/`（纯净当次 `*.zip` + `SHA256SUMS.txt`）与 `release/unpacked/`（`SimMaster-<ver>-{web,<rid>}/`，保历史、遇锁顺延 `-2`）；全平台统一真 `ZIP_DEFLATED level 6`（强验 `PK\x03\x04` 魔数，Linux 保留 `0o100755`）；裁剪 `locales/` 仅留 `zh-CN / zh-TW / en-US`。
- **WT-22（时间戳命名与成品运行隔离）**：非 Tag 开发构建命名 `SimMaster-YYYYMMDD-HHmm-<sha>-{web,<rid>}`，正式 `v*` Tag 直用标签；`SimMaster.ps1`/`SimMaster.sh` 启动成品永远从 `release/unpacked/` 取最新目录（缺则从 `release/dist/*.zip` 自动解包）。
- **WT-50（`ac1f0c6` · 1–10 编号交互菜单）**：`SimMaster.ps1` 与 `SimMaster.sh` 改为无参打开对齐 `SimSensors.py` 的 1–10 + `0` 退出编号交互菜单，执行前打印等效 CLI 命令。
- **WT-64（`3b5e1aa` · 干净资源与统一许可证布局）**：图标收口至 `resources/app/icons/`、单份外设脚本收口至 `resources/runtime/scripts/usbip_attach.py`、包根目录统一 `LICENSE` + `THIRD-PARTY-LICENSES.md`（Electron 原 MIT 许可留存 `licenses/electron-LICENSE.txt`），同步修正 `package-manifest.json` 的 `renderBundled`/`renderSharedAssets`（`0e0c1ae`）。
- **WT-65（`1427854` · 全仓 `SimMaster-Web` → `SimMaster`）**：清理残余仓库旧名引用，与 WT-63（`render`/`Render` 更名）一起完成全仓品牌与模块命名收口。

## 3. GitHub Actions 全自动发版、Cloudflare Pages 与本地 `SimMaster ci`（WT-48, 54, 62, `0d6115b`, `8733ddc`, `527ee6d`）
- **Tag 驱动全自动发版 + CF Pages 部署**：`web/_headers` 随构建输出至站点根下并校验单文件 `≤ 25 MiB`；`.github/workflows/ci-release.yml` 补齐便携 Renode 1.17.1 + MuJoCo 3.17.0 SHA-256 缓存下载、Windows D3D12 与 Linux Vulkan `render` 编译打包、`v*` Tag 发 GitHub Release（含 `-` 后缀自动标 Prerelease）及 `npx wrangler@3` 部署 Cloudflare Pages（绑定 `simmaster` 环境，正式 Tag 推 `main`、预发布推 `preview`）。
- **WT-62（`3779df2` · 本地预跑 CI）**：新增 `scripts/ci-check.mjs` 与 `SimMaster ci [--fast | --with-render | --only ...]`，可在本地一键复现云端 CI 全部门禁。
- **版本基线就绪**：初始版本定标为 `0.1.0`（`0d6115b`），已打并验证预发布标签 `v0.1.0-alpha.3` 全链路 CI 产物（正式 `v0.1.0` 待全量发版检查后由用户授权执行）。
