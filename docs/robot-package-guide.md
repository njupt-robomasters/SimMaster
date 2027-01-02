# 机器人包制作、校验与导入指南

直控、观战和联机只需车体。制作新战车可从[轮腿步兵](../assets/robots/wheel_leg/robot.json)或[过洞哨兵](../assets/robots/tunnel_sentry/robot.json)开始，保留模型、物理文件和 `robot.json`。需要定制游戏直控或运行单片机固件时，再为自己的车加入 `local/`。向队友分享车体前请移除整个 `local/` 目录。

## 坐标系与目录约定

- **逻辑坐标系**：右手坐标系 **Z-up**，前向 `+X`，左向 `+Y`，向上 `+Z`，国际单位制（长度 `m`、角度 `rad`、角速度 `rad/s`、力矩 `N·m`）；仅 `mounts.*.localPose.rpyDeg` 使用角度制，`mounts.rearLed.localPosMm` 使用毫米。
- **标准包目录结构**：

```text
<profileId>/
├── robot.json                 # 必填，schemaVersion: 4（运动学、挂点、资源路径）
├── model/
│   ├── robot.glb              # 必填，glTF 2.0 二进制单缓冲视觉模型（含 base_link，<= 28 节点）
│   └── materials.json         # 必填，schemaVersion: 2（连杆关节绑定与材质组）
├── physics/
│   ├── mujoco.xml             # 必填，独立 MJCF（含 base_link 与 root_free 自由关节）
│   └── collision/*.stl        # 必填，mujoco.xml 引用的米制凸包碰撞网格
└── local/                     # 可选，本机直控脚本、电控和算法配置（严禁联机传输）
    ├── controller.js          # 可选，游戏直控脚本（缺失时回退 shared/controllers/default_body.js）
    ├── ecu.json               # 单片机扩展必填，schemaVersion: 2
    ├── firmware/*.elf         # 每块板声明的出厂固件
    └── drivers/*.js           # 可选，本机电机、超电、裁判中继及传动驱动
```

`profileId` 须匹配 `^[A-Za-z0-9_-]{1,64}$`，发布目录名与它一致。资源引用必须在移除 `local/` 后仍能解析。直控脚本、板卡、固件、电机库和算法配置只放在 `local/`。

ZIP 文件名和唯一一层外包装目录名可含中文与空格。以 `robot.json` 所在目录为根，内部资源相对路径只用 ASCII 字母、数字、`_`、`-`、`.` 与分隔符 `/`，总长最多 260 个字符，单段最多 128 个字符。各段不得以点开头或结尾，不得使用设备保留名。禁止绝对路径、`..`、软链接和大小写冲突。

可用的文件扩展名为 `.json`、`.xml`、`.glb`、`.webp`、`.png`、`.jpg`、`.hdr`、`.stl`、`.obj`、`.elf`、`.bin`、`.js`、`.svg`、`.txt`、`.md`。固件专用 `.elf` 只能放在 `local/firmware/`；直控脚本仅允许为 `local/controller.js`，设备驱动 `.js` 只放在 `local/drivers/`。

## 两种导入方式

### 1. 网页与桌面端 `.zip` 拖拽热导入（零重启）

把 `robot.json` 放在 ZIP 根部或唯一的顶层目录中，拖入「单人设置」或「战车」面板。校验通过后，车型加入当前页面的列表，刷新页面后需重新导入。

以观众身份进场，按 `P` 登录目标席位，在开赛前从「战车」的「当前战车」下拉框选车。比赛进行中和暂停时不能切车。若要覆盖正在驾驶的同 ID 车体，请先退出驾驶。纯车体不显示单片机和板卡操作。

- 归档最多 `256` 个条目，单文件不超过 `25 MiB`，解压总大小不超过 `128 MiB`。
- 先检查车体的清单、MJCF 与碰撞网格、关节、GLB 节点和材质表，再检查可选的 `local/controller.js` 及 `local/ecu.json` 与固件（两者可独立存在）。扩展不完整时会报错。仅需默认直控时，可移除整个 `local/` 后再导入。
- 完整 ZIP 留在本机。预览、直控和观战传给引擎的 ZIP 只含车体；启用本机单片机仿真后，仅将当前驾驶车型的车体与电控扩展交给所连接的引擎（始终排除 `local/controller.js`）。使用局域网引擎时，请选择信任的设备。

