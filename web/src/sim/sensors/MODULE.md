# web/src/sim/sensors

纯 TypeScript 无头传感器物理模型模块，实现 Livox MID-360 905 nm 近红外反射率前向光学模型与实测点云标定工具。

## 关键入口文件
- `Mid360ReflectivityModel.ts` 编解码 SDK2 标签并按确定性随机序列生成单、双回波。
- `mid360/optics.ts` 为前向模型和标定共用的纯计算层，包含 905 nm 材质预设、菲涅耳反射、近距饱和和丢点模型。
- `Mid360CalibrationUtils.ts`：905 nm 参数边界校验（`validateNir905Params`）、声明式场馆标定覆盖合并（`mergeCalibrationOverrides`）与多角度实测点云拟合（`fitMaterialFromRealScans`）。

## 契约与不变量
- 11 组 RMUC 默认材质预设与 `scripts/assets/nir905-materials.json` 严格 1:1 同步。
- 非逆反射材质在标称测距严格落于 `0..150`，逆反射目标（`g_retro > 0`）落于 `151..255`；`tag` 保留位恒为 `0`。
- 透明介质严格满足双向能量守恒（`T_2way = (t_glass * (1 - R_fresnel))^2`），所有非有限数/零向量输入均安全降级。

## 依赖边界与测试
- **依赖**：纯数学计算，零 DOM / React / Three.js / 网络运行时依赖。
- **测试**：`__tests__/Mid360ReflectivityModel.test.ts`。
