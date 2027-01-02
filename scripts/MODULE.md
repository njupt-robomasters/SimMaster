# scripts

仓库级工程编排、声明式资产管线、协议生成、发布打包与自动化验证脚本目录。**严禁打入发布归档或被运行时代码调用。**

## 关键入口文件
- `launcher.mjs` 与 `lib/`：薄壳 `SimMaster.ps1`/`SimMaster.sh` 统一入口及共享模块（单源版本、校验下载、FastTcl、CDP、Engine 会话）。
- `ci-check.mjs`：本地与 GitHub Actions 共用的 CI 门禁编排器，支持 `web`/`engine`/`render`/`all` 档位、`--fast`、`--core`、`--with-render` 与 `--only`。
- `doctor.mjs` 检查 Node/pnpm/C++20/QEMU/MuJoCo/CMake 工具链；外设自检走 `SimMaster.Engine doctor`。
- `gen-proto.mjs`：由 `proto/*.proto` 生成前端描述符 `web/src/contracts/proto-descriptor.json`（`pnpm run proto:gen`）。
- `assets/build-assets.mjs` 与 `assets/{asset-media,robot-layers,published-assets}.mjs`：按配置执行 Meshopt 14-bit、WebP 与战车纯车体/`local/` 分包，单文件 ≤25 MiB，音频原样不压；默认生产构建不注入 905 nm 标定字段（仅显式 `--nir-calibration` 启用）。
- `build-engine.mjs`、`build-render.mjs`、`build-qemu.mjs`、`build-rmpp.mjs`、`native-toolchain.mjs`、`render-staging.mjs`：按 RID 隔离构建并测试 Engine、`openocd_proxy`、原生 `render`、QEMU 与固件。
- `package-desktop.mjs`、`package-engine.mjs`、`package-qemu-source.mjs`、`release-archive.mjs`、`stamp-pe.mjs`、`verify-engine-package.mjs`：按 `ZIP_DEFLATED level 6` 打包 Desktop/Engine/Web/QEMU-Source，校验 `SHA256SUMS.txt`、音频不压与中文空格路径冷启。
- `preview-server.mjs`：兼容非 HTTPS 局域网 IP 的静态预览服（`:8080..8089`、`/__health`）。
- `engine-{deps,startup,contract,hil,usb,lidar}.mjs`、`bench-mcu*.mjs`、`verify-mcu-*.mjs`、`star-e2e/run.mjs`、`visual-parity-audit.mjs` & `parity/`：无头协议/HIL/星型联机/视觉回归验证，见 [E2E 验收矩阵](../docs/specs/E2E-VERIFICATION-MATRIX.md) 与 [HIL 验收](../docs/specs/MCU-BENCHMARK.md)。

## CI、契约与边界
- `ci-path-filter.mjs` 先排文档再按路径分域；`ci.yml` / `_build-web.yml` / `_build-native.yml` / `_package-native.yml` / `release.yml` 编排 PR 预览、增量缓存与 `v*` 洁净发版；`ci/{native-cache,linux-render}.mjs` 与 `ci/verify-packages.py` 校验缓存与成品包。
- `SimMaster.ps1` 与 `SimMaster.sh` 子命令、参数与菜单编号须保持 1:1 一致（由 `__tests__/launcher-naming.test.mjs` 守护）；`setup` 为纯 CLI，无参打印引导。
- 桌面、引擎与 Web 打包前及 CI 验包均拒绝携带 Python 或本目录辅助脚本。
- **依赖与禁令**：使用 Node.js 22+（ESM）、C++20、CMake、Ninja（仅 QEMU 编译、离线验包与可选拼图用 Python）；`web/`、`desktop/`、`backend/` 生产代码**严禁导入本目录任何文件**。