### 2. 本地资产目录安装与资产管线打包

1. 将要发布的车体复制到 `assets/robots/<profileId>/`。私有固件请保存在自用 ZIP 中。也可设置 `SIMMASTER_ASSETS_DIR` 或向引擎传入 `--assets-dir <path>`，指向含 `robots/` 的自定义目录。
2. 如需生成面向网页分发的压缩资产与清单，执行：
   ```bash
   pnpm run assets:build
   ```
   管线使用 Meshopt（14-bit 位置量化）与 WebP 压缩大型 GLB，校验单文件 `≤ 25 MiB` 后更新 `assets/manifest.json`（默认不注入未并入主链的 905 nm 标定字段）。已有 ZIP 包按 `robot.json` 声明的 `physicsPath`、`visualPath`、`materialsPath` 读取。
   每个车体独立生成 `robot_<profileId>`。存在 `local/` 时，额外生成 `robot-local:<profileId>`。网页和桌面发行包会包含这两类已登记资源，请勿把私有扩展放进待发布目录。
3. 联机协议按席位同步 `profileId` 及车体运动状态。各端各自安装同 ID、同版本车体，可使用不同的本机扩展。房间不传输 ZIP、直控脚本、ECU 或固件。比赛期间锁定车型，赛外切车保留位置和朝向。

## 核心清单规范

### `robot.json`（`schemaVersion: 4`）

| 字段 | 要求与说明 |
| --- | --- |
| `schemaVersion` / `coordinateConvention` | 固定为 `4` 与 `"mujoco_z_up"` |
| `profileId` / `sortOrder` / `displayNameKey` | 唯一车型 ID。内置车按 `sortOrder` 从小到大排列，省略的排在末尾。同序按 `profileId` 排列。`displayNameKey` 可填 i18n 键或显示名 |
| `roles` / `capabilitySlots` | 两个列表均须非空且各自无重复项。选择默认车时，优先选目标兵种在 `roles` 中排得靠前的内置车，同序按车型顺序。能力槽包括 `Chassis`、`Gimbal`、`Launcher17mm`、`Armor`、`Camera` 等 |
| `visualPath` / `materialsPath` / `physicsPath` | 指向 GLB、材质表与 MJCF 的包内相对路径 |
| `standingPose` | `baseHeightM`、`wheelRadiusM`、`collisionRadiusM`、`collisionHeightM`、`bodyHeightM` 及初始 `jointAnglesRad` |
| `joints` | `gimbalYaw` 与 `gimbalPitch` 均须填写三维偏移 `offsetMj`。俯仰关节另填 `minDeg`、`maxDeg` |
| `directDrive` | 直控最大速度、加减速、小陀螺速率/加速度、跳跃初速、爬坡/越障能力与限功配置 |
| `syncJoints` | 1–64 个不重名同步关节，按网络传输顺序排列，覆盖车轮、云台与传动驱动轴。均须存在于 `mujoco.xml` 且被 `materials.json` 的 `links` 覆盖 |
| `worldStabilizedJoints` | 可选。世界朝向稳定关节声明数组（支持 0 个、1 个或多个多级关节，如双 Yaw 哨兵、多云台），项内关节须存在于 `syncJoints`。联机同步按「世界朝向插值 − 实时预测父级朝向」逐级反算，缺省时兼容 `joints.gimbalYaw` |
| `kinematics` | 至少 2 个 `wheelJoints`；`canStrafe`（全向平移开关）；`canJump`；可选 `selfCollision: false`；轮腿声明 `thighLengthM`/`calfLengthM`/`lowLengthM`/`middleLengthM`/`highLengthM`；折叠机构声明 `fold`（`smallYawJoint`、`pitchJoint`、`followerJoint` 与折展几何参数） |
| `transmissions` | 双轮五连杆按 `symmetric_five_bar` 声明左右 `wheelJoint`、可选 `tendon` 与 `[hip, knee]` 关节 |
| `launcher` | 可选。只含两个正数，`wheelRadiusM` 为摩擦轮半径，`shotsPerRev` 为拨盘每转供弹数。直控和单片机仿真共用 |
| `mounts` | `armor` 的 ID `0..3` 按前、左、后、右挂于 `base_link`，含 `localPosMj` 与非零 `outwardNormalMj`。`muzzle` 与 `fpv` 同挂 `gimbalPitch.link`。另有 `tpv`、可选 `rearLed`、`industrialCameras`、`lidars` |

