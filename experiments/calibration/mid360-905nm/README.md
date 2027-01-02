# Livox MID-360 905 nm Reflectivity & Calibration Prototype

> **Status**: Unshipped calibration prototype (isolated from `web/src/` production tree and default `assets/manifest.json`).  
> **RFC**: [docs/rfcs/mid360-905nm-calibration.md](../../../docs/rfcs/mid360-905nm-calibration.md)  
> **Tracking Issue**: `#132`

## Contents
- `Mid360ReflectivityModel.ts` — 3-layer 905 nm forward reflectivity model, SDK2 `tag` codec, deterministic PRNG, transparent acrylic dual-return & SNR dropout.
- `Mid360CalibrationUtils.ts` — parameter validation (`validateNir905Params`), venue override merging (`mergeCalibrationOverrides`), and real-scan fitter (`fitMaterialFromRealScans`).
- `mid360/optics.ts` — shared optical primitives and 11 default RMUC material presets (1:1 synced with `nir905-materials.json`).
- `nir905-materials.json` — declarative baseline 905 nm table for all 11 RMUC materials.
- `__tests__/Mid360ReflectivityModel.test.ts` & `mid360/__tests__/optics.test.ts` — physics & calibration unit tests.

## Opt-In Asset Calibration Build & Tests
Default `node scripts/assets/build-assets.mjs` does **not** inject `nir905` metadata into production `materials.json` or `assets/manifest.json`. To opt in during real-venue calibration experiments:

```bash
node scripts/assets/build-assets.mjs --nir-calibration experiments/calibration/mid360-905nm/nir905-materials.json
```

Run the prototype unit tests independently:

```bash
pnpm --filter @simmaster/web exec vitest run --root .. experiments/calibration/mid360-905nm
```
