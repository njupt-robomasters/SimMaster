# scripts

仓库级工程编排、声明式资产管线、协议生成、发布打包与自动化验证脚本目录。**严禁打入发布归档或被运行时代码调用。**

## 关键入口文件
- `launcher.mjs` 与 `lib/`：薄壳 `SimMaster.ps1`/`SimMaster.sh` 统一入口及共享模块（单源版本、校验下载、FastTcl、CDP、Engine 会话）。
- `ci-check.mjs`：本地与 GitHub Actions 共用的 CI 门禁编排器，支持 `web`/`engine`/`render`/`all` 档位、`--fast`、`--with-render` 与 `--only`。Web 已通过 tsc 时复用结果直接运行 Vite。
- `doctor.mjs` 供根启动器 `doctor` 检查 Node/pnpm/C++20/QEMU/MuJoCo/CMake 与可开发范围。外设自检用 `SimMaster.Engine doctor`。
- `gen-proto.mjs`：由 `proto/*.proto` 生成前端运行时描述符 `web/src/contracts/proto-descriptor.json`（`pnpm run proto:gen`）。
- `assets/build-assets.mjs` 与 `assets/asset-media.mjs` 按配置处理 Meshopt 14-bit、sharp WebP 与可选近红外标定，单文件 ≤25 MiB。`assets/robot-layers.mjs` 校验车体和可选 `local/` 并生成独立分包。`assets/published-assets.mjs` 仅复制 `assets/manifest.json` 登记且摘要匹配的文件。
- `build-engine.mjs`：按 RID 隔离构建、测试与发布 `SimMaster.Engine` 至 `build/<rid>/engine/engine/`、`openocd_proxy` 至 `build/<rid>/openocd_proxy/`，并可选联动原生 `render` 构建。
- `native-toolchain.mjs` 供 Engine、render 和 doctor 复用平台、编译器与缓存探测。`render-staging.mjs` 按平台校验成品格式和权限。
- `build-render.mjs`：跨平台 CMake/Ninja 原生 C++17 `render`（`backend/render/CMakeLists.txt`）构建编排器，按 `windows-x64`（D3D12）/ `linux-x64`（Vulkan）/ `macos-arm64`（Metal）输出至 `build/<rid>/render/`，`--test` 同步运行 CTest。
- `preview-server.mjs`：提供兼容非 HTTPS 局域网 IP 的静态预览服（默认端口 `8080`，冲突顺延 `8081..8089`，按 `--dir` / `build/web/` / 最新 `release/unpacked/SimMaster-Web-*/` 自动解析，含 `/assets/*` 根资产回退与 `/__health` 探针）。
- `build-qemu.mjs` 按 RID 编译 ARM 系统模拟器至 `build/<rid>/qemu/`，`build-rmpp.mjs` 从独立工作树构建两种裁判协议的 ELF。`package-qemu-source.mjs` 校验桌面端及独立引擎的 `licenses/qemu.txt` NOTICE 区块，生成对应的 `SimMaster-QEMU-Source-<sourceHash8>.zip`。
- `bench-mcu.mjs` 与 `verify-mcu-*.mjs` 使用独立进程、临时配置和回环端口。本机基准通过生产 WS、USB/IP 和示波器访问真机固件。详见 [HIL 验收](../docs/specs/MCU-BENCHMARK.md)。
- `package-desktop.mjs` 暂存至 `build/<platform>/desktop/`。CI 使用 `--require-built` 校验并复用已构建 Web 和运行时，叠加 `--web-only --skip-zip` 生成 Pages 目录。
- `engine-deps.mjs` 验证原生依赖。`engine-startup.mjs` 统一启动回环测试引擎。`engine-contract.mjs`、`engine-hil.mjs`、`engine-usb.mjs` 与 `engine-lidar.mjs` 验证可执行文件的协议。
- `release-archive.mjs` 统一版本、ZIP、校验清单与解压目录，`stamp-pe.mjs` 写入并校验 Windows PE 的图标和版本。
- `package-engine.mjs --rid <rid> --version <ver>` 复用完整 Engine、render、QEMU 产物，生成 `SimMaster-Engine-<ver>-<rid>.zip`。`verify-engine-package.mjs` 解压到含中文和空格的临时路径冷启动验收。
- 桌面包 `SimMaster-Desktop-<ver>-<rid>.zip`、网页包 `SimMaster-Web-<ver>.zip` 和引擎包共用 `release/unpacked/` 与 `release/dist/`，按文件摘要比对同源引擎。ZIP 用 DEFLATE 6，`assets/audio/` 原样存储。
- `star-e2e/run.mjs` 在回环服驱动独立浏览器，切图与引擎场景显式传参。见[实测矩阵](../docs/specs/E2E-VERIFICATION-MATRIX.md)和[双口径弹道、开火许可及六席同步检查](combat/README.md)。
- `visual-parity-audit.mjs --mode full --strict --no-stitch` 用静音无头 Chrome 核验 `build/web`。`parity/` 管理回环站点、MQTT、输入与断言。省略 `--no-stitch` 时，`stitch-parity-sheets.py` 调用 `parity/sheet_*.py` 配对截图、统计亮度并拼图。
- `__tests__/launcher-naming.test.mjs`、`package-slim.test.mjs` 检查命名和打包。`robot-layers.test.mjs`、`desktop-runtime.test.mjs` 核对独立车体、扩展、固件覆盖与只读镜像。

