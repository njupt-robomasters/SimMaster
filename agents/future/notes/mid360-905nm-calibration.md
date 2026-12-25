# Livox MID-360 905 nm Venue Calibration Workflow

> **Status**: Forward-roadmap prototype & declarative calibration hook (decoupled from live gameplay loop).
> **See also**: [mid360-reflectivity-calibration.md](mid360-reflectivity-calibration.md) for the background 3-layer physics architecture and CPU vs. GPU raycasting trade-offs.

---

## 1. Module & File Map

| Component | Path | Responsibility |
|---|---|---|
| Runtime 905 nm reflectivity physics | `web/src/sim/sensors/Mid360ReflectivityModel.ts` | Official Livox MID-360 `0..255` intensity semantics, `tag` bitfield codec, deterministic PRNG, Fresnel transparent acrylic multi-return, SNR dropout, noise, `fitMaterialFromRealScans()`, `mergeCalibrationOverrides()` |
| Unit & physics verification suite | `web/src/sim/sensors/__tests__/Mid360ReflectivityModel.test.ts` | Reproducibility, band separation (`0..150` vs `151..255`), near-range saturation, long-range grazing dropout, Fresnel dual-return tags, scan fitting, and JSON preset parity |
| Default 905 nm calibration table | `scripts/assets/nir905-materials.json` | Declarative baseline for all 10 RMUC materials + `materialGroupDefaults` mapping |
| Declarative asset pipeline hook | `scripts/assets/build-assets.mjs` | Auto-loads `scripts/assets/nir905-materials.json`, accepts `--nir-calibration <path>`, validates bounds, injects `nir905` into `materials.json`, records `nir905Calibration` metadata in `assets/manifest.json` |

---

## 2. Physics Model Reference (`Mid360ReflectivityModel.ts`)

Every material is described by 6 scalar parameters (plus optional dielectric refractive index `ior`, defaulting to `1.52` for polycarbonate/acrylic):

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

1. **Diffuse + Specular Band (`0..150`, when `g_retro = 0`)**:
   $$I_d = 150 \cdot \rho_d \cdot \cos^{\alpha}\theta, \qquad I_s = k_s \cdot \exp\!\left(-\frac{(1 - \cos\theta)^2}{2\sigma_s^2}\right)$$
   Clamped to `[0, 150]` at nominal range (`R >= 0.8 m`) so non-retro materials remain cleanly separable from retro-reflective markers.
2. **Retro-Reflective Band (`151..255`, when `g_retro > 0`)**:
   $$I_{\text{retro}} = 150 + 105 \cdot g_{\text{retro}} \cdot \cos^{0.4}\theta$$
   Remains brightly highlighted (`180–255`) even at `45°` oblique incidence.
3. **Sensor Non-Idealities**:
   - **Near-range saturation (`R < 0.8 m`)**: receiver saturation lifts return intensity smoothly and clamps to `255`.
   - **Low-SNR dropout & Gaussian noise**: inverse-square SNR falls with long distance, low reflectance, and grazing angle (`cos(theta) -> 0`), dropping rays (`{ hit: false, intensity: 0, dropped: true }`) below threshold; surviving points receive distance/reflectivity-scaled Gaussian noise (`sigma ∈ [2, 6]`).
   - **Transparent acrylic/polycarbonate fence (`t_glass > 0`)**: Schlick Fresnel + coaxial normal-incidence reflection decides between a weak first-return echo (`10..35`) or transmission to the background wall/stands; in `dual` return mode, both echoes are emitted with official Livox MID-360 `tag` bits (`bits 5..4`: `0b00` = 1st return, `0b01` = 2nd return; `bits 3..2`: spatial confidence; `bits 1..0`: intensity confidence).

---

## 3. Real-Venue Calibration Procedure (`0° / 30° / 60°` Scans -> One-Command Rebuild)

### Step 1: Collect Real Livox MID-360 Point Clouds
Mount a real Livox MID-360 at `2.0–5.0 m` (strictly `> 0.8 m` to avoid receiver saturation, or record exact `rangeM` so the fitter compensates near-range lift). Capture 2–3 seconds per incidence angle (**`0°`**, **`30°`**, **`60°`**; add **`15°`** for brushed CNC aluminum to resolve narrow `sigma_s`) on each venue surface:

