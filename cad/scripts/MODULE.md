# cad/scripts

离线 Python + OCCT CAD 加工管线，从官方 2027 STEP 图纸与机器人源模型生成 `assets/` 所需的 GLB、小地图、地板丝印、点阵装甲与 MJCF 碰撞体（不随发行包分发）。

## 关键入口
- `build.py`：统一 CLI 入口，支持 `--arena <7v7|3v3|1v1|lab_flat|all> --steps 1,2,3`、`--venues`、`--screens`、`--flags`、`--robot <profileId>`、`--export-patched-step`、`--include-local`。
- **赛场与道具导出 (`lib/`)**：`step_import.py`（XCAF 读图与校验）、`occt_gltf.py`（NURBS 解析法线剖分）、`gltf_mesh.py`、`arenas.py`（赛场与围网）、`props.py` & `tech_core.py`（五大道具 GLB 与 `props.xml`）、`derived.py`（小地图与四赛场 `mujoco.xml` 实心碰撞体）、`floor_print.py`（无损 `floor-print.png` SDF 图集）。
- **春茧场馆导出 (`lib/`)**：`spring_cocoon.py`、`environment.py`、`venue_{layout,bowl,overhead,sideline,radar,screens,displays,flags,art,print,mesh}.py`，按相机层与 `cad/venue/screens.json` 合批导出 `shenzhen_bay_sports_center_gymnasium`。
- **战车与 2027 装甲 (`lib/`)**：`armor.py`（从基地提取 `robots/shared/armor-module.glb`、`armor-matrix.png` 及 `web/src/sim/combat/armorMounts.json`）、`robots.py`、`robot_assembly.py`、`robot_parts.py`（按加工面分 `plate`/`cnc`）、`robot_hardware.py`（黑胶/白胶/阳极件识别）、`robot_models.py`、`robot_cables.py`、`robot_layers.py`、`robot_meshopt.mjs`。

## 契约与不变量
- MJCF 使用右手 Z-up（米/弧度），GLB `(X, Y, Z)` 对应 MJCF `(X, -Z, Y)`；**迁移前现状**：当前导出赛场仍为中心原点且 `Red = +X`，`#112` 全栈迁移时须在此管线统一切换为红方左下角 `(0, 0, 0)`。
- 严禁对已有 GLB 暴力减面，严禁私抬 7V7 250/260 mm 矮洞顶板；全向轮/麦轮保留独立滚子碰撞体。
- 独立车体导出默认省略 `local/`，仅 `--include-local` 附带本机扩展；产物经 `node scripts/assets/build-assets.mjs` 压缩校验后发布。

## 依赖与测试
- **环境**：Python 3.12/3.13 + `requirements.txt`（OCCT/Pillow/NumPy），原始 `.stp` 放本地 `.gitignore` 目录 `cad/raw/`。
- **测试**：`python -m unittest discover -s cad/scripts/tests`（`test_armor.py`、`test_robot_layers.py`、`test_robot_parts.py`）。详见 [cad/README.md](../README.md)。