工业相机与雷达挂点只填写 `id`、`mountLink`、`localPose` 以及可选的 `fovDeg`、`nearPlaneM`。雷达源地址按数组顺序分配。算法配置保存在本机扩展中。

### `physics/mujoco.xml`（MJCF）

- 必须为自包含 `<mujoco>` 文档，禁止 `<include>`。
- 仅包含一个名为 `base_link` 的根体，其下挂载唯一的 `<freejoint name="root_free"/>`。
- 子关节仅使用 `hinge` 或 `slide`；`gimbalYaw`、`gimbalPitch`、`kinematics.wheelJoints` 以及 `fold` 驱动关节必须在 `<actuator>` 中具备对应执行器。
- 所有 `mounts.*.mountLink` 引用的连杆均须对应 `<body>` 名称；`<asset><mesh file="..."/>` 引用的碰撞 STL 须存在于包内对应相对路径。

### `model/robot.glb` 与 `model/materials.json`（`schemaVersion: 2`）

- **GLB**：符合 glTF 2.0 二进制规范，单内置 Buffer（不含外部 URI），支持 `EXT_meshopt_compression` 的虚拟解压缓冲。包含 `base_link` 节点且总节点数 `<= 28`。
- **`links`**：将可视化连杆名绑定到 `syncJoints` 中的关节、`axis` 旋转/平移轴、`scale`、`slide` 与 `rest`，必须覆盖 `syncJoints` 中的每一项。
- **`materials`**：须覆盖 GLB 中的全部材质名，记录所属 `partId` 与 `materialGroup`（支持 `plate`、`cnc`、`armor_body`、`motor`、`rubber`、`friction_rubber`、`sensor_body`、`led_housing`、`health_bar`、`aux_led`）。
- **加工面**：按单件区分。正反两面加工、通孔、沉孔或同轴台阶孔均归板材 `plate`。另有侧向钻孔、斜面加工等多向特征时归 `cnc`。外轮廓厚度、网格三角面数量不决定分组。
- **固定件**：底盘轮胎 `rubber` 为黑色橡胶，发射摩擦轮 `friction_rubber` 为白色橡胶。轮毂和驱动电机分别建组。电机 `motor`、裁判系统外壳 `armor_body`、成品传感器外壳 `sensor_body` 和灯条外壳 `led_housing` 固定黑色阳极氧化。尾部灯窗和血条各自独立分组。`plate` 与 `cnc` 使用固定的包内分组，Web 与原生端保持一致。
- **905 nm 近红外扩展说明**：生产默认 `materials.json` 不要求且不注入 `nir905` 字段；未来雷达 905 nm 反射率标定规范见 [mid360-905nm-calibration.md](rfcs/mid360-905nm-calibration.md)。

### 2027 点阵装甲（`mounts.armor`）

Web、D3D12、Vulkan 与 Metal 会按清单为每个挂点安装共享装甲模块。车包只需提供车体、安装支架、碰撞几何与挂点。请将装甲外壳、屏幕、车号贴图和侧灯从战车视觉模型中移除，给模块留出安装空间。`armor_body` 仍可用于其他裁判硬件外壳。

每个挂点在 `parentLink` 的局部 MJCF 坐标中定义。地面机器人按前、左、后、右声明四项，`id` 从 0 连续编号。`localPosMj` 是内凹屏前表面的中心，单位为米。`outwardNormalMj` 朝向来弹一侧，须为非零向量，法线与 Z 轴的锐角为 75°。以下为轮腿前装甲挂点。

