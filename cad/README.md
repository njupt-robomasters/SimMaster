# CAD 源图纸、离线加工管线与标准 MJCF 道具 (`cad/`)

> **说明**：本目录保存官方赛场图纸与机器人离线加工管线（从 STEP 构建 `assets/` 内的 GLB、贴图、小地图与 MJCF 碰撞体），原始 `.stp`/`.step` 源文件位于本地 `cad/raw/` 与 `cad/patched/`（已 `.gitignore`，不入 Git），本目录不随发行包分发。有关版权与 **CC BY-NC-SA 4.0** 完整署名条款，请参见仓库根目录 [THIRD-PARTY-LICENSES.md](../THIRD-PARTY-LICENSES.md)。

---

## 1. 官方原版图纸来源与 SHA-256 校验表

- **官方发布页**：[RoboMaster 2027 官方开源赛场图纸（7V7 / 3V3 / 1V1 STEP）](https://bbs.robomaster.com/article/1970956?source=4)
- **本地原始图纸目录**：`cad/raw/`（已 `.gitignore`，不入 Git；统一存放 `RMUC2027_V1.0.0.stp`、`RMUL2027_3V3_V1.0.0.stp`、`RMUL2027_1V1_V1.0.0.stp`）

| 文件名 | 赛场 | 原始体积 | SHA-256 |
| :--- | :--- | ---: | :--- |
| `RMUC2027_V1.0.0.stp` | 7V7 超级对抗赛 | 623.17 MB | `a5ad3ede3b7674fc98f2e73b71717216383cb2b4b5dcdbe900c2038918bea8e0` |
| `RMUL2027_3V3_V1.0.0.stp` | 3V3 高校联盟赛 | 1.90 MB | `7d47c1b6a6a0253a732e46cb122bb84410b11d5134bcb5658104299db4a48ca4` |
| `RMUL2027_1V1_V1.0.0.stp` | 1V1 步兵对抗赛 | 1.06 MB | `954936e74885493836d73ba215e1c42efc3b6d40279478f5e5d626109e2cf6d1` |

---

## 2. 统一入口

使用 Python 3.12 或 3.13，在仓库根目录运行。外置工作树可传 `--step-dir` 指向主仓 `cad/raw/`。

```sh
python -m pip install -r cad/scripts/requirements.txt
python cad/scripts/build.py --arena all --steps 1,2,3
python cad/scripts/build.py --arena 1v1 --steps 1 --export-patched-step
python cad/scripts/build.py --arena lab_flat --steps 3
python cad/scripts/build.py --robot wheel_leg --robot-source <source-directory>
```

- `--arena` 支持 `7v7`、`3v3`、`1v1`、`lab_flat` 或 `all`。使用 `--assets-dir` 指定输出素材根目录，默认 `assets/`。
- `--export-patched-step` 额外写出可供 CAD 软件检视的修补图纸，默认落入本地 `cad/patched/` 和其 `props/` 子目录。使用 `--cad-dir` 可切换输出根目录。
- `--robot` 通过 `lib/robots.py` 导入 `wheel_leg` 或 `tunnel_sentry`。输入结构和投稿要求见[机器人包指南](../docs/robot-package-guide.md)。

## 3. 赛场加工步骤

1. `lib/step_import.py` 读取 STEP、去图层、构建 XCAF 场景，保护装甲、灯带、关节和外露件，剔除遮蔽紧固件。7V7 校验上表中的原始文件摘要。
2. `lib/occt_gltf.py` 使用 OCCT 剖分和 NURBS 解析法线。 `lib/arenas.py` 导出赛场与围网，`lib/environment.py` 从校验过的 ambientCG 素材生成共享 PBR 贴图，导出场馆和环境光。`lib/props.py` 修补结构、切分运动部件并导出 5 份 GLB 与 `assets/arenas/rmuc2027_7v7/physics/props.xml`。单跑第 2 步会自动完成内存导入。
3. `lib/derived.py` 生成小地图及四赛场碰撞模型。7V7 的 `mujoco.xml` 通过标准 `<include file="props.xml"/>` 引入道具。`lib/floor_print.py` 由 `field.glb` 生成 7V7 各层画线承载面 `floor-print.json` 及覆盖率和边缘距离图 `floor-print.png`。更新场地后用 `--arena 7v7 --steps 3` 同步重建。联赛小地图依赖第 2 步产生的分区数据，重建时使用 `--steps 2,3`。
4. STEP 产出原始 GLB 后，在仓库根目录运行 `pnpm run assets:build`，执行 Meshopt 量化和 WebP 纹理压缩。管线从 `assets/manifest.json` 读取赛场和场馆目录，在临时目录验证模型引用、大小与摘要后更新资产。独立 CAD 输出可运行 `node scripts/assets/build-assets.mjs --src <目录>`，管线将缺少根清单的导出目录叠加到已有资产。共享纹理位于 `textures/`，场馆位于 `environments/default_studio/`。

## 4. 坐标与关节

MJCF 使用米、弧度与右手 Z-up 坐标。GLB 的 `(X,Y,Z)` 对应 MJCF 的 `(X,-Z,Y)`。各 `group_N` 刚体名称绑定 GLB 动画组，前哨站两份安装位姿复用同一网格。基地下连杆与护甲的反向等角关节构成平行四边形，顶滑块和飞镖舱门沿局部轴平移。科技核心按父子层级复合八个转轴和升降滑轨。碰撞凸包内联于 MJCF，渲染器读取相同关节及 STEP 摘要，物理缓存同时跟踪两份 XML。
