# 双后端桌面包

## 运行

从 `release/unpacked/SimMaster-<版本>-<rid>/` 启动桌面客户端。仓库入口 `./SimMaster.sh desktop` 和 `.\SimMaster.ps1 desktop` 选择本机最新成品。只有 ZIP 时先解压。运行客户端无需安装 .NET、Renode、QEMU、MuJoCo 或交叉编译器。

| RID | 启动文件 | 资源根 |
|---|---|---|
| `osx-arm64` | `SimMaster.app` | `SimMaster.app/Contents/Resources/` |
| `linux-x64` | `SimMaster` | `resources/` |
| `win-x64` | `SimMaster.exe` | `resources/` |

在单机赛场按 P 进入席位，打开「战车与操控」，选车后进入「单片机仿真」。双后端包首次进入时使用 QEMU。引擎只提供 Renode 时自动选用 Renode。下次进入会沿用可用的本地选择。切换后重新启动该车的固件进程，面板显示当前倍率、负载和 CPU。F10 打开 VT13，实时示波器可导出 CSV。macOS 使用 WebGPU / WebGL2，原生光追和 USB/IP 挂载入口隐藏。

桌面包根的 `openocd_proxy/bin/openocd`（Windows 带 `.exe`）供开发工具使用。macOS 的 `openocd_proxy` 是相对链接，单独移动应用后也可直接使用应用内 `Contents/Resources/runtime/openocd_proxy/bin/openocd`。配置文件在相邻的 `../scripts/`。先在对应板卡上开启 SWD。

## 开发机组装

按 [固件构建说明](MCU-FIRMWARE.md) 准备 `build/rmpp-2027/` 与 `build/rmpp/`。开发机需要 Node.js 22+、pnpm 9+、Python 3、.NET 8 SDK、目标平台 Electron 和对应的原生构建工具。先运行仓库的 `doctor` 与 `setup desktop`。以下命令默认使用本机 RID，在工作树根目录执行。

```sh
node scripts/build-qemu.mjs
node scripts/build-engine.mjs --test
pnpm --filter @simmaster/web build
node scripts/package-desktop.mjs --skip-web --with-qemu --firmware-dir build/rmpp-2027 --extra-firmware-dir build/rmpp
node scripts/package-qemu-source.mjs
```

- `--skip-web` 复用 `build/web/`，仅产出桌面包。省略该参数可同时发布独立 Web 包。固件覆盖只写入桌面暂存副本。
- `--with-qemu` 强制存在 `build/qemu/<rid>/qemu-system-arm[.exe]`。打包器核对 `SimMaster.Core.dll` 内嵌的全部 `*.board.json`。本机打包还会从独立临时目录启动成品引擎，以随机回环端口逐车检查全部板卡推进。缺少预构建 QEMU 且未指定此开关时，默认包可只带 Renode。
- `--firmware-dir` 依据各车 `ecu.json` 选择 ELF，通过 `arm-none-eabi-strip --strip-debug` 去除调试信息。打包器检查入口地址与所有 PT_LOAD 的加载地址、长度、标志、对齐和内容，保留 GDB 符号。只读出厂镜像小于 500 KB，哈希与大小写回包内资产清单。自定义工具路径可设 `ARM_STRIP`。
- `--extra-firmware-dir` 将原版固件原样放入资源根下的 `runtime/firmware/original/<profile>/`，同目录树的 `manifest.json` 记录各镜像 SHA-256。可由板卡面板刷入。还原默认只清除用户固件覆盖。
- `release/dist/` 中的桌面 ZIP 与同版本 `-qemu-source.zip` 共用 `SHA256SUMS.txt`。源包按成品 `runtime/qemu/NOTICE` 校验构建输入，含 QEMU 源码、构建脚本与原生外设测试。

## macOS 冷启动与回归

Apple Silicon 运行时从官方 `renode-1.17.1.osx-arm64-portable.dmg` 和 `mujoco-3.17.0-macos-universal2.dmg` 校验后只读挂载，提取到 `tools/macos/`，结束时卸载。保留完整 Renode、同平台 Koffi 原生模块、英文及简繁中文语言包。应用使用本地 ad hoc 签名，未做 Developer ID 签名或公证。

在 macOS 用保留符号链接与执行位的工具解压。下例核对 ZIP 摘要、签名、相对代理入口，并从含中文和空格的独立目录冷启。

```sh
(cd release/dist && shasum -a 256 -c SHA256SUMS.txt)
mkdir -p tmp/qemu-mcu-macos
target=$(mktemp -d "$PWD/tmp/qemu-mcu-macos/桌面 验收-XXXXXX")
archive=$(ls -t release/dist/SimMaster-*-osx-arm64.zip | head -1)
ditto -x -k "$archive" "$target"
codesign --verify --deep --strict "$target/SimMaster.app"
"$target/openocd_proxy/bin/openocd" -f interface/simmaster.cfg --version
node scripts/verify-mcu-desktop.mjs --package "$target/SimMaster.app"
```

若包内附有原始固件，加 `--both-firmware` 逐板验证固件导入与还原。桌面验收使用静音无头窗口。脚本在点击后端标签前核对首次启动请求、状态、位姿与面板选中项，再验证切换、换车保留偏好、VT13、固件抽屉和示波器。报告、截图与 CSV 存在 `tmp/qemu-mcu-macos/verify-mcu-desktop-*/`。脚本逐点对照引擎发出的云台偏航样本，检查时间戳间隔为 10 ms。

其他复验可将 `--package latest` 换成实际成品目录或应用路径。性能测试应单独运行，先停止其余测试实例。

```sh
node scripts/verify-mcu-debug.mjs --package latest
node scripts/verify-mcu-rtos.mjs --package latest
node scripts/bench-mcu.mjs --package latest --both-firmware --repeat 3
```

调试脚本需要 Arm GDB，RTOS 测试需要 Arm GCC 并按 SHA-256 缓存 FreeRTOS 与 RT-Thread 上游源码。基准脚本用 .NET SDK 构建无头测试程序。未附原版 ELF 的包省略 `--both-firmware`。