```json
{
  "id": 0,
  "side": "front",
  "parentLink": "base_link",
  "localPosMj": [0.255848, 0.00002, -0.030718],
  "outwardNormalMj": [0.9659258, 0, 0.258819]
}
```

模块外宽 141 mm，正面投影总高 136 mm，斜面壳长 125 mm，屏面内凹 2.5 mm。有效检测区为居中的 111 × 96 mm 八边形，四角各切去 5 × 5 mm。显示图样由席位号 `1/3/4/7` 决定，阵亡、重要模块离线与复活读条期间熄灭。导入后从正面、斜前方和工业相机检查灯框是否完整，核对受击中心与 3D 定位标记。

### 可选尾部灯条（`mounts.rearLed`）

在 `robot.json` 配置 `mounts.rearLed` 可声明 2027 `LI01` 尾部灯条挂点（`localPosMm` 为主灯窗中心在 `mountLink` 局部坐标中的毫米位置，`tilt` 为外法线 `(-1, 0, tilt)` 的竖直分量比，`inverted` 控制倒装，`clearanceM` 为外偏间距）：

```json
{
  "rearLed": {
    "mountLink": "base_link",
    "localPosMm": [-208.572, 0.017, 68.691],
    "inverted": true,
    "tilt": 1,
    "clearanceM": 0
  }
}
```

共享后灯条 `robots/shared/rear-led.glb` 的 `localPose.xyz` 是灯窗中心，单位米，`rpyDeg` 按 ZYX 顺序组合旋转，局部 +X 指向外法线、+Y 沿灯条、+Z 向上。旧字段等价于 `xyz = localPosMm / 1000` 与 `rpyDeg = [0, -atan(tilt) * 180/π, 180]`。`inverted` 绕法线翻转 180°，`clearanceM` 沿外法线偏移。CAD 的根字段 `stripOriginalAtMounts` 默认开启，在装甲与灯条挂点包络内裁剪旧件。

运行时由渲染层按 2027 `LI01` 规范自动驱动 `health_bar`（血量对称收缩、回血/复活绿条）与 `aux_led`（阵营色、4 Hz 增益白闪、8 Hz 无敌白闪、判罚/过热/断连黄亮及阵亡熄灭）。

## 本机扩展与自定义器件库

参考[双板轮腿](../assets/robots/wheel_leg/local/ecu.json)或[单板哨兵](../assets/robots/tunnel_sentry/local/ecu.json)的 `local/ecu.json`。控制板通过 `mountLink` 绑定车体 MJCF 中的连杆。`boardId` 格式与 `profileId` 相同，忽略大小写后不得重复。

每块板的 `firmwarePath` 均从车体根目录算起，例如 `"local/firmware/gimbal.elf"`。文件名最长 128 个 ASCII 字符，以字母、数字、下划线或连字符开头，后续还可含点，以 `.elf` 结尾。出厂镜像须为可装入对应板卡 Flash 的小端 ARM ELF32。`local/firmware/` 只放声明的镜像。工业相机、雷达的挂点与位姿始终保留在车体，算法专用配置可随本机扩展存放。

- **可选 `firmwareControls`** 声明当前随包固件的操作说明。`vt13` 以遥控器控件为键，值含 `zh-CN` 和 `en-US`。`keyboard` 按显示顺序列出 `key` 与双语 `label`，仅用于单片机模式左下底栏。无声明时不推断车型或板型。
- 每车声明 1–32 块 `boards`。每板必填整数 `clockMHz`（1–1000），轮腿的 `gimbal` 和 `chassis` 采用 168 MHz，过洞车采用 520 MHz。`f407` 和 `h723` 默认均为 96 MIPS，可按板用 `mips` 覆写。`imu` 声明偏置，`serialBindings` 绑定 VT13、裁判与 CDC。
- `canLinks` 连接板卡总线。`actuators` 通过 `boardId`、`canBus`、`powerPort`、减速比及反馈相位绑定硬件。`driver` 指向相对本车的 `local/drivers/*.js` 或相对机器人目录的 `shared/drivers/*.js`，例如 `shared/drivers/dji_m3508.js`。`params` 按实例覆写脚本导出的 `parameters`，电机地址用 `params.id`。大疆控制协议和器件固有量内置于驱动。
- `referee` 支持串口和 CAN 中继。中继由 `onRefereeTx(bytes)` 切帧、`onCanRx(frame)` 还原字节。`superCap` 绑定 `shared/drivers/birdfly_supercap.js`，CAN 地址由脚本定义。
- `launcher` 中的 `left`、`right`、`feeder` 分别引用三个不同的 `actuators[].name`。有此映射时，`robot.json` 必须有 `launcher` 几何参数。
- `transmissions` 的 `name`、`mirror` 与有序 `joints` 对应车体。`inputs` 逐个匹配执行器的 `transmissionInput`。轮腿使用 `shared/drivers/five_bar.js` 输出轴角与雅可比，C++ 计算广义力。

