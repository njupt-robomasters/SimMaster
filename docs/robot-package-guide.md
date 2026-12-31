# 机器人包制作、校验与导入指南

SimMaster 采用清单驱动的机器人描述体系，能力、关节、挂点、板卡与电机协议均由包内配置文件定义。制作新战车时建议以内置模板 [`assets/robots/wheel_leg/`](../assets/robots/wheel_leg/robot.json)（双板轮腿步兵）或 [`assets/robots/tunnel_sentry/`](../assets/robots/tunnel_sentry/robot.json)（单板过洞哨兵）为起点。

## 坐标系与目录约定

- **逻辑坐标系**：右手坐标系 **Z-up**，前向 `+X`，左向 `+Y`，向上 `+Z`，国际单位制（长度 `m`、角度 `rad`、角速度 `rad/s`、力矩 `N·m`）；仅 `mounts.*.localPose.rpyDeg` 使用角度制，`mounts.rearLed.localPosMm` 使用毫米。
- **标准包目录结构**：

```text
<profileId>/
├── robot.json                 # 必填，schemaVersion: 4（运动学、挂点、资源路径）
├── model/
│   ├── robot.glb              # 必填，glTF 2.0 二进制单缓冲视觉模型（含 base_link，<= 28 节点）
│   └── materials.json         # 必填，schemaVersion: 2（连杆关节绑定、材质组与可选 nir905）
├── physics/
│   ├── mujoco.xml             # 必填，独立 MJCF（含 base_link 与 root_free 自由关节）
│   └── collision/*.stl        # 必填，mujoco.xml 引用的米制凸包碰撞网格
├── ecu.json                   # 可选，schemaVersion: 2（真单片机板卡、总线与器件清单）
├── firmware/<boardId>.elf     # 可选，与 ecu.json 对应的出厂 ELF 固件
├── motors.json                # 可选，自定义/覆写电机参数库
└── supercaps.json             # 可选，自定义/覆写超级电容协议描述
```

`profileId` 须匹配 `^[A-Za-z0-9_-]{1,64}$`，且与目录名一致。包内全部相对路径使用 `/` 分隔，禁止绝对路径、`..` 与软链接。

## 两种导入方式

### 1. 网页与桌面端 `.zip` 拖拽热导入（零重启）

将完整战车目录打包为 `.zip`（支持顶层单目录 `<profileId>/robot.json` 或根级直放 `robot.json`），拖入「单人设置」或「战车与操控」面板。校验通过后，登录目标席位，在「战车与操控」的「当前战车」中选择导入的车型。

- 归档安全限制：最多 `256` 个文件，解压总大小上限 `128 MiB`。
- 校验器自动检查 `robot.json` Schema、MJCF 结构与执行器覆盖、STL 碰撞文件存在性、GLB 节点与材质表一致性以及可选 `ecu.json` 合法性；校验失败会按阶段给出精确报错。

### 2. 本地资产目录安装与资产管线打包

1. 将完整战车目录复制到 `assets/robots/<profileId>/`，或设置环境变量 `SIMMASTER_ASSETS_DIR`（本地引擎可传入 `--assets-dir <path>`）指向含 `robots/` 的自定义素材目录。
2. 如需生成面向网页分发的压缩资产与清单，执行：
   ```bash
   pnpm run assets:build
   ```
   管线使用 Meshopt（14-bit 位置量化）与 WebP 压缩大型 GLB，合并可选近红外标定文件，校验单文件 `≤ 25 MiB` 后更新 `assets/manifest.json`。已有 ZIP 包按 `robot.json` 声明的 `physicsPath`、`visualPath`、`materialsPath` 读取。
3. 联机协议 `0.13.0` 按席位同步车型 `profileId`。战队多人联调自定义战车时，请确保成员本地安装一致的 `profileId` 与同版本包文件；比赛进行中锁定车型，非比赛时段切车保留当前位置与朝向。

## 核心清单规范

### `robot.json`（`schemaVersion: 4`）

