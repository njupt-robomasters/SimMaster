# 原生桌面包与独立引擎

## 运行

从 `release/unpacked/SimMaster-Desktop-<版本>-<rid>/` 启动桌面客户端。仓库入口 `./SimMaster.sh desktop` 和 `.\SimMaster.ps1 desktop` 选择本机最新成品。只有 ZIP 时先解压。运行客户端无需安装 QEMU、MuJoCo 或交叉编译器。

| RID | 启动文件 | 资源根 |
|---|---|---|
| `macos-arm64` | `SimMaster.app` | `SimMaster.app/Contents/Resources/` |
| `linux-x64` | `SimMaster` | `resources/` |
| `windows-x64` | `SimMaster.exe` | `resources/` |

在单机赛场按 P 进入席位，打开「战车与操控」，选车后进入「单片机仿真」。引擎按车包启动 QEMU。面板显示当前倍率、负载和 CPU。F10 打开 VT13，实时示波器可导出 CSV。Apple Silicon 在 macOS 14 及以上支持 Metal 渲染，硬件光追取决于显卡能力。macOS 隐藏 USB/IP 挂载入口。

桌面包根目录下的 `openocd_proxy/bin/openocd`（Windows 带 `.exe`）供开发工具使用，配置在相邻的 `../scripts/`（`resources/engine/` 内不重复放置）。先在对应板卡上开启 SWD，再由 IDE / EmberProbe 拉起调试代理。

Windows 和 Linux 桌面配置、Electron 会话、缓存、日志、板载存储均在可执行文件旁的 `user_data/`。macOS 写在应用包外的同级目录，无法写入时使用 `~/Library/Application Support/SimMaster/<发布版本>/`。测试用 `--config-dir` 覆盖。

## 浏览器配合独立引擎