| Preset ID | Target Material | Expected Nominal 0° Intensity | Key Notes |
|---|---|---|---|
| `carbon_matte` | Matte carbon fiber plate / rubber | `15–30` | Verify low-SNR dropout distance at `60°` |
| `anodized_black_aluminum` | Black anodized chassis aluminum | `18–30` | Slight coaxial satin glint near `0°` |
| `arena_pvc_floor` | RMUC dark-gray PVC floor mat | `35–55` | Capture clean center patch away from tape |
| `concrete_wall` | Arena wall / concrete backdrop | `45–60` | Rough Oren-Nayar falloff (`alpha ~ 0.78`) |
| `painted_wood_light` | Light-painted ramp / highland wood | `95–130` | Diffuse reference baseline |
| `marking_white` | White floor guide line | `115–140` | Key feature for intensity-based localization |
| `marking_red_blue` | Red / blue team zone tape | `80–110` | Often brighter in 905 nm than RGB appearance |
| `silver_cnc_brushed` | Brushed silver CNC aluminum | `135–150` @ `0°`, `35–55` @ `30°` | Include `15°` patch to pin `sigma_s` |
| `acrylic_fence` | Polycarbonate / acrylic perimeter | `10–35` echo or transmit | Record `transmissionRate` (background hits / total rays) |
| `retro_3m_tape` | 3M retro-reflective tape / beacons | `180–255` even at `45°` | Verify `g_retro` stays in `151..255` |

### Step 2: Fit Parameters with `fitMaterialFromRealScans()`
Aggregate each angle patch's `{ incidenceAngleDeg, meanIntensity, stdIntensity, rangeM, transmissionRate, sampleCount }` and run `fitMaterialFromRealScans(samples)` from `web/src/sim/sensors/Mid360ReflectivityModel.ts`:

```ts
import { fitMaterialFromRealScans } from './web/src/sim/sensors/Mid360ReflectivityModel';

const fittedFloor = fitMaterialFromRealScans([
  { incidenceAngleDeg: 0, meanIntensity: 51.2, rangeM: 3.0, sampleCount: 1200 },
  { incidenceAngleDeg: 30, meanIntensity: 43.1, rangeM: 3.2, sampleCount: 1150 },
  { incidenceAngleDeg: 60, meanIntensity: 26.8, rangeM: 4.1, sampleCount: 980 },
]);
// fittedFloor.params -> { rho_d, k_s, sigma_s, alpha, g_retro, t_glass }
// fittedFloor.rmse   -> residual fit RMSE in intensity counts
```

### Step 3: Save Venue Override JSON
Write only the changed presets (and optional per-profile overrides) into a venue calibration file, e.g. `scripts/assets/calibration/rmuc2027-shenzhen.nir905.json`:

```json
{
  "schemaVersion": 1,
  "venueProfile": "rmuc2027_shenzhen_real",
  "presets": {
    "arena_pvc_floor": { "rho_d": 0.30, "k_s": 4.5, "sigma_s": 0.10, "alpha": 0.81, "g_retro": 0, "t_glass": 0 },
    "acrylic_fence": { "rho_d": 0.08, "k_s": 20, "sigma_s": 0.035, "alpha": 0.90, "g_retro": 0, "t_glass": 0.91, "ior": 1.52 },
    "retro_3m_tape": { "rho_d": 0.85, "k_s": 0, "sigma_s": 0.10, "alpha": 0.60, "g_retro": 0.92, "t_glass": 0 }
  }
}
```

### Step 4: One-Command Declarative Asset Rebuild
Rebuild assets with the custom venue override (merging cleanly over `scripts/assets/nir905-materials.json`):

```bash
node scripts/assets/build-assets.mjs --nir-calibration scripts/assets/calibration/rmuc2027-shenzhen.nir905.json
```

What `build-assets.mjs` does automatically:
1. Loads `scripts/assets/nir905-materials.json` as baseline and merges `--nir-calibration` overrides.
2. Strictly validates every numeric field (`rho_d`, `k_s`, `sigma_s`, `alpha`, `g_retro`, `t_glass`, `ior`) so malformed configs fail fast.
3. Enriches every `materials.json` using precedence: `materialGroupDefaults` -> `profiles[profileId][materialKey]` -> `scripts/assets/calibration/<profileId>.nir905.json`.
4. Preserves lossless `floor-nir905.png` maps (never WebP-compressed) and records `nir905Calibration` metadata (`venueProfile`, `presetCount`, `configSha256`) in `assets/manifest.json`.