| 字段 | 要求与说明 |
| --- | --- |
| `schemaVersion` / `coordinateConvention` | 固定为 `4` 与 `"mujoco_z_up"` |
| `profileId` / `sortOrder` / `displayNameKey` | 唯一车型 ID；`sortOrder` 越小越靠前（缺省 `100`）；`displayNameKey` 可填 i18n 键或显示名 |
| `roles` / `capabilitySlots` | 适用兵种列表与能力槽（如 `Chassis`、`Gimbal`、`Launcher17mm`、`Armor`、`Camera`） |
| `visualPath` / `materialsPath` / `physicsPath` | 指向 GLB、材质表与 MJCF 的包内相对路径 |
| `standingPose` | `baseHeightM`、`wheelRadiusM`、`collisionRadiusM`、`collisionHeightM`、`bodyHeightM` 及初始 `jointAnglesRad` |
| `joints` | `gimbalYaw`、`gimbalPitch`（须声明 `minDeg`/`maxDeg`）与驱动轮关节及偏移 `offsetMj` |
| `directDrive` | 直控最大速度、加减速、小陀螺速率/加速度、跳跃初速、爬坡/越障能力与限功配置 |
| `syncJoints` | 1–64 个不重名同步关节，按网络传输顺序排列，均须存在于 `mujoco.xml` 且被 `materials.json` 的 `links` 覆盖 |
| `kinematics` | 至少 2 个 `wheelJoints`；`canStrafe`（全向平移开关）；`canJump`；可选 `selfCollision: false`；轮腿声明 `thighLengthM`/`calfLengthM`/`lowLengthM`/`middleLengthM`/`highLengthM`；折叠机构声明 `fold`（`smallYawJoint`、`pitchJoint`、`followerJoint` 与折展几何参数） |
| `transmissions` | 双轮五连杆按 `symmetric_five_bar` 声明左右 `wheelJoint`、可选 `tendon` 与 `[hip, knee]` 关节 |
| `mounts` | `armor`（ID `0..3` 按前/左/后/右挂于 `base_link`，含 `localPosMj` 与非零 `outwardNormalMj`）；`muzzle` 与 `fpv` 同挂 `gimbalPitch.link`；`tpv`、`rearLed`（可选）、`industrialCameras`、`lidars`（按数组顺序分配雷达源地址） |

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
- **可选 905 nm 近红外参数**：每个材质条目支持附加可选 `nir905` 对象（`rhoD`、`ks`、`sigmaS`、`alpha`、`gRetro`、`tGlass`），用于激光雷达反射率扩展。两种橡胶的 905 nm 反射率沿用橡胶默认值。可见光颜色不用于推算红外参数。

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

运行时由渲染层按 2027 `LI01` 规范自动驱动 `health_bar`（血量对称收缩、回血/复活绿条）与 `aux_led`（阵营色、4 Hz 增益白闪、8 Hz 无敌白闪、判罚/过热/断连黄亮及阵亡熄灭）。

## 可选电控清单（`ecu.json`）与自定义器件库

仅用于直控的机器人包可省略 `ecu.json`；需要运行真单片机固件时，在包根目录添加 `ecu.json`（`schemaVersion: 2`）并将出厂固件放在 `firmware/<boardId>.elf`：

- **可选 `firmwareControls`** 声明当前随包固件的操作说明。`vt13` 以遥控器控件为键，值含 `zh-CN` 和 `en-US`。`keyboard` 按显示顺序列出 `key` 与双语 `label`，仅用于单片机模式左下底栏。无声明时不推断车型或板型。
- **`boards`**：声明 1–32 块控制板。内置 `profile` 支持 `f407`（如 `C_BOARD`，默认 `168` MIPS）与 `h723`（如 `MC02`，默认 `45` MIPS），自研同芯板可自定义 `type` 并用可选 `mips` 覆写指令预算；通过 `imu` 声明挂载外设与零偏，通过 `serialBindings` 映射 `VT13`、`Referee` 及算法串口 `CDC1` / `CDC2`。
- **`canLinks` / `actuators`**：使用 `boardId.bus` 互联共享总线；执行器声明 `motorType`、`protocol`、`commandId`、`feedbackId`、`reduction`、`powerPort`（`chassis` / `gimbal` / `shooter`）及反馈相位。
- **`referee` / `superCap` / `launcher` / `transmissions`**：配置串口直连（`uart`）或 CAN 中继（`can_relay`）、超级电容型号、摩擦轮/拨盘几何参数以及五连杆传动映射。示波器从 `launcher` 读取左右摩擦轮和拨盘标识、`wheelRadiusM` 与 `shotsPerRev`。

### 自定义 `motors.json` 与 `supercaps.json`

包根放置 `motors.json` 或 `supercaps.json` 可按型号键覆写或新增器件描述（内置库位于 [`backend/engine/boards/motors.json`](../backend/engine/boards/motors.json) 与 [`supercaps.json`](../backend/engine/boards/supercaps.json)）：

- **内置电机型号**：`M3508`、`M2006`、`GM6020`（`DJI_CURRENT`，支持 `voltage` 电压控表）、`DM8009`、`DM4310`（`DM_MIT`）、`RMD-L-7025`（`RMD`）、`VESC`、`EL05`。
- **内置超电型号**：`birdfly_g474`。自定义超电支持标准/29 位扩展帧（`protocol.extended`）、`big`/`little` 字节序、使能位掩码、功率缩放与多路有符号 16 位反馈信号（`busVoltage`、`terminalVoltage`、`openCircuitVoltage`、`inputCurrent`、`outputCurrent`、`current`、`energy`、`buffer`、`targetPower`）。

## 上线前自检清单

1. 在「平地实验室」核对整车质量、重心、运动方向、关节限位与折叠姿态无穿模干涉。
2. 逐一核对 0–3 号装甲板位置与外法向，确认击打判定与血条/尾灯反馈准确。
3. 切换第一人称（`1`）确认图传无遮挡、炮口射向与准星一致；切换工业相机预览确认自瞄挂点视角清晰。
4. 若含 `ecu.json`，核对每块板的 ELF 路径、IMU 朝向、CAN ID、串口绑定及功率端口归属。
