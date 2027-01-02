# CAD 源图纸、离线加工管线与标准 MJCF 道具 (`cad/`)

> **说明**：本目录保存官方赛场图纸与机器人离线加工管线（从 STEP 构建 `assets/` 内的 GLB、贴图、小地图与 MJCF 碰撞体），原始 `.stp`/`.step` 源文件位于本地 `cad/raw/` 与 `cad/patched/`（已 `.gitignore`，不入 Git），本目录不随发行包分发。有关版权与 **CC BY-NC-SA 4.0** 完整署名条款，请参见仓库根目录 [THIRD-PARTY-LICENSES.md](../THIRD-PARTY-LICENSES.md)。

---

## 1. 官方原版图纸来源与 SHA-256 校验表

- **官方发布页**：[RoboMaster 2027 官方开源赛场图纸（7V7 / 3V3 / 1V1 STEP）](https://bbs.robomaster.com/article/1970956?source=4)
- **本地原始图纸目录**：`cad/raw/`（已 `.gitignore`，不入 Git；统一存放 `RMUC2027_V1.1.0.stp`、`RMUL2027_3V3_V1.0.0.stp`、`RMUL2027_1V1_V1.0.0.stp`）

| 文件名 | 赛场 | 原始体积 | SHA-256 |
| :--- | :--- | ---: | :--- |
| `RMUC2027_V1.1.0.stp` | 7V7 超级对抗赛 | 474.11 MiB | `c41256f923d4f9e4abd72b41892f5a75a8a5c6e9533e7e9a33cade7ea45ad352` |
| `RMUL2027_3V3_V1.0.0.stp` | 3V3 高校联盟赛 | 1.90 MB | `7d47c1b6a6a0253a732e46cb122bb84410b11d5134bcb5658104299db4a48ca4` |
| `RMUL2027_1V1_V1.0.0.stp` | 1V1 步兵对抗赛 | 1.06 MB | `954936e74885493836d73ba215e1c42efc3b6d40279478f5e5d626109e2cf6d1` |

---

## 2. 统一入口

春茧体育馆（Spring Cocoon Gymnasium）位于深圳湾体育中心，正式英文名为 Shenzhen Bay Sports Center Gymnasium。目录及场馆 ID 为 `shenzhen_bay_sports_center_gymnasium`。简易演播厅（Basic Studio）使用 `basic_studio`。无体育馆和实验场使用春茧的 HDR 探针。

使用 Python 3.12 或 3.13，在仓库根目录运行。外置工作树可传 `--step-dir` 指向主仓 `cad/raw/`。

```sh
python -m pip install -r cad/scripts/requirements.txt
python cad/scripts/build.py --arena all --steps 1,2,3
python cad/scripts/build.py --arena 1v1 --steps 1 --export-patched-step
python cad/scripts/build.py --arena lab_flat --steps 3
python cad/scripts/build.py --venues --assets-dir tmp/venues/assets
node scripts/assets/build-assets.mjs --src tmp/venues/assets
python cad/scripts/build.py --robot wheel_leg --robot-source <source-directory>
```

- `--arena` 支持 `7v7`、`3v3`、`1v1`、`lab_flat` 或 `all`。使用 `--assets-dir` 指定输出素材根目录，默认 `assets/`。
- `--venues` 可独立重建两座场馆。简易演播厅使用现有赛场公共贴图的副本。春茧由 `lib/spring_cocoon.py` 组织看台、场边、吊装与程序化图集，各层在 glTF 内按材质合批。两馆各自保存一份对齐 5×3 顶灯阵的 HDR。
- 春茧离线源位于 [venue](venue/)，随库提供文字和品牌蒙版、模拟器六机位静帧、[屏幕布局](venue/screens.json)。赛季、旗组、灯光和安装尺寸集中在 [venue_layout.py](scripts/lib/venue_layout.py)。雷达基座及出入口见 2027 超级对抗赛规则手册 V1.1.0 §4.2.5 图 4-18、4-19，未标注的梯级尺寸按图估算。
- `--export-patched-step` 额外写出可供 CAD 软件检视的修补图纸，默认落入本地 `cad/patched/` 和其 `props/` 子目录。使用 `--cad-dir` 可切换输出根目录。
- `--robot` 通过 `lib/robots.py` 按 `assets/robots/<profileId>/robot.json` 导入模型。输入结构和投稿要求见[机器人包指南](../docs/robot-package-guide.md)。
- 指定 `--assets-dir tmp/robot-export/assets` 可导出独立车体，默认省略 `local/`。需要本机扩展时加 `--include-local`，复制电控清单、声明的 ELF、器件库与已登记的算法资源。请使用不含旧扩展的输出目录。原地重建模型保留原有扩展。

### 春茧换图与重建

以下命令在根目录运行。使用 Python 3.12/3.13 的独立环境并安装上列 requirements，Web 依赖用项目的 setup web 准备。换图和两馆重建使用库内素材。完整 7V7 另需表中 STEP，复制共享贴图可直接离线生成。日常换图使用空的临时输出，再由资产脚本校验后发布到工作树。

```powershell
python cad/scripts/build.py --screens cad/venue/screens.json --assets-dir tmp/screens/assets
node scripts/assets/build-assets.mjs --src tmp/screens/assets
python cad/scripts/build.py --flags --assets-dir tmp/flags/assets
node scripts/assets/build-assets.mjs --src tmp/flags/assets
python cad/scripts/build.py --venues --assets-dir tmp/venues/assets
node scripts/assets/build-assets.mjs --src tmp/venues/assets
New-Item -ItemType Directory -Force tmp/full/assets/arenas | Out-Null
Copy-Item -Recurse assets/arenas/shared tmp/full/assets/arenas
python cad/scripts/build.py --arena 7v7 --steps 1,2,3 --step-dir cad/raw --assets-dir tmp/full/assets
node scripts/assets/build-assets.mjs --src tmp/full/assets
node --test scripts/__tests__/asset-layout.test.mjs
```

从导播台看向旗帜，左红右蓝。坐标用模型局部 Y 向上，视线沿 +Z。屏幕左上角为 UV 原点。每路内容在模型中只占一张 WebP，独立亮度是线性白点倍数，边框独立于图源。`--screens` 读取输出目录已有模型，缺少时以仓库压缩模型为底本。仅更新图源时保留整个 GLB，改接线或亮度时只改 GLB 的 JSON。场馆资产清单重新生成后重启客户端加载。

| 点位 | 方向或位置 | 默认源和像素 | 适配与白点 |
| --- | --- | --- | --- |
| main-front / left / back / right | 斗屏朝 −Z / +X / +Z / −X | finals 1536×800 | contain 2.45 |
| end-left / end-right | 两端墙面 | red-monitor / blue-monitor 1152×576 | cover 2.25 |
| upper-ring | 上环四次重复 | ring 1024×134 | contain 1.54 |
| underside | 底屏 | seal 1024×1024 | contain 1.18 |
| balcony | 环廊分段 | concourse 1024×128 | cover 1.42 |

例如把一张 `team.png` 放在布局文件旁边，将 `sources.red-monitor.image` 改为 `"team.png"` 即可换左屏。单独替换斗屏背面时，在 `sources` 增加 `"replay": {"image":"team.png","size":[1536,800],"fit":"contain"}`，把 `screens.main-back.source` 设为 `"replay"`。contain 等比留边，cover 居中裁满，image 为空时用 design 生成。`screen-*.webp` 是自动清理的输出名。`cameras.webp` 的六格来自模拟器 7V7 能量机关、基地和前哨站的静帧。

后续实时导播按材质 `extras.screen` 定位，按 `extras.source` 共享最新一帧，生产端排除屏幕图层，主副摄和反射共用读槽。切馆时解绑和释放采集资源，缺帧使用静态图源。采集、编码和控制台独立开发。

旗组更换已有题字可直接调整 `FLAGS` 并用 `--flags` 出图。新增字形、标记或年份时，先运行 `python cad/scripts/build.py --brand-dir "<品牌视觉>/Logo图" --bake-lettering "C:/Windows/Fonts/msyhbd.ttc"`。Logo图内使用 gray_1、gray_2、gray_4 PNG 的透明通道，另读取同级 `字体/演示新手书.otf` 和 `赛徽/高校系列赛 白.png`。更新产生的 `lettering.png` 后重建所需资产。换赛季影响多张图集，运行两馆重建。旗组依据搭建视频中的历届冠军，金旗使用 R 标桂冠。蓝旗「志存高远」第二字按语义补全，部分题字与口号配对待核。

### 机器人零件分组

从 STEP、DAE 或 MSH 导入时，默认按 `mounts.armor` 与 `mounts.rearLed` 在各自连杆的局部坐标系内裁剪旧件。裁剪仅移除三个顶点均在包络内的三角面，跨边界的支架面保留。需要保留原几何时，在 `robot.json` 根设置 `"stripOriginalAtMounts": false`。运行时从 `assets/robots/shared/` 挂载标准装甲与 LI01 后灯条。

有源图时，STEP、DAE 和 MSH 导入共用 `lib/robot_parts.py`，先按共享边拆件，再按加工方向归组。两个封闭实心件只共用一条边时分别判定，重叠面和未封闭碎片保留在原件内。STEP 可用文件名显式标注成品件。仅有量化 Meshopt GLB 时，安装上述 Python 依赖和仓库的 Web 依赖后，在根目录运行以下命令。输入为含 `robot.json` 和 MJCF 的完整机器人目录。

```sh
python -m unittest discover -s cad/scripts/tests
python -m cad.scripts.lib.robot_models assets/robots/wheel_leg \
  --output tmp/robot-parts/wheel_leg/model --report tmp/robot-parts/wheel_leg/parts.json --verify
python -m cad.scripts.lib.robot_models assets/robots/tunnel_sentry \
  --output tmp/robot-parts/tunnel_sentry/model --report tmp/robot-parts/tunnel_sentry/parts.json --verify
```

- 加工仅涉及一对相对面，含同轴台阶孔、沉孔和盲孔，归 `plate`。侧孔、侧向槽、多面加工件和可辨认的车削五金归 `cnc`。导轨侧槽和轮座横槽按侧向加工判定。控制板上的插座跟随控制板。
- `lib/robot_hardware.py` 按毫米级外形、挂点和同连杆装配关系识别成品。电机、裁判硬件、后灯外壳和传感器壳固定黑色阳极。装甲模块按挂点法线和受击面坐标包围内部组件，支架和背板独立判定。轮胎与麦轮胶辊为黑色 `rubber`，轴销独立。发射机构中相邻且各有驱动的两只直径 60 mm 胶轮为白色 `friction_rubber`。
- 报告按连杆列出原区段、首个三角面编号、中心和包围盒尺寸（MJCF 局部毫米）、分组及判据。已简化的网格可能缺失细孔或将接触件合并，新增设备应结合图纸复核报告。
- `--output` 只写模型和材质表。同连杆同材质共用一个图元，`extras.cadTriangleOffsets` 保存合并前的区段边界。`--verify` 重读导出文件，逐面核对顶点、绕序、法线、UV、灯窗和壳体，并比对节点、关节绑定及内嵌纹理。替换正式资产后按下文更新清单。

### 图传尾线

哨兵 VT03/VT13 图传的两根视觉尾线依据现有出线孔与接头的实测中心线重建。参数文件使用连杆局部毫米坐标。直径 3.5 mm，两端各向机身和接头内伸入 1.5 mm 和 0.8 mm。每根线由 24 段圆柱和端盖组成，共增加 192 个三角面，与图传共用 `armor_body`，不加入 MJCF。

```sh
python -m cad.scripts.lib.robot_cables assets/robots/tunnel_sentry \
  --spec cad/robots/tunnel_sentry/transmitter-cables.json --output tmp/robot-cables/model
```

工具要求同连杆上的图传机身和双接头与线端匹配，写出后逐面核对原网格及新增线缆。再次运行会验证已存在的两根线，避免重复添加。

## 3. 赛场加工步骤

1. `lib/step_import.py` 读取 STEP、去图层、构建 XCAF 场景，保护装甲、灯带、关节和外露件，剔除遮蔽紧固件。7V7 校验上表中的原始文件摘要。
2. `lib/occt_gltf.py` 使用 OCCT 剖分和 NURBS 解析法线。 `lib/arenas.py` 导出赛场与围网，`lib/environment.py` 从校验过的 ambientCG 素材生成共享 PBR 贴图，导出场馆和环境光。`lib/props.py` 修补结构、切分运动部件并导出 5 份 GLB 与 `assets/arenas/rmuc2027_7v7/physics/props.xml`。单跑第 2 步会自动完成内存导入。
3. `lib/derived.py` 生成小地图及四赛场碰撞模型。7V7 的 `mujoco.xml` 通过标准 `<include file="props.xml"/>` 引入道具。`lib/floor_print.py` 由 `field.glb` 生成 7V7 各层画线承载面 `floor-print.json` 及覆盖率和边缘距离图 `floor-print.png`。更新场地后用 `--arena 7v7 --steps 3` 同步重建。联赛小地图依赖第 2 步产生的分区数据，重建时使用 `--steps 2,3`。
4. STEP 产出原始 GLB 后，在仓库根目录运行 `pnpm run assets:build`，执行 Meshopt 和 WebP 压缩。管线从 `assets/manifest.json` 读取赛场目录，从 `scripts/assets/asset-pipeline.config.json` 读取场馆目录，在临时目录验证模型引用、大小与摘要后更新资产。独立 CAD 输出可运行 `node scripts/assets/build-assets.mjs --src <目录>`，管线将缺少根清单的导出目录叠加到已有资产。赛场共享纹理位于 `arenas/shared/`，场馆模型与纹理位于各自的 `environments/<id>/`。

7V7 V1.1.0 在 XCAF 中展开为 496 个节点、30 种颜色和 10 个道具定义。红蓝宽台阶分别挂于公路与根节点。两种台阶的涵道和防护网参与显示，碰撞采用覆盖整段的连续行车平面。堡垒五处外围角标由六片丝印组成，导出时将跨坡脊的角标镜像到靠近基地的一角。基地护盾的浮雕高约 4.82 mm，烘焙时与其下方 PVC 配对。

`lib/armor.py` 从基地的 2027 装甲实体提取机器人共享外观，按制作规范图 3-16 补齐上部紧固件。`scripts/assets/armor-2027.json` 定义六幅图样与灯框。`web/src/sim/combat/armorMounts.json` 保存两座基地的世界位姿与前哨转子零位的局部位姿。导出时用 STEP 实测面核对光窗宽高和中心。完整重建可运行以下命令。

```sh
python cad/scripts/build.py --arena 7v7 --steps 1,2,3 --step-dir cad/raw --export-patched-step
pnpm run assets:build
```

## 4. 坐标与关节

MJCF 使用米、弧度与右手 Z-up 坐标。GLB 的 `(X,Y,Z)` 对应 MJCF 的 `(X,-Z,Y)`。各 `group_N` 刚体名称绑定 GLB 动画组，前哨站两份安装位姿复用同一网格。基地下连杆与护甲的反向等角关节构成平行四边形，顶滑块和飞镖舱门沿局部轴平移。科技核心按父子层级复合八个转轴和升降滑轨。碰撞凸包内联于 MJCF，渲染器读取相同关节及 STEP 摘要，物理缓存同时跟踪两份 XML。
