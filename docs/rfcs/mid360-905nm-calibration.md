# Livox MID-360 905 nm 近红外反射率模拟与实测标定方案

> **状态**：活跃未进提案（Active / Unshipped Prototype）  
> **原型目录**：`experiments/calibration/mid360-905nm/`  
> **关联 Issue**：`#132`  
> **前置依赖**：真实 RMUC 赛场实拍与真机 Livox MID-360 多角度（`0° / 30° / 60°`）实测点云采样完毕后立项并入生产管线。

---

## 1. 背景、现状与原型文件清单

当前生产 C++ 雷达射线模块（`backend/engine/sensors/scanner.cpp`）基于命中几何 `geom_rgba` 简单加权输出强度（外部 `SMLD` 输入缺省兜底 `100`），尚未接入 905 nm 近红外材质参数与 `floor-nir905.png` 俯视查表。为了不污染生产源码树与默认 `assets/manifest.json` / `materials.json`，已完成的 905 nm 前向光学原型与 11 组 RMUC 默认材质预设独立存放在 `experiments/calibration/mid360-905nm/`：

| 组件 | 路径 | 职责 |
| --- | --- | --- |
| 905 nm 反射率物理模型 | `experiments/calibration/mid360-905nm/Mid360ReflectivityModel.ts` | 对齐 Livox MID-360 `0..255` 强度语义、SDK2 `tag` 位域编解码、确定性 PRNG、透明亚克力菲涅耳多回波、SNR 丢点与高斯噪声 |
| 参数校验与实测拟合工具 | `experiments/calibration/mid360-905nm/Mid360CalibrationUtils.ts` | `validateNir905Params()`、`mergeCalibrationOverrides()`、`fitMaterialFromRealScans()` |
| 光学纯计算层与 11 组预设 | `experiments/calibration/mid360-905nm/mid360/optics.ts` | 11 组 RMUC 默认 905 nm 材质预设与纯光学函数（与 JSON 预设 1:1 同步） |
| 物理与标定验证用例 | `experiments/calibration/mid360-905nm/__tests__/Mid360ReflectivityModel.test.ts`、`mid360/__tests__/optics.test.ts` | 可复现性、双波段分离（`0..150` vs `151..255`）、近距饱和、掠射丢点、双回波标签、拟合与预设一致性测试 |
| 声明式 905 nm 默认材质表 | `experiments/calibration/mid360-905nm/nir905-materials.json` | 全部 11 组 RMUC 材质参数与 `materialGroupDefaults` 映射 |
| 资产管线按需注入钩子 | `scripts/assets/build-assets.mjs` | **默认生产构建不注入**；仅显式传入 `--nir-calibration <path>` 时校验并注入 `materials.json` 与 `assets/manifest.json` |

---

## 2. 三层 905 nm 光学前向模型

### 2.1 对齐 Livox MID-360 官方标定语义（`uint8` `0..255`）

- **`0 ~ 150`**：905 nm 波段 `0% ~ 100%` 漫反射 + 同轴镜面高光（非逆反射材质在标称测距 $R \ge 0.8\text{ m}$ 严格夹限 `[0, 150]`）：
  - 哑光黑碳纤 / 黑阳极氧化铝 / 橡胶 / 哑光黑 PC：`15–30`
  - 深灰混凝土 / 赛场深灰 PVC 胶皮：`35–55`
  - 浅灰高地 / 浅色漆面 / 白色引导标线：`95–140`
- **`151 ~ 255`**：逆反射材质（3M 反光贴、反光柱），在 $45^\circ$ 斜入射下仍稳定返回 `180–255`。
- **关键物理区分**：视觉 RGB 亮度 $\neq$ 905 nm 近红外反射率；部分肉眼较暗的塑料/染料在 905 nm 下反射率可达 `40%–60%`，而亚克力/聚碳酸酯围栏以透射为主，仅在正对或大掠射角产生弱回波与穿透双回波。

### 2.2 6 参数物理公式（外加可选折射率 `ior`，默认 `1.52`）

```json
{
  "rho_d": 0.31,
  "k_s": 5,
  "sigma_s": 0.1,
  "alpha": 0.8,
  "g_retro": 0,
  "t_glass": 0
}
```

1. **改良朗伯漫反射 + 镜面高光（`g_retro = 0`）**：
   $$I_d = 150 \cdot \rho_d \cdot \cos^{\alpha}\theta, \qquad I_s = k_s \cdot \exp\!\left(-\frac{(1 - \cos\theta)^2}{2\sigma_s^2}\right)$$
2. **逆反射项（`g_retro > 0`）**：
   $$I_{\text{retro}} = 150 + 105 \cdot g_{\text{retro}} \cdot \cos^{0.4}\theta$$
3. **传感器非理想效应**：
   - **近距饱和（$R < 0.8\text{ m}$）**：接收器饱和使回波平滑上抬并截断至 `255`；
   - **低信噪比掉点与噪声**：远距 + 低反射 + 掠射角（$\cos\theta \to 0$）使信噪比低于阈值时按概率丢点（`{ hit: false, intensity: 0, dropped: true }`），有效点叠加距离/反射率相关高斯噪声（$\sigma \in [2, 6]$）；
   - **透明亚克力围栏（`t_glass > 0`）**：按 Schlick Fresnel + 同轴法向反射在弱回波（`10–35`）与透射后方背景之间概率采样，`dual` 模式下按 Livox SDK2 `tag` 位域（`bits 5..4` 回波序号、`bits 3..2` 空间置信度、`bits 1..0` 强度置信度）同时输出两路回波。

