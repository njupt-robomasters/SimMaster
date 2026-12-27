# scripts

仓库级工程编排、声明式资产管线、协议生成、发布打包与自动化验证脚本目录。**严禁打入发布归档或被运行时代码调用。**

## 关键入口文件
- `ci-check.mjs`：本地与 GitHub Actions 共用的 CI 门禁编排器，支持 `web`/`engine`/`render`/`all` 档位、`--fast`、`--with-render` 与 `--only`，输出分步耗时汇总。
- `doctor.mjs`：只读工具链体检脚本（`./SimMaster.sh doctor` / `.\SimMaster.ps1 doctor`），报告 Node/pnpm/`.NET 8`/Renode/QEMU/MuJoCo/Python/CMake 与当前机器可开发范围。
- `gen-proto.mjs`：由 `proto/*.proto` 生成前端运行时描述符 `web/src/contracts/proto-descriptor.json`（`pnpm run proto:gen`）。
- `assets/build-assets.mjs`、`assets/asset-pipeline.config.json`、`assets/webp_worker.py`：声明式共享资产压缩管线（Meshopt 14-bit + WebP，合并可选 `assets/nir905-materials.json` 标定，强制单文件 `< 25 MiB` 并生成 SHA-256 `assets/manifest.json`）。
- `build-engine.mjs`：按 RID 隔离构建、测试与发布 `.NET 8 SimMaster.Engine` 至 `build/backend/<rid>/publish/`，并可选联动原生 `render` 构建。
- `build-render.mjs`：跨平台 CMake/Ninja 原生 C++17 `render`（`backend/render/CMakeLists.txt`）构建编排器，按 `win-x64`（D3D12）/ `linux-x64`（Vulkan）输出至 `build/render/<rid>/`。
- `preview-server.mjs`：提供兼容非 HTTPS 局域网 IP 的静态预览服（默认端口 `8080`，冲突顺延 `8081..8089`，按 `--dir` / `build/web/` / 最新 `release/unpacked/SimMaster-*-web/` 自动解析，含 `/assets/*` 根资产回退与 `/__health` 探针）。
- `build-qemu.mjs` 按 RID 编译 ARM 系统模拟器，`build-rmpp.mjs` 从独立工作树构建两种裁判协议的 ELF。`package-qemu-source.mjs` 生成匹配二进制的独立源码 ZIP。
- `bench-mcu.mjs` 与 `verify-mcu-*.mjs` 使用独立进程、临时配置和回环端口，详见 [HIL 验收](../docs/specs/MCU-BENCHMARK.md)。
- `package-desktop.mjs`：统一发布打包器（暂存归 `build/desktop/`），生成对称两目录成品 `release/dist/`（`SimMaster-<ver>-*.zip` 与 `SHA256SUMS.txt`）与 `release/unpacked/`（`SimMaster-<ver>-web/` 与 `SimMaster-<ver>-<rid>/`），内置真 ZIP 校验与构建脚本零泄漏强校验。
- `verify-e2e.mjs`、`visual-parity-audit.mjs`、`stitch-parity-sheets.py`：随机端口 `0` 端到端 Chrome CDP + 实时 `.NET 8 Engine` 验收与视觉对比拼图脚本。
- `__tests__/launcher-naming.test.mjs`、`__tests__/package-slim.test.mjs`：启动脚本命名与发布包精简/零泄漏回归测试。

## 契约与不变量
- 顶层入口 `SimMaster.ps1` 与 `SimMaster.sh` 必须保持子命令、位置参数（`setup` / `build` / `test` / `ci` / `doctor`）及菜单编号 1:1 行为一致，变更须同步更新双方并跑过 `__tests__/launcher-naming.test.mjs`。
- `setup` 为纯 CLI 命令，无参数时仅打印使用引导并退出，不做交互式安装，也不擅自默认装全量工具链。
- `package-desktop.mjs` 在发布前强校验归档中不含 `scripts/` 及任何 `.mjs`/`.py` 构建脚本。

## 依赖边界
- **运行环境**：Node.js 22+（ESM）、Python 3.10+（Pillow 用于 `assets/webp_worker.py` / 拼图）、`.NET 8 SDK`。
- **禁止被引用**：`web/`、`desktop/`、`backend/` 生产代码不得导入本目录任何文件。