## CI 与发布
- `ci-path-filter.mjs` 用 Git 差异分域，再计算构建依赖。PR 对比合并基点到分支头，master 对比推送前后。文档跳过构建，单改 Web 仅跑 Web 门禁，合入及同仓 PR 复用产物更新 Pages。
- `ci.yml` 响应面向 master 和 refactor/** 基线的 PR、master 推送及手动验证，汇总门禁为 `CI Gate`。同仓 PR 按路径或本次修订已有的 `package-preview` 标签打包，评论原地更新。master 与成功 PR 已验收的 Git 树相同时跳过重复打包。
- `_build-web.yml` 共享版本戳与 Web 产物（PR 跑 `--core`，`master`/发版跑全量 Vitest）。`_build-native.yml` 与 Web 并行构建/复测 native 缓存，`_package-native.yml` 汇总打包校验。用 `node scripts/ci/native-cache.mjs --dry-run --hits render,qemu` 演练增量计划，`--clean` 模拟全量发布。
- `ci/linux-render.mjs` 用 readelf、ldd、Mesa 软件 ICD 校验 Linux 产物与 Vulkan 失败提示。`ci/verify-packages.py` 核对 ZIP 结构、权限、版本与已测试文件。
- `release.yml` 只接收 `v*` 标签，核对 Web、各目标平台桌面和引擎包。跨平台 QEMU 源码按指纹归档到 `qemu-sources`，两处分别生成 `SHA256SUMS.txt`。

## 契约与不变量
- 顶层入口 `SimMaster.ps1` 与 `SimMaster.sh` 必须保持子命令、位置参数（`setup` / `build` / `test` / `ci` / `doctor`）及菜单编号 1:1 行为一致，变更须同步更新双方并跑过 `__tests__/launcher-naming.test.mjs`。
- `setup` 为纯 CLI 命令，无参数时仅打印使用引导并退出，不做交互式安装，也不擅自默认装全量工具链。
- 桌面、引擎、Web 在打包前和 CI 验包时拒绝 Python 与外置辅助脚本。保留 OpenOCD 配置。USB/IP 与外设自检由原生引擎处理。

## 依赖边界
- 使用 Node.js 22+（ESM）、C++20、CMake、Ninja。资产生成、引擎和 render 构建及打包无需 Python。上游 QEMU 编译、CI 离线验包与可选拼图仍需 Python。
- **禁止被引用**：`web/`、`desktop/`、`backend/` 生产代码不得导入本目录任何文件。
