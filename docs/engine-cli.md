# 独立引擎命令行与外部调用

独立引擎可以配合[网页版](https://simmaster.app/)使用，也可以由其他程序启动，直接通过 HTTP 和 WebSocket 接入。运行引擎、挂载和外设自检均无需 Python。桌面端使用内置的私有引擎。

## 启动与退出

从 [GitHub Releases](https://github.com/njupt-robomasters/SimMaster/releases) 下载对应平台的 `SimMaster-Engine-<版本>-<平台>.zip`，完整解压到可写目录。保留 `runtime/`、`openocd_proxy/` 和同级文件。

| 平台 | 文件管理器中双击 | 在解压目录中启动服务 |
| --- | --- | --- |
| Windows x64 | `SimMaster.Engine.exe` | `.\SimMaster.Engine.exe serve` |
| Linux x64 | `SimMaster.Engine` | `./SimMaster.Engine serve` |
| macOS Apple Silicon | `SimMaster Engine.app` | `./SimMaster.Engine serve` |

双击会为当前用户登记当前安装路径，在后台启动并打开网页版。macOS 的应用和命令行程序要放在同一目录。Linux 文件管理器若不允许运行可执行文件，可用终端启动。Windows 使用当前用户注册表，Linux 使用用户级 `.desktop` 和 `xdg-mime`，macOS 通过 Launch Services 登记应用。

在网页点击「连接本地引擎」。网页优先查找已启动的服务，用户发起连接时可唤醒已注册的程序。未检测到时点「启动并连接」，浏览器若询问，确认打开本机应用。被拦截时手动启动，再点「重新检测引擎」。单纯打开网页或重新检测不会唤起程序。

终端无参执行显示帮助。`serve` 只启动服务。通过终端输出的本机地址可查看连接数并退出，也可按 Ctrl+C。默认连续 30 秒无客户端和活跃外设会自动退出。

## 命令与配置

以下命令以 Linux 和 macOS 为例。Windows PowerShell 将 `./SimMaster.Engine` 换成 `.\SimMaster.Engine.exe`。

```sh
./SimMaster.Engine --help
./SimMaster.Engine serve --dry-run
./SimMaster.Engine serve --port 18740-18744 --idle-timeout-ms 60000
```

| 命令 | 用途 |
| --- | --- |
| `configure` | 依次设置端口或范围、空闲毫秒数、局域网网卡范围、自动挂载相机与串口。回车保留当前值。 |
| `register` / `unregister` | 登记或解除当前用户的网页唤起协议。搬迁目录后从新位置重新登记。 |
| `doctor` / `check` | 只读自检。加 `--menu` 进入交互菜单，`--dry-run --json` 仅预览命令。 |
| `doctor --help` | 查看 `uvc`、`hik`、`serial`、`lidar`、`wsl` 和 `install-deps` 等子命令。 |
| `usbip --help` | 查看相机和串口的正向及反向挂载、状态、软链和卸载命令。 |

配置默认写入引擎旁的 `user_data/engine.json`。指定其他目录时，`configure` 与 `serve` 须使用相同的 `--config-dir DIR`。下次普通启动时读取，命令行显式值优先。配置不保存局域网启用状态、会话凭据或配对口令。

Windows 的 `doctor` 自动检查首个可用 WSL2 发行版的环境和挂载工具。运行 `.\SimMaster.Engine.exe doctor wsl` 只列出发行版。选定后用 `.\SimMaster.Engine.exe doctor --wsl Ubuntu wsl` 检查挂载工具，将 `Ubuntu` 换成实际名称。原生 Linux 可运行 `./SimMaster.Engine doctor uvc check` 检查相机。挂载所需的系统工具、授权与外设调试方法见[单片机与外设指南](mcu-and-sensors-guide.md)。

### 端口和局域网

- 默认监听 `127.0.0.1`，从 `18740` 到 `18744` 顺次尝试。`--port 19000` 固定端口，`--port 19000-19004` 顺次尝试范围内的端口。`--port 0` 让系统分配临时端口，仅命令行可用。
- 自定义端口首次连接时，展开网页「手动连接引擎」，输入如 `127.0.0.1:19000` 的本机地址，无需配对口令。成功后网页可优先检测该端口。不要填写 `localhost`、协议前缀、路径或查询参数。
- 仅在可信局域网内调试。主机可通过本机主控的网页面板开启配对，也可在启动时显式指定 `--allow-lan`。本机入口始终保留，局域网使用独立监听和随机口令。远端填写面板显示的 `IPv4:端口` 与配对口令。传输为明文，调试后及时关闭配对。
- `--listen 127.0.0.1` 限制为本机，并禁止通过面板或 `/v1/lan` 启用局域网，自动挂载设置保持不变。其他 `--listen` 值需同时给出 `--allow-lan`。参数筛选**本机网卡**，可指定网卡 IPv4 或网络地址加前缀长度。`0.0.0.0` 选择全部活跃非回环网卡。只有匹配的网卡启用配对监听，使用与回环相同的端口号。

例如，先预览仅在 `192.168.1.0/24` 网段内的本机网卡启用调试的配置。确认地址后，去掉 `--dry-run` 即可启动。

```sh
./SimMaster.Engine serve --allow-lan --listen 192.168.1.0/24 --dry-run
```

### 自动化运行

- `--idle-timeout-ms` 允许 1 到 86400000 毫秒。`--keep-alive` 关闭空闲退出。父进程可传 `--exit-on-stdin-eof` 并在完成后关闭子进程的标准输入。
- `--assets-dir DIR` 指向含 `manifest.json` 的完整资产目录。`--config-dir`、`--log-dir`、`--cache-dir` 分别指定配置、日志和缓存位置。独立包不含完整资产，浏览器可[按需同步](mcu-and-sensors-guide.md#离线使用与资产同步)。
- `--loopback-only` 限制所有监听使用回环，禁止开启局域网及自动挂载。`--no-auto-mount` 单独关闭自动挂载。测试或批处理用显式 `serve`，避免无终端无参被识别为双击。
- 仅普通独立启动读取 `engine.json` 并核对系统协议注册。指定 `--session-token`、`--port 0`、`--headless`（含 `--headless=new`）、`--mute-audio`、`--no-activate`、`--loopback-only`、`--ephemeral-sensors` 或 `--exit-on-stdin-eof` 时跳过这两项。`--session-token` 由桌面应用管理。
- 私有网页部署可用 `--allow-origin` 声明额外信任的 HTTP(S) 来源，填写协议、主机及必要端口，可重复指定。只添加受信任的站点。
- 网页唤起使用固定的 `simmaster-engine://launch`。协议启动不再打开网页。不要通过该 URI 传递配置、路径、命令、令牌或其他 URL。

## 三个无界面示例

准备同版本独立引擎、仓库内的 [scripts/engine-examples](../scripts/engine-examples/) 和完整 `assets/`。在仓库根目录使用 Node.js 22.18 或更高版本。无需安装前端依赖、启动网页或连接实体设备。将命令中的引擎路径改成自己的解压位置。

```sh
node scripts/engine-examples/run.mjs arena "/path/to/SimMaster.Engine"
node scripts/engine-examples/run.mjs hil "/path/to/SimMaster.Engine"
node scripts/engine-examples/run.mjs render "/path/to/SimMaster.Engine"
```

```powershell
node scripts/engine-examples/run.mjs hil "C:\SimMaster Engine\SimMaster.Engine.exe"
```

| 模式 | 输入和观察结果 |
| --- | --- |
| `arena` | 绑定平地场和轮腿步兵。外部程序把红 3 的生命值从 200 改为 199，另一条只读连接接收并核对新快照。此模式不推进物理。 |
| `hil` | 提交一辆远端车的碰撞位姿，在 QEMU 中运行出厂固件，由 MuJoCo 推进物理。核对仿真时钟、CAN 反馈和位姿，输出运行中的板卡数、在线电机数与物理步耗时。 |
| `render` | 提交一帧外部场景和相机，读取原生渲染器的 640 × 360 图像，写入 `frame.png`。需要支持原生渲染的显卡。 |

每轮单独启动一个回环临时端口，输出 JSON，结束后关闭连接和引擎。日志、缓存、配置和图像保留在输出的 `work` 目录，默认位于 `tmp/engine-example/` 下。可用 `--work-dir DIR` 更改父目录。`--assets-dir DIR` 覆盖默认的 `./assets`。开发构建可用 `--qemu-dir DIR` 或 `--render-path FILE` 指定已构建的运行时。

### 在源码树外运行

`arena` 和 `hil` 只需示例目录。`render` 另用一份纯数据编码器，Node.js 直接读取它，无需构建前端。在仓库根目录执行下列命令，将示例及编码器复制到全新目录。保留相对路径即可把该目录移到其他位置。

```sh
node --input-type=module -e "import {cpSync} from 'node:fs'; for (const file of ['scripts/engine-examples','web/src/render/RenderFrameEncoder.ts']) cpSync(file,'tmp/standalone-client/'+file,{recursive:true,force:false,errorOnExist:true})"
node tmp/standalone-client/scripts/engine-examples/run.mjs render "/path/to/SimMaster.Engine" --assets-dir "/path/to/assets"
```

## HTTP 和 WebSocket 调用顺序

外部程序可按 [client.mjs](../scripts/engine-examples/client.mjs) 接入。以 `127.0.0.1` 与实际端口为准。程序自行拉起时，读取标准输出中 `SimMaster.Engine listening on …` 一行的端口，核对 HTTP 和 WS 端口一致。所有端点都拒绝 URL 查询参数。

1. `GET /health` 检查 `ok`、`port`、`pid`、`protocolVersion=1`。自行拉起时核对进程号。健康检查不能代替会话认证。
2. 本机独立版调用 `POST /v1/session`，带请求头 `X-SimMaster-Client: 1`。响应含 `engineApiVersion=2`、`token` 与 `protocolRegistered`。远端使用本机主控提供的配对口令，无法请求本机会话。桌面版由应用传递私有凭据。
3. 打开 `ws://127.0.0.1:<端口>/ws`，依次提供 `simmaster` 和 `auth.<token>` 两个子协议。服务端回显 `simmaster`。发送 `engine.hello`，`payload` 内含相同的 `token`、唯一 `clientId`、客户端名称 `clientLabel`、客户端版本 `appVersion`、`clientKind: "browser"` 和 `protocolVersion: 1`。不要将凭据、握手内容或渲染票据写入 URL、日志或持久配置。
4. 按请求 `id` 匹配 `engine.welcome`。核对 `lease.isSelfActiveController`、`assetsLocal` 和 `capabilities`。主控才可改动场景或启停 HIL 和渲染。其他连接可以订阅状态。调用期间处理 `engine.error`、`control.rejected` 与断线。
5. 本机主控访问 `GET /v1/lan` 时带 `Authorization: Bearer <token>` 和 `X-SimMaster-Client: <assetSession>`。后者来自 `engine.welcome`。仅本机主控可读取 `pairingCode`。`POST /v1/lan` 以 JSON `{"enabled":true}` 或 `{"enabled":false}` 开关配对，关闭时撤销口令和远端连接。

控制消息为 JSON `{ "id": "2", "type": "sim.startArena", "payload": { "arenaId": "lab_flat", "profileId": "wheel_leg", "robotId": 3 } }`。请求和推送可能交错。只对有回执的调用等待对应的 `id`。

| 调用 | 结果 |
| --- | --- |
| `sim.startArena` | `engine.statePush` 返回场景初始快照。重新绑定会终止已有 HIL 并重置比赛状态。 |
| `sim.refereeSync` | 外部程序提交完整的裁判快照，其他连接收到 `engine.statePush`。发送方没有逐帧回执。 |
| `sim.remotePoses` / `sim.propSync` | 给 HIL 提交其他车的碰撞代理和场地道具数据。没有逐帧回执。 |
| `mcu.startHil` / `mcu.stopHil` | `mcu.hilStatus` 确认启停。运行时通过 `mcu.vt13` 发送操控并从 `mcu.hilPose` 取得位姿和遥测。 |
| `render.configure` | 请求带 `width`、`height` 与 `enabled`。`render.status` 的启动回执提供短期单次 `ticket`。以 `enabled: false` 停止。 |

[仿真示例](../scripts/engine-examples/simulation.mjs) 中的裁判决策由外部程序给出。原生引擎通过 HIL 运行物理。无 MCU 的直控仿真需要由调用方自行推进物理。`mcuTimeUs` 是模拟时间，`physicsStepMs` 是单次物理计算耗时。

[渲染示例](../scripts/engine-examples/render.mjs) 另开 `/render`，依次提供 `simmaster-render-v2` 和 `ticket.<ticket>` 两个子协议。先发 JSON-RPC `session.init`，随即发代次和相机序号一致的完整 SRF2。等待 `session.ready`、`surface.ready` 和匹配的 SMFB v2 像素帧。结束时发 `session.shutdown`，关闭渲染连接，再停止渲染进程。详见 [Render Protocol v2](../proto/render-v2.md)。