将 `SimMaster-Engine-<版本>-<rid>.zip` 完整解压到可写目录。双击 `SimMaster.Engine.exe`（Windows）、`SimMaster.Engine`（Linux）或 `SimMaster Engine.app`（macOS），在自动打开的网页点击「连接本地引擎」。从终端运行时用 `.\SimMaster.Engine.exe serve` 或 `./SimMaster.Engine serve`。注册、端口配置和无界面仿真见[命令行与独立调用示例](../engine-cli.md)。引擎默认仅监听本机回环地址，在 18740 至 18744 中选择可用端口。需要跨机调试时，按[局域网配对](../mcu-and-sensors-guide.md#局域网配对)操作。

终端显示的本机地址仅提供状态和退出按钮。无客户端连接和活跃外设持续 30 秒后自动退出，`--keep-alive` 可保持运行。桌面端自带私有引擎，使用随机回环端口。

- 独立包引擎主体与桌面资源根下的 `engine/` 逐文件一致；`openocd_proxy/` 独立注入独立包根和桌面包根。IDE 选择包根 `openocd_proxy/bin/openocd`，Windows 可执行文件带 `.exe`。
- `runtime/` 展平放置 `qemu(.exe)`、`mujoco` 动态库、`render(.exe)`（Windows 含 `dxcompiler.dll`、`dxil.dll`）与 `manifests/`（`board-stm32f407.json`、`board-stm32h723.json`、`camera-hikvision-u3v.xml`）。许可统一收录于 `licenses/{engine,qemu,render}.txt`。`doctor` 自检和 `usbip` 挂载由引擎内置。macOS 在根目录额外提供 `SimMaster Engine.app`，与命令行程序 `SimMaster.Engine` 一起保留。
- 独立包不含网页、赛场和战车资产。引擎优先读取包根含 `manifest.json` 的完整 `assets/`，也可由浏览器[按需同步](../mcu-and-sensors-guide.md#离线使用与资产同步)。设置、日志、缓存与板卡存储默认写入包内 `user_data/`。`--config-dir`、`--log-dir`、`--cache-dir` 可分别指定其他位置。

组装独立包无需 Electron。先按本机平台构建原生组件，Windows 将下列命令的 `./SimMaster.sh` 换为 `.\SimMaster.ps1`。

```sh
./SimMaster.sh build qemu
./SimMaster.sh build render
./SimMaster.sh build engine --test
./SimMaster.sh package engine
./SimMaster.sh package qemu-source
```

打包只读取已构建的文件，核对板卡、内置自检预览、渲染器与 QEMU 源码摘要。脚本使用 ZIP DEFLATE 级别 6，核对 `PK\x03\x04` 后在中文和空格目录解压。冷启验证检查 QEMU 机器列表和调试代理入口，以随机回环端口验证状态页、健康检查、单实例、鉴权握手、运行时发现和空闲退出。通过后写入 `release/dist/` 与 `release/unpacked/`。`--output <目录>` 可改用独立的输出根。

## 开发机组装

按 [固件构建说明](MCU-FIRMWARE.md) 准备 `build/rmpp-2027/<platform>/` 与 `build/rmpp/<platform>/`。开发机需要 Node.js 22+、pnpm 9+、C++20 编译器、CMake 3.24+ 和 Ninja、目标平台 Electron 和对应的原生构建工具。先运行仓库的 `doctor` 与 `setup desktop`。以下命令默认使用本机平台，在工作树根目录执行。Windows 需 Visual Studio 2022 Build Tools、Windows SDK 和 MSYS2 UCRT64。Linux 需 OpenSSL、Vulkan、XCB、libva、nv-codec-headers 开发包及 NASM。macOS 需 Xcode 开发工具。从源码构建 QEMU 时另需上游 Python 工具链，macOS 使用 uv 建立隔离环境，详见 [模块说明](../../backend/qemu/MODULE.md)。

```sh
node scripts/build-qemu.mjs
node scripts/build-render.mjs
node scripts/build-engine.mjs --test
pnpm --filter @simmaster/web build
./SimMaster.sh package all --require-built
```

- `build all` 从源码构建，`package all` 复用当前构建。两者都使用同一版本生成 `SimMaster-Web-<版本>.zip`、`SimMaster-Desktop-<版本>-<rid>.zip`、独立引擎与对应的 QEMU 源码。Web、桌面与独立引擎同步写入 `release/unpacked/` 下与 ZIP 同名的目录，遇重名保留旧目录并追加 `-2`、`-3`。
- 单独运行 `package --skip-web` 仅产出桌面包。省略该参数可同时生成独立 Web 包。固件覆盖只写入桌面暂存副本。
- `build engine --with-qemu --build-render` 在装配前联动构建 QEMU 和 render。桌面包使用临时配置和随机回环端口，逐车检查带本机扩展的出厂固件，跳过纯车体。
- 网页和桌面包只复制资产清单内的文件，逐项核对 SHA-256。桌面出厂镜像位于 `app/web/assets/robots/<profileId>/local/firmware/`。打包后核验车体与扩展的单向依赖、固件声明、字节数、摘要和只读权限。
- 官方桌面包必须包含[全部 MCU 场景](../../scripts/fixtures/mcu-scenarios.json)列出的车型和每块板。纯车体定制包经车体与文件校验后可省略空载的板卡启动，空清单或残缺扩展仍须报错。
- `--firmware-dir` 依据各车 `local/ecu.json` 选择 ELF，通过 `arm-none-eabi-strip --strip-debug` 去除调试信息。打包器检查入口地址与所有 PT_LOAD 的加载地址、长度、标志、对齐和内容，保留 GDB 符号。只读出厂镜像小于 500 KB，哈希与大小写回包内资产清单。自定义工具路径可设 `ARM_STRIP`。
- `--extra-firmware-dir` 将原版固件原样放入资源根下的 `firmware/original/<profile>/`，同目录树的 `manifest.json` 记录各镜像 SHA-256。可由板卡面板刷入。还原默认只清除用户固件覆盖。
- `--require-built` 要求桌面包复用版本匹配的 Web 与预编译的原生组件。Web 预览可传 `--web-only --skip-zip` 只生成解压目录。
- 本地 `package qemu-source` 核对应用内 `licenses/qemu.txt` 顶部 NOTICE 区块并补齐未缓存的 macOS 静态依赖源码。三个平台共用 `SimMaster-QEMU-Source-<sourceHash8>.zip`，包含上游归档、机器实现、构建脚本、板卡配置、原生测试和许可证。本地 `release/dist/` 内所有归档共用一份 `SHA256SUMS.txt`。
- 主版本 Release 提供 Web、桌面和引擎包。发布前先核对每个平台的完整 `Source SHA-256`，并在 [qemu-sources](https://github.com/njupt-robomasters/SimMaster/releases/tag/qemu-sources) 按指纹归档。每个 Release 单独维护 ZIP 校验和。按版本说明或 `NOTICE` 的直链下载源码，核对 `SOURCES.json` 中的 `id` 后按 `BUILDING.md` 构建。

## macOS 冷启动与回归

Apple Silicon 校验官方 `mujoco-3.17.0-macos-universal2.dmg`，只读挂载后提取头文件和动态库到 `tools/mujoco/macos-arm64/`。发行包使用本地 ad hoc 签名。

在 macOS 用保留符号链接与执行位的工具解压。下例核对 ZIP 摘要、签名、相对代理入口，并从含中文和空格的独立目录冷启。

```sh
(cd release/dist && shasum -a 256 -c SHA256SUMS.txt)
mkdir -p tmp/native
target=$(mktemp -d "$PWD/tmp/native/桌面 验收-XXXXXX")
archive=$(ls -t release/dist/SimMaster-Desktop-*-macos-arm64.zip | head -1)
ditto -x -k "$archive" "$target"
codesign --verify --deep --strict "$target/SimMaster.app"
"$target/openocd_proxy/bin/openocd" -f interface/simmaster.cfg --version
node scripts/verify-mcu-desktop.mjs --package "$target/SimMaster.app"
```

若包内附有原始固件，加 `--both-firmware` 逐板验证固件导入与还原。桌面验收使用静音无头窗口。脚本核对首次启动请求、状态、位姿与面板，再验证换车、VT13、固件抽屉和示波器。报告、截图与 CSV 存在 `tmp/native/verify-mcu-desktop-*/`。脚本逐点对照引擎发出的云台偏航样本，检查时间戳间隔为 10 ms。

其他复验可将 `--package latest` 换成实际成品目录或应用路径。性能测试应单独运行，先停止其余测试实例。

```sh
node scripts/verify-mcu-debug.mjs --package latest
node scripts/verify-mcu-rtos.mjs --package latest
node scripts/bench-mcu.mjs --package latest --both-firmware --repeat 3
```

调试脚本需要 Arm GDB，RTOS 测试需要 Arm GCC 并按 SHA-256 缓存 FreeRTOS 与 RT-Thread 上游源码。未附原版 ELF 的包省略 `--both-firmware`。
