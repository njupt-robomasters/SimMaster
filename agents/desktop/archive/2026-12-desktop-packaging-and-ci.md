# 桌面壳、输入与打包发布域历史归档 · 2026-12（`electron-builder`、目录/许可证规范与全自动 CI 收口）

> 归档自 `agents/TODO.md` Wave 1–7D 及 2026-12-27 收口波次（已全部合入主线并实机验图）。当前有效桌面与打包约定见 [conventions.md](../notes/conventions.md)。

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
