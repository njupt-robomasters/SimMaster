# experiments/calibration/mid360-905nm

未并入生产主链的 Livox MID-360 905 nm 近红外反射率前向光学模型与实测点云标定原型（跟踪于 [mid360-905nm-calibration.md](../../../docs/rfcs/mid360-905nm-calibration.md) 与 Issue `#132`）。

## 关键文件
- `Mid360ReflectivityModel.ts`：编解码 SDK2 标签并按确定性随机序列生成单、双回波。
- `mid360/optics.ts`：前向模型与标定共用的纯计算层，含 11 组 RMUC 默认材质预设、菲涅耳反射、近距饱和与丢点模型。
- `Mid360CalibrationUtils.ts`：905 nm 参数校验（`validateNir905Params`）、场馆覆写合并（`mergeCalibrationOverrides`）与多角度实测拟合（`fitMaterialFromRealScans`）。
- `nir905-materials.json`：11 组默认材质标定表，与 `mid360/optics.ts` 严格 1:1 同步。

## 边界与测试
- **隔离红线**：严禁由 `web/src/`、`backend/`、`desktop/` 生产代码直接引用；生产默认 `build-assets.mjs` 不注入此表，仅显式传 `--nir-calibration` 时按需启用。
- **测试**：`__tests__/Mid360ReflectivityModel.test.ts` 与 `mid360/__tests__/optics.test.ts`。