### 游戏直控脚本（`local/controller.js`）

`local/controller.js` 封装本车在游戏直控模式下的运动学与动作逻辑，可独立于 `local/ecu.json` 存在，严格留在本机前端物理 Worker 运行，严禁经联机传输或上传至 C++ Engine。

- **导出接口**：
  - `export const actions`（可选）：声明动态扩展动作元数据数组（`id`、`label`、`kind: 'momentary' | 'trigger' | 'toggle'`、`defaultKey`，可选 `mobileIcon`、`activeLabel`、`group`、`initialActive`）。输入适配、桌面改键与手机触控按当前车型自动渲染，用户改键按 `(profileId, actionId)` 持久化，与单片机 `VT13` 解耦。
  - `export function create(ctx)`：接收车型参数与物理核心暴露的构型无关受控原语（`setCtrl`、受限功底盘驱动辅助、带碰撞保护的关节投影、接地起跳脉冲等），返回每物理子步调用的控制实例。裁判能源 `ChassisEnergy2027` 与接触约束由核心强制执行、不可绕过。
- **共享模块与纯车体回退**：可通过 `shared/controllers/*.js`（位于 `assets/robots/shared/controllers/`）复用全向/差速底盘、世界云台跟踪、轮腿平衡/腿高/跳跃、双 Yaw 折叠等标准模块；纯车体包省略 `local/controller.js` 时自动回退至 `shared/controllers/default_body.js`。
- **方案 C 沙箱隔离**：在物理 Worker 原生 V8 受限沙箱中全速运行，加载前遮蔽 `fetch`、`WebSocket`、`IndexedDB`、`importScripts` 等全局宿主能力，纯标准 ES 数值接口不依赖浏览器 API（预留无缝切换 QuickJS-WASM 的单一加载器边界）；主线程配备单帧超时看门狗防死循环并支持安全重建 Worker。

### 设备驱动

QuickJS-NG 按绑定创建独立实例。脚本导出 `create(params, mirror)`，可选导出 `parameters` 指定可覆写值。每个设备接收所属总线的完整报文，按自身协议判断 ID 和帧类型。电机实现 `onCanRx`、`effort` 和 `feedback`，报告 `spec` 中的电流、力矩和电气特性。C++ 统一解算母线电压、电容储能与内阻、限功及供电状态。参见[共享驱动](../assets/robots/shared/drivers/)和[本机中继](../assets/robots/tunnel_sentry/local/drivers/referee_can_relay.js)。

## 上线前自检清单

1. 在「平地实验室」核对整车质量、重心、运动方向、关节限位与折叠姿态无穿模干涉。
2. 逐一核对 0–3 号装甲板位置与外法向，确认击打判定与血条/尾灯反馈准确。
3. 切换第一人称（`1`）确认图传无遮挡、炮口射向与准星一致；切换工业相机预览确认自瞄挂点视角清晰。
4. 先导入无 `local/` 的 ZIP，确认可回退默认直控并查看相机和雷达挂点。再导入含 `local/controller.js` 或单片机扩展的完整 ZIP，核对自定义直控动作、改键以及每块板的 ELF 路径、IMU 朝向、CAN ID、串口绑定及功率端口。