---

## 3. 未来落地架构路线对比

| 路线 | 实现方式 | 优势 | 局限与补齐手段 |
| --- | --- | --- | --- |
| **路线 A：CPU 物理射线（MuJoCo / BVH）** | 在 `backend/engine/sensors/scanner.cpp` 启用命中法线 `normal[3]` + `geom → materialId` 查 `nir905` 参数表 | CPU 开销极低，零 GPU 依赖，与 1 kHz 物理无缝共世界 | 碰撞几何无 UV，地面标线缺像素级反差 → 通过可选俯视查表图 `floor-nir905.png` 补齐 |
| **路线 B：GPU 光追 / 渲染器侧点云** | 原生 `render` 单次 RT Dispatch 追踪 20,000 条射线（`< 0.1 ms`） | 原生拥有精确三角面法线 + 完整 PBR/UV + 亚克力穿透与逐点运动畸变 | 依赖硬件 RT / Compute 管线；未标注材质可按默认预设回退 |

---

## 4. 真机实测标定与按需构建闭环

### 步骤 1：真实赛场多角度采样
将真机 Livox MID-360 置于 `2.0–5.0 m`（$> 0.8\text{ m}$ 避开饱和区，或记录实际 `rangeM` 供拟合器补偿），在 **`0°` / `30°` / `60°`**（拉丝银 CNC 增采 **`15°`** 锁定窄 `sigma_s`）下对 11 类目标各采 2–3 秒点云：

| 预设 ID | 目标材质 | 预期 `0°` 强度 | 采样要点 |
| --- | --- | --- | --- |
| `carbon_matte` | 哑光碳纤板 / 橡胶 | `15–30` | 核对 `60°` 低信噪比丢点距离 |
| `anodized_black_aluminum` | 黑色阳极氧化铝 | `18–30` | 观察 `0°` 附近微弱同轴高光 |
| `matte_black_polycarbonate` | 哑光黑 PC 装甲屏面 | `8–18` | 核对近距离暗面稳定性 |
| `arena_pvc_floor` | 赛场深灰 PVC 胶皮 | `35–55` | 避开标线取纯净中心区域 |
| `concrete_wall` | 护墙 / 混凝土立面 | `45–60` | 粗糙 Oren-Nayar 衰减（`alpha ~ 0.78`） |
| `painted_wood_light` | 浅色高地 / 坡道 | `95–130` | 漫反射参考基线 |
| `marking_white` | 白色地面引导标线 | `115–140` | 强度重定位关键特征 |
| `marking_red_blue` | 红蓝阵营标线贴膜 | `80–110` | 905 nm 下通常高于肉眼亮度 |
| `silver_cnc_brushed` | 银色拉丝 CNC 铝件 | `135–150 @ 0°`, `35–55 @ 30°` | 增采 `15°` 锁定 `sigma_s` |
| `acrylic_fence` | 聚碳酸酯 / 亚克力围栏 | `10–35` 回波或透射 | 同步统计背景穿透率 `transmissionRate` |
| `retro_3m_tape` | 3M 反光贴 / 反光柱 | `180–255`（含 `45°`） | 验证 `g_retro` 落在 `151..255` 波段 |

### 步骤 2：拟合参数并生成场馆覆写 JSON
汇总各角度面片 `{ incidenceAngleDeg, meanIntensity, stdIntensity, rangeM, transmissionRate, sampleCount }` 后调用 `fitMaterialFromRealScans(samples)`：

```ts
import { fitMaterialFromRealScans } from './experiments/calibration/mid360-905nm/Mid360ReflectivityModel';

const fittedFloor = fitMaterialFromRealScans([
  { incidenceAngleDeg: 0, meanIntensity: 51.2, rangeM: 3.0, sampleCount: 1200 },
  { incidenceAngleDeg: 30, meanIntensity: 43.1, rangeM: 3.2, sampleCount: 1150 },
  { incidenceAngleDeg: 60, meanIntensity: 26.8, rangeM: 4.1, sampleCount: 980 },
]);
```

将有变动的预设写入场馆覆写文件（如 `experiments/calibration/mid360-905nm/rmuc2027-shenzhen.nir905.json`）。

### 步骤 3：显式启用 `--nir-calibration` 构建验证
生产默认 `node scripts/assets/build-assets.mjs` **不会注入** `nir905` 字段；标定实验阶段显式传参触发：

```bash
node scripts/assets/build-assets.mjs --nir-calibration experiments/calibration/mid360-905nm/nir905-materials.json
```

传参后 `build-assets.mjs` 将以 `experiments/calibration/mid360-905nm/nir905-materials.json` 为基线合并指定覆写，严格校验参数边界，按 `materialGroupDefaults → profiles[profileId] → calibration/<profileId>.nir905.json` 注入 `materials.json`，保持 `floor-nir905.png` 无损，并在 `manifest.json` 写入 `nir905Calibration` 摘要。
