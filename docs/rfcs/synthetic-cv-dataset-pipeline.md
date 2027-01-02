# 合成视觉数据集自动采集管线 (`synthetic-cv-dataset-pipeline.md`)

> **状态**：活跃未进提案（Active / Unshipped；`scripts/engine-examples/render.mjs` 已具备单帧无头取图原语，标注导出与域随机化归外部独立项目）  
> **原型目录**：无  
> **关联 Issue**：待立项  
> **前置依赖**：[Render Protocol v2](../../proto/render-v2.md) 与 [photoreal-ruler-and-isp-pipeline.md](photoreal-ruler-and-isp-pipeline.md) 标定闭环。  
> **定位**：外部独立数据集工作区的协作接口规划（面向 RoboMaster 自瞄/能量机关/视觉检测神经网络训练）。**摆车策略、域随机化、数据增强与标注格式转换均由外部独立项目负责**；SimMaster 仅在 `render` 本地 RPC（[Render Protocol v2](../../proto/render-v2.md)）中保留干净、稳定的场景驱动与按需只读真值原语，严禁在 SimMaster 主仓耦合数据集生成逻辑或污染实时对战热路径。

---

## 一、核心目标

利用本地高保真光追渲染器 **`render` / `render.exe` 的本地 RPC 通道**（及按需兼容 Three.js 离屏通道），在无头批处理或脚本驱动下，自动采样工业相机无损 RGB 图像并同步导出**零人工标注成本、亚毫米级精确的自动真值（Ground-Truth Annotations）**，一键生成可直接喂入自瞄神经网络训练的合成视觉数据集。

---

## 二、管线架构设计

1. **驱动与采集通道（基于 `render` RPC）**
   - 通过独立脚本（非主游戏运行时热路径）连接本地 `render` RPC，逐帧下发确定性场景状态 `RenderFrameState`（赛场、光照/曝光、机器人位姿与关节角、能量机关/前哨/基地状态、工业相机内参与外参）；
   - 按工业相机原生分辨率（如海康 `1440×1080`、RAW/PNG 无损，跳过艺术泛光与任何 3D 调试叠加）采集图像帧，同时支持低曝光（`1.0–4.0 ms`）与 ISP 噪点/运动模糊增强（衔接 [photoreal-ruler-and-isp-pipeline.md](photoreal-ruler-and-isp-pipeline.md)）。
2. **自动真值标注（Zero-Effort Ground Truth）**
   - **装甲板 4 角点（2D 像素坐标 + 可见性标志）与 6-DOF 精确位姿（`rvec` / `tvec`）**：由权威 MuJoCo/XML 装甲板刚体位姿经同一工业相机内参矩阵投影，并结合深度缓冲 / 光线遮挡测试自动剔除被墙体或自车遮挡的不可见装甲板；
   - **类别与数字贴纸标签**：精准输出阵营（红/蓝）、装甲板尺寸（小/大）、官方编号（`1/3/4/7/哨兵/前哨/基地`）以及能量机关扇叶 R 标 / 激活臂关键点；
   - **辅助真值通道（按需导出）**：16-bit 线性深度图、实例/语义分割掩码、相机外参与内参 JSON。
3. **域随机化（Domain Randomization）**
   - 批量采样不同赛场（7V7 / 3V3 / 1V1 / 平地）、不同场馆光照强度/色温、工业相机曝光（`ms`）与增益（`dB`）、机器人姿态/小陀螺相位/腿长/折展状态、远近距离与遮挡角度、运动拖影与传感器噪声。
4. **标准数据集导出格式**
   - 内置导出转换器直接输出 **YOLO-Pose（装甲板 4 关键点）/ YOLO-Det** 与 **COCO JSON**，附带 `dataset.yaml`、采样随机种子与 `manifest.json` 复现清单，支持训练/验证集按场景划分防数据泄漏。

---

## 三、工程边界与接入约束

- 独立于实时对战循环运行，严禁向主 HUD 或实时工业相机流写入标注叠加层（继续严守工业相机 `MAD = 0.000` 零污染红线）；
- 复用同一份 `assets/` 共享压缩资产与机器人/道具 XML 真源，确保合成数据与真实仿真几何误差 `< 1 mm`；
- 输出目录严格写入外部指定路径或 `tmp/`，绝不污染仓库 `assets/` 或发布包。
