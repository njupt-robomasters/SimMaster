# SimMaster-Web Rendering Calibration Spec: Real-Venue Overhead Shadows, Studio Bloom & PBR Materials

- **Author**: `LIGHT-MAT-RESEARCH` (Real-Venue Overhead Shadow, Studio Bloom & PBR Material Forensic Analyst)
- **Scope**: Strictly read-only forensic audit of real RMUC/RMUL stadium photography (`E:\rm\code\potential\SimMaster\refs\图片\`), native `SimRender` D3D12/Vulkan shaders & C++ asset pipeline (`E:\rm\code\potential\SimMaster\src\SimRender\`), external Three.js reference (`KevinXu07/rmul-1v1`), and current `SimMaster-Web` Three.js WebGPU/WebGL2 rendering (`E:\rm\code\potential\SimMaster-Web\web\src\render\`) + `tmp/parity-diff-r4/` vs `tmp/native-ref/`.
- **Target Implementation Files** (for downstream engineering execution — NO code edited in this spec):
  - `web/src/render/ArenaSceneManager.ts`
  - `web/src/render/ThreeJsRenderBackend.ts`
  - `web/src/render/WebGpuNodeMaterials.ts`
  - `web/src/render/PropAssembly.ts`
  - `web/src/render/RobotVisualRig.ts`

---

## 0. Executive Summary — 4 Smoking-Gun Root Causes

Direct pixel forensics comparing `tmp/parity-diff-r4/04-web-arena-7v7-broadcast.png` & `05-web-arena-7v7-tpv-robot3.png` against `tmp/native-ref/04-native-arena-7v7-tpv.png`, `05-native-arena-7v7-fpv.png`, and 20+ real RMUC photos exposed **four concrete, mathematically verifiable root causes**:

| # | Defect Visible in `parity-diff-r4` | Exact Code Root Cause | Quantitative Measurement (Native vs Web) |
|---|---|---|---|
| **1** | **Harsh slanted diagonal shadow slashing from Energy Rune across the right half of the central platform**, plus diagonal outpost & perimeter fence shadows | `ArenaSceneManager.ts:862, 1020`: `keyLight.position.set(5.2, 15.8, 4.4)` tilts **23.3° off vertical** (`atan2(6.81, 15.8)`). For the 3.4 m tall Energy Rune, `3.4 × tan(23.3°) = 1.46 m` sideways shadow displacement! Plus `perimeter.glb` has `castShadows: true` (`line 1168`). Native `SimRender` projects shadows strictly straight down `(0, 1, 0)`. | `center_deck_lit` vs `center_deck_right` median sRGB: **Native `(171,177,187)` vs `(170,176,186)` (`Δ = -1`)**; **Web `(167,176,190)` vs `(106,112,122)` (`Δ = -61 / -32.7%`!)**. |
| **2** | **100% ZERO bloom on ALL Red and Blue LEDs** (Bases, Outposts, Tech Core, Energy Rune, Robot armor & HP bars look like dry flat paint stickers) | **Rec.709 `luminance()` threshold trap!** `ThreeJsRenderBackend.ts:74-76` sets `threshold = 2.8, strength = 0.08, radius = 0.16`. Three.js `BloomNode.js:311` and `UnrealBloomPass` threshold on `luma = 0.2126R + 0.7152G + 0.0722B` — **NOT peak channel `max(R,G,B)`** (`SimRender/shaders/post.hlsl:205`)! Pure Blue `(0.006, 0.055, 1.0) × 9.0` has **`luma = 1.015 < 2.8`**; Pure Red `(1.0, 0.005, 0.002) × 9.0` has **`luma = 1.947 < 2.8`**! Every red/blue LED in the entire arena produces **literally `0.000` bloom energy**! | Red LED peak `8.4..11.0` -> `luma = 1.47..2.38 < 2.8` (**0% bloom**); Blue LED peak `6.8..11.0` -> `luma = 0.77..1.24 < 2.8` (**0% bloom**). Only Green (`0.7152G`) crosses `2.8` at tiny `0.08` gain. |
| **3** | **Asymmetric plastic/glossy PVC court (+42% brighter on left than right) + harsh noisy concrete normal maps** | `ArenaSceneManager.ts:1651-1673` overrides `Matte PVC court` GLB roughness (`0.98 × 0.939 = 0.92`) down to **`0.58`** (semi-glossy gym floor catching huge asymmetric specular from angled `keyLight` + single-side `fillLight`) and cranks `normalScale` from `0.042` to **`1.18` (28×)** on court, **`1.28` (30×)** on decks, and **`1.25` (7×)** on concrete walls! | `pvc_court_mid_left` vs `mid_right` median sRGB: **Native `(70,76,86)` vs `(70,75,86)` (`Δ = 0`)**; **Web `(71,75,84)` vs `(50,55,63)` (`+42%` left-right skew!)**. |
| **4** | **Crushed pitch-black Energy Rune silhouette (`sRGB ~20`) + overly bright striped grandstands (`p95 = 21`)** | (a) Unlit prop LED diffusers (`lightRole > 0`, which cover the front of the standby Energy Rune!) are **never pushed to `this.propMaterials`** (`ArenaSceneManager.ts:1505-1535`), so on WebGPU (`three.webgpu.nodes.js:11715`) they miss `m.envMap = env` and drop to `scene.environmentIntensity = 0.18`; combined with single-side lighting, back-facing blades crush to black. (b) Infinite `DirectionalLight` blasts grandstands outside the court (native `lighting.hlsli:123` fades `key` to `0.10`/`0.16` within 5 m outside `arenaBounds`). (c) Prop structural override (`line 1525`) clamps `roughness` blindly to `0.42..0.58` without accounting for `metal-mr.png` (`mean G = 0.537`) vs `led-emission.png` (`G = 1.0`). | `energy_rune_frame` median sRGB: **Native `(90,95,105)`** vs **Web `(20,22,25)`**; `grandstand_top` p95: **Native `(3,4,6)`** vs **Web `(16,18,21)`**. |

---

## 1. Real-Venue Photography Ground Truth (`E:\rm\code\potential\SimMaster\refs\图片\`)

Inspected at high resolution across broadcast cameras, onboard FPV links, unfiltered audience photography, and empty/finals stadium photography:

### 1.1 Overhead Ceiling Truss Lighting & Vertical Drop-Shadow Physics
- **Evidence**: `场馆实拍/济南奥体/09-济南奥体-赛场围网与场边工作区.jpg`, `场馆实拍/深圳春茧/02-深圳春茧-屋架灯光与端墙大屏.jpg`, `场馆实拍/深圳春茧/05-深圳春茧-总决赛全景与中央吊屏.jpg`, `官方直播/01-场馆广角与中央吊屏.jpg`, `02-开局全场正面俯视.jpg`, `03-红方基地至蓝方半场纵深.jpg`, `04-中央高地与红蓝前哨站斜俯视.jpg`.
- **Physical Rig**: Directly above the 28 m × 15 m arena sits a suspended rectangular aluminum truss grid densely lined with dozens of downward-pointing neutral-cool white LED stadium floodlights (`~5600–6200 K`), flanked by broad diffused arena bounce and overhead LED ribbon screens.
- **Shadow Behavior**:
  1. **Energy Rune (能量机关)** (`官方直播/02, 03, 04`, `深圳春茧/05`): Casts **ZERO long diagonal shadow** onto the central elevated platform. Only a soft, grounded dark occlusion pool sits **directly underneath its pedestal and gantry legs**.
  2. **Outposts (前哨站), Bases (基地), Referees & Robots** (`官方直播/03, 04, 18, 19`, `机器人实拍/02`): Shadows fall **virtually straight down** as soft contact/drop shadows hugging the base footprint. Even two operators seated on the central highland edge (`官方直播/03, 04`) cast only a short vertical puddle directly beneath their feet.
  3. **Perimeter Netting & Posts (围网)** (`济南奥体/09`, `官方直播/02, 18`): Fine matte-black safety mesh stretched across slim anodized black posts. Under overhead multi-lamp lighting, the mesh casts **zero stripes** across the court and vertical posts cast only minimal vertical occlusion directly beneath the rail line.
  4. **Grandstands & Outer Hall** (`官方直播/01, 02`, `深圳春茧/05`): The arena floor is a brightly lit theatrical "stage pool" surrounded by pitch-dark seating (`sRGB < 6`), punctuated only by subtle blue fascia/balcony accents and faint step trim.

### 1.2 Studio Bloom & Optical Glow Characteristics
- **Evidence**: `官方直播/20-红方基地闭合灯缝与底座台阶.jpg`, `21-红蓝基地展开斜俯视分屏.jpg`, `22-蓝方基地展开正面与内灯柱.jpg`, `27-蓝方3号侧面与基地灯带.png`, `RoboMaster图传/10`, `14`, `15`, `观众拍摄/01-四级装配-红方工程与双科技核心机械臂.png`.
- **Key Optical Signatures**:
  1. **Tight, lush saturated optical halo — NEVER muddy fog**: On closed/open Bases (`20, 21, 22`) and Outposts (`03, 04, 18`), every glowing red/blue vertical slit and green dart guide exhibits a **bright hot core** transitioning smoothly into a **richly saturated crimson / electric-sapphire / emerald bloom halo** extending ~8–18 px in broadcast framing, then falling cleanly to zero so **adjacent matte-black armor panels stay pitch charcoal-black with ZERO red/blue haze bleed**.
  2. **Equal bloom across Red, Blue, Green, and White**: Blue bases/outposts (`21, 22, 27`) and blue Tech Core arcs (`图传/14, 15`) bloom just as visibly and lushly as red bases (`20, 21`) and red Energy Rune blades (`观众拍摄/01`).
  3. **Supply Station White `R`** (`官方直播/01, 02, 21`, `图传/12`): Clean soft white studio glow on the dark station facade without washing out the concrete bay.
  4. **Standby Props Are 100% Dark**: Before activation (`官方直播/01, 02, 03, 04`, `深圳春茧/05`), the Energy Rune's 5 blades + center hub are completely dark smoked diffusers (zero glow), and the Tech Core's outer 36-slot scale ring is unlit matte milky-grey polycarbonate (`图传/14`).

### 1.3 Real-World Surface & Material Look by Asset
- **Base (基地)** (`官方直播/20, 21, 22`, `图传/10`): Deep matte-satin black powder-coated steel/aluminum armor petals with sharp chamfer highlights catching cool overhead lamps; matte brushed-silver `R ROBOMASTER` front insignia; frosted/ribbed polycarbonate hollow cylinder (`Crystal sleeve`) scattering vivid vertical team HP core glow with crisp studio edge Fresnel; bright emerald top dart-guide lens.
- **Outpost (前哨站)** (`官方直播/03, 04, 18, 19`, `图传/05`): Tall dark matte-charcoal hexagonal tower (`sRGB ~25-45` on lit facets, never crushed black), rotating lower dark armor blades with vivid vertical team bars, vertical HP strip on shaft, bright emerald top dart beacon.
- **Supply / Dart Station (补给站 / 飞镖站)** (`官方直播/01, 02, 21`, `图传/12, 13`): Dark matte charcoal structural bay, mid-grey composite/concrete interior walls, satin team-painted trim (`Station paint`), crisp white backlit `R`, warm-white interior chamber light, and matte porcelain-white curved energy unit modules with dark metal separators (`图传/13`).
- **Energy Rune (能量机关)** (`官方直播/02, 03, 04, 22`, `观众拍摄/01`, `深圳春茧/05`): Heavy matte-satin charcoal gantry frame + 5-arm windmill rotor with light-grey/silver mechanical collars; bevels catch cool overhead & rim light clearly so the dark unlit windmill silhouette reads crisply against dark stands. When activated (`观众拍摄/01`), red/orange-red (or sapphire-blue) diffuser bars glow intensely with crisp bloom.
- **Tech Core (科技核心)** (`观众拍摄/01`, `图传/14, 15`): Matte-satin black 6-DOF industrial assembly arms & octagonal pedestal (`sRGB ~30-55` on lit curves), milky-grey frosted outer 36-slot ring (dark until active, glowing white/team when active), bright steady inner pedestal side bars (`role 8, 9`).
- **Raised Grey Platforms, Ramps & Concrete Barriers** (`官方直播/02, 04, 18, 19, 20, 21`, `观众拍摄/01`, `图传/06`): Matte cool architectural concrete / printed composite deck (`sRGB ~165-185` on horizontal tops, `~90-125` on mottled vertical concrete walls/plinths); **completely diffuse/matte (`roughness ~0.90–0.94`)**, zero glossy plastic shine, clean dark-grey recessed black powder-coated horizontal ventilation grilles (`图传/06`).
- **Arena PVC Floor** (`官方直播/02, 03, 18, 19, 27`, `机器人实拍/02`): Deep cool charcoal-slate matte pebbled vinyl (`sRGB ~68–80`), **uniformly lit across left & right halves**, high roughness (`~0.82–0.92`) with only subtle broad grazing Fresnel sheen (no localized glossy hotspot blobs!) and sharp matte white/red/blue painted court markings.
- **Perimeter Guard & Mesh** (`济南奥体/09`, `官方直播/02, 18`): Matte-anodized dark charcoal tubular frame (`roughness ~0.58`) with very transparent fine black mesh (`opacity ~0.74` on thin alpha-masked lines) and dark matte lower kickboard wall.

---

## 2. Native `SimRender` & `KevinXu07/rmul-1v1` Reference Analysis

### 2.1 Native `SimRender` (`E:\rm\code\potential\SimMaster\src\SimRender\`)
1. **Strictly Vertical Overhead Shadow Caster**:
   - `shaders/material.hlsli:42-49`: `shadowClip(p)` projects orthogonally straight down `(p.x / sh.x, p.z / sh.y, (20 - p.y) / 40)` (`sh = max(arenaBounds.xy + 1.2, 4.0)`).
   - `shaders/lighting.hlsli:9, 122`: `lightDir = keyDir = float3(0, 1, 0)`!
   - `shaders/lighting.hlsli:28-40`: 9-tap Gaussian hardware comparison PCF (`stepUv = 1.15 / size`, `shadowSize = 2048` standard / `4096` fine).
   - `shaders/tracing.hlsl:234-247`: Even in HW Ray Tracing, overhead shadow rays target `lamp = float3(p.x, 8.805, p.z)` jittered within a `1.18 m × 0.41 m` overhead panel straight above `p` — soft vertical drop shadows!
2. **Multi-Bank Broadcast Lighting + Spatial Court Falloff** (`shaders/lighting.hlsli:122-386`):
   - **Court spill mask**: `key = 1 - smoothstep(0, 5, length(max(abs(p.xz) - arenaBounds.xy, 0)))`; final shaded output multiplies non-emissive `c` by `lerp(0.16, 1.0, key)` (grandstands outside perimeter drop by **84%**!).
   - **Overhead key**: `keyDir = (0, 1, 0)`, flux `float3(0.90, 0.97, 1.10) * lerp(0.10, 5.8, key) * shadow`.
   - **5×3 Ceiling Truss Lamp Array**: `x ∈ {-12, -6, 0, 6, 12}`, `z ∈ {-6, 0, 6}`, `y = 8.83 m`, flux `18 / d² * saturate(L.y) * lerp(lampShadowFloor, 1, shadow)`.
   - **Opposing Rim & Dual Broadcast Softboxes** (gives crisp 3D bevels on vertical black props from BOTH sides with zero sideways shadow!):
     - `rim = normalize(0.64, 0.32, -0.71)`, flux `float3(0.68, 0.85, 1.12) * (0.25 + 0.7 * key)`.
     - `bank[0] = normalize(0.44, 0.35, 0.83)` (`float3(0.94, 1.0, 1.08)`) & `bank[1] = normalize(-0.79, 0.48, -0.38)` (`float3(0.63, 0.72, 0.90)`).
   - **`env.hdr` (`1024×512`, present in BOTH `SimMaster` and `SimMaster-Web`)**:
     - Measured radiance bands: **zenith (0–25%)** mean `[3.61, 3.62, 3.71]`, p95 `[40.1, 40.1, 41.1]`, max `41.4`; **upper (25–45%)** mean `[2.57, 2.78, 3.08]`; **horizon (45–55%)** mean `[1.05, 1.14, 1.26]`, p95 `[3.89, 4.23, 4.73]`; **lower (55–100%)** mean `[0.069, 0.074, 0.077]`.
     - Used as diffuse IBL `* 0.18` (`lighting.hlsli:314`) and specular IBL `* 1.0` (`lighting.hlsli:125, 326`), modulated by `reflected * (1 - 0.22*rough)`.
3. **Peak-Channel Soft-Knee 5-Mip Bloom + AgX Emitter Chroma Preservation** (`shaders/post.hlsl:199-243`, `pipeline/bindings.cpp:239-277`, `core/quality.hpp:39-44`):
   - Broadcast defaults: `ev = 0.065`, `bloom.strength = 0.085`, `bloom.threshold = 0.85`, `whiteCore = 0.018`, `gamma = 1.03`, `contrast = 1.035`, `saturation = 1.06`.
   - **Pre-filter (`BloomPS`)**: Multiplies HDR by exposure (`100 * optics.x * meterGain ≈ 0.35..0.42`, so GLB `emStr = 38.0` enters at `~13.3..16.0` linear), then thresholds on **`peak = max(c.r, max(c.g, c.b))`** with soft knee `knee = 0.45 * threshold`, excess `energy = max(soft²/(4*knee), peak - threshold)`, clamped `min(energy, 16.0) / max(0.001, peak)`.
   - **5-level pyramid** (`width/4 × height/4` down to `1/64`) with 4-tap downsample (`BloomReducePS`) + 9-tap tent reconstruction (`BloomTentPS`, `lerp(near, tent, 0.68)`), composited at `tent(uv) * 1.38 * optics.y` (`≈ 0.1173` on clamped `16.0` excess -> up to `~1.88` linear glow!).
   - **Chroma preservation (`agx()`, `post.hlsl:236-243`)**: Blends saturated emitters (`peak > 0.75..3.0`, `purity > 0.48..0.94`) 80% toward pure normalized chromaticity so intense red/blue LEDs stay vivid crimson/sapphire instead of washing out to salmon/lavender.

### 2.2 `KevinXu07/rmul-1v1` Three.js Reference (`https://github.com/KevinXu07/rmul-1v1`)
Fetched and inspected (`client/render/stage.ts`, `post.ts`, `arena.ts`, `materials.ts`, `reflect.ts`, `robot.ts`, `effects.ts`):
- **Overhead Shadow Rig (`arena.ts:10, 61-68`)**: 4 symmetric overhead `SpotLight`s at `[±1.55, ±1.55, 4.3]` aimed slightly inward toward `(0.15x, 0.15y, 0)` with `shadow.radius = 3.2` — balanced across all 4 quadrants so shadows drop straight underneath robots/covers with soft penumbras and zero diagonal bias.
- **Bloom & Tone Mapping (`post.ts:30-31`)**: `BloomEffect({ mipmapBlur: true, luminanceThreshold: 1.05, luminanceSmoothing: 0.35, intensity: 0.62, radius: 0.72 })` + `ToneMappingMode.AGX` + gentle S-curve contrast (`0.42`) & saturation (`1.16`).
- **Emissive Linear Drives (`arena.ts:44-47`, `robot.ts:7, 45, 55`)**: Overhead lamps `9.0`, red/blue perimeter strips `4.0`, robot armor LEDs `6.0`, HP bar `5.5` (note: `rmul-1v1` slightly desaturates blue to `(0.035, 0.25, 1.0)` so its `0.25G` channel helps clear Rec.709 `luminanceThreshold = 1.05`; for SimMaster's official saturated RMUC blue `(0.006, 0.055, 1.0)`, peak-channel `max(R,G,B)` thresholding is strictly superior because it preserves true deep sapphire blue AND deep crimson red without Rec.709 blue attenuation!).
- **Matte PVC Floor (`arena.ts:30-37`, `reflect.ts:36-47`)**: Keeps floor matte (`roughness = fN.b * 0.95`) and adds mip-blurred planar Fresnel reflection separately rather than dropping material roughness into glossy plastic territory.

---

## 3. Part I — Overhead Ceiling Truss Lighting & Shadow Rig Calibration (`ArenaSceneManager.ts`)

### 3.1 Exact Recommended Light Rig (WebGPU + WebGL2 Parity)

Replace the current oblique 23.3° directional key + single-side fill + narrow 3-point rig (`ArenaSceneManager.ts:857-884`, `997-1025`) with a **near-vertical overhead shadow caster + symmetric dual-side broadcast softbox rims + wide overhead truss pool**:

| Light / Parameter | Current `ArenaSceneManager.ts` | Target Spec Value | Engineering Rationale |
|---|---|---|---|
| **`keyLight` Position (RMUC/RMUL)** | `(cx + 5.2, 15.8, cz + 4.4)` (**23.3° tilt** -> `1.46 m` Rune shadow!) | **`(cx + 0.45, 22.0, cz + 0.35)`** (**1.48° tilt** -> `< 8.8 cm` Rune shadow!) | Visually straight-down overhead truss drop shadow matching `SimRender` `(0,1,0)` & real venues while avoiding degenerate `up ∥ dir` lookAt singularities in Three.js shadow cameras. |
| **`keyLight` Position (`lab_flat`)** | `(cx + 3.2, 16.0, cz + 2.6)` (14.5° tilt) | **`(cx + 0.60, 18.0, cz + 0.50)`** (2.5° tilt) | Clean grounded drop shadow directly under robots on the infinite calibration grid without changing `lab_flat` sky/horizon parity. |
| **`keyLight` Color & Intensity** | `0xeef5ff`, `3.25` (arena) / `2.6` (`lab_flat`) | **`0xf0f6ff`, `2.55`** (arena) / **`2.45`** (`lab_flat`) | Rebalances energy into overhead pool + symmetric rims so `center_deck_lit p50 ≈ 170–175 sRGB` and `pvc_court p50 ≈ 72 sRGB` symmetrically (`Δ_LR ≤ 3 sRGB`). |
| **`keyLight` Shadow Frustum & Quality** | `pad = half + 3.2`, `near = 1.0, far = 48.0`, `bias = -0.00025`, `normalBias = 0.018`, `radius = 1.65` | **`padX = arenaHalfW + 1.4`, `padZ = arenaHalfD + 1.4`**, **`near = 4.0, far = 28.0`**, **`bias = -0.00035`**, **`normalBias = 0.022`**, **`radius = 3.2`** (`PCFSoftShadowMap`) | Tighter frustum + 2× tighter depth span doubles shadow texel density and depth precision; `radius = 3.2` softens vertical drop shadow edges to match multi-lamp overhead penumbra (`SimRender` 9-tap Gaussian PCF / `rmul-1v1` `3.2`). |
| **`rimLightA` (replaces single `fillLight`)** | Single `fillLight`: `0xa2ccff`, `0.34` at `(14, 9, -8)` | **`0xdceaff`, `0.56` at `(-10.0, 11.5, 14.0)`**, `castShadow = false` | Matches `SimRender` `bank[0] = (0.44, 0.35, 0.83)` upper-front broadcast softbox; sculpts vertical concrete edges, Bases, and front Energy Rune bevels with zero side shadows. |
| **`rimLightB` (NEW opposing rim)** | *(missing — caused back-facing black Energy Rune crush!)* | **`0xa8ccff`, `0.50` at `(12.0, 10.5, -11.0)`**, `castShadow = false` | Matches `SimRender` `rim + bank[1]`; illuminates opposing vertical prop faces so Energy Rune blades & gantry stay crisp (`sRGB 45–70`) from EVERY orbit/FPV/TPV angle and cancels left-right court bias! |
| **`courtFixtures` (Overhead Truss Pool)** | 3× `PointLight(0xeaf2ff, 14, 12.5, 2.0)` at `y = 7.8, x = {-8.5, 0, 8.5}, z = 0` | **3× `PointLight(0xedf4ff, 34, 18.0, 2.0)` at `y = 8.83, x = {-9.0, 0.0, 9.0}, z = 0.0`** (or 6× `I=19, d=15.5` at `x={-9.5,0,9.5}, z={-3.4,3.4}` on `high`/`ultra`) | Matches `SimRender` ceiling truss height `y = 8.83 m`, delivers uniform `~0.44` overhead fill across all 28 m × 15 m while naturally falling off to zero over the grandstands! (`0` on `lab_flat`). |
| **`hemiLight`** | `0xb8d2ff` / `0x080c14`, `0.13` (arena) / `0.36` (`lab_flat`) | **`0xbcd4ff` / `0x0e1420`, `0.24`** (arena) / **`0.36`** (`lab_flat`) | Gently lifts deep vertical shadows (under Energy Rune hub, base plinths, concrete walls) from crushed black to realistic studio bounce without washing out vertical drop shadows. |
| **IBL Environment (`env.hdr` + WebGPU/WebGL2 Parity)** | `scene.environmentIntensity = 0.18`; `m.envMap = env` set ONLY when `this.isWebGpu` and ONLY on `venue/court/propMaterials` (missing `propLightTargets`!) | Keep `scene.environmentIntensity = 0.22`; **explicitly bind `m.envMap = env` on BOTH WebGPU AND WebGL2** for `venueMaterials`, `courtMaterials`, `propMaterials`, **AND all `propLightTargets`** (so unlit diffusers get crisp IBL!). | `three@0.175` WebGPU uses `material.envMap ? material.envMapIntensity : scene.environmentIntensity` (`three.webgpu.nodes.js:11715`); explicit `m.envMap` on both backends guarantees 100% identical IBL across WebGPU and WebGL2! |
| **Perimeter Shadow Rule** | `perimeter.glb` has `castShadows: true` (`line 1168`) | **`castShadows: false, receiveShadows: false`** on `perimeter.glb` | Eliminates black mesh/post stripe artifacts on platforms; matches real overhead multi-lamp physics (`济南奥体/09`, `官方直播/02`). |
| **Grandstand Spill Control** | Venue non-emissive `color *= 0.018` (`grandstand_top p95 = 21`) | `Grandstand tiers` & `Stadium seats`: **`color *= 0.0085, roughness = 0.99, metalness = 0, envMapIntensity = 0.005`**; `Venue interior black / stage surround / roof`: **`color *= 0.035, envMapIntensity = 0.01`**; `Stadium aisle trim`: **`emissiveIntensity = 0.16`**; `Venue balcony edge`: **`emissiveIntensity = 0.72`**. | Reproduces `SimRender`'s 84% outside-court spill rolloff under Three.js's infinite `DirectionalLight`, bringing `grandstand_top p95` down from `21` to **`≤ 5 sRGB`** (matching `NATIVE-04 p95 = (3, 4, 6)`) while restoring subtle amber aisle markers! |

---

## 4. Part II — Peak-Channel Soft-Knee Studio Bloom & HDR Emissive Calibration

### 4.1 Mathematical Proof of Current Zero-Bloom Bug

Three.js `BloomNode.js:311` (WebGPU) and `LuminosityHighPassShader` inside `UnrealBloomPass.js` (WebGL2) compute:
```glsl
float v = dot(texel.rgb, vec3(0.2126, 0.7152, 0.0722));
float alpha = smoothstep(threshold, threshold + 0.01, v);
```
With current `DEFAULT_BLOOM_THRESHOLD = 2.8`, `DEFAULT_BLOOM_STRENGTH = 0.08`, `DEFAULT_BLOOM_RADIUS = 0.16`:

| Emitter | Current Linear RGB × Intensity | Current Peak `max(R,G,B)` | Current Rec.709 `luma` | Passes `2.8`? | Resulting Bloom |
|---|---|---|---|---|---|
| **Blue Base Status (`role 2`)** | `(0.006, 0.055, 1.0) × 8.4` | `8.40` | **`0.948`** | **NO (`0.948 < 2.8`)** | **0.000 (DEAD)** |
| **Blue Outpost Armor (`role 4`)** | `(0.006, 0.055, 1.0) × 9.0` | `9.00` | **`1.015`** | **NO (`1.015 < 2.8`)** | **0.000 (DEAD)** |
| **Blue Base Armor (`role 15`)** | `(0.006, 0.055, 1.0) × 6.8` | `6.80` | **`0.767`** | **NO (`0.767 < 2.8`)** | **0.000 (DEAD)** |
| **Red Base Status (`role 2`)** | `(1.0, 0.005, 0.002) × 8.4` | `8.40` | **`1.817`** | **NO (`1.817 < 2.8`)** | **0.000 (DEAD)** |
| **Red Outpost Armor (`role 4`)** | `(1.0, 0.005, 0.002) × 9.0` | `9.00` | **`1.947`** | **NO (`1.947 < 2.8`)** | **0.000 (DEAD)** |
| **Red/Blue Energy Rune Lit (`role 1/14`)** | `teamCol × 6.8..8.8` | `6.8..8.8` | **`0.77..1.90`** | **NO** | **0.000 (DEAD)** |
| **Red/Blue Robot Armor (`armor_led`)** | `teamCol × 11.0` | `11.00` | **`1.24 / 2.38`** | **NO** | **0.000 (DEAD)** |
| **Red/Blue Robot HP Bar (`health_bar`)** | `teamCol × 7.2` | `7.20` | **`0.81 / 1.56`** | **NO** | **0.000 (DEAD)** |
| **Green Dart Crown (`role 5, 6`)** | `(0.015, 1.0, 0.025) × 7.2` | `7.20` | `5.18` | Barely (`0.08×` gain) | ~1 px smudge |

### 4.2 Unified Peak-Channel Soft-Knee Bloom Architecture (WebGPU + WebGL2)

Port `SimRender/shaders/post.hlsl:205-208` directly into BOTH pipelines so Red, Blue, Green, and White LEDs extract **identically by peak channel**, with a smooth soft knee strictly above all diffuse/specular arena surfaces and a hard upper clamp (`16.0`) to prevent white-out explosions:

```glsl
// Exact peak-channel soft-knee excess extractor (shared by WebGPU TSL & WebGL2 GLSL):
float peak   = max(c.r, max(c.g, c.b));
float knee   = max(0.001, 0.25 * uThreshold);          // knee = 0.4625 at threshold = 1.85 -> starts at 1.3875
float soft   = clamp(peak - uThreshold + knee, 0.0, 2.0 * knee);
float energy = max((soft * soft) / (4.0 * knee), peak - uThreshold);
vec3  outCol = c * (min(energy, 16.0) / max(0.001, peak));
```

- **WebGPU (`WebGpuNodeMaterials.ts:299-306`)**:
  1. Compute `bloomInput = extractPeakBloom(scenePassColor.rgb, bloomThresholdUniform)` in TSL (8 lines).
  2. Feed `bloomNode = bloomMod.bloom(bloomInput, options.bloomStrength, options.bloomRadius, -1.0)`.
     *(Passing `-1.0` to `BloomNode`'s internal `threshold` guarantees `smoothstep(-1.0, -0.99, luminance(bloomInput)) === 1.0` for all non-negative pixels, cleanly bypassing `BloomNode`'s Rec.709 luminance hard-gate with zero `node_modules` patches!)*
  3. Expose `bloomThresholdUniform` from our `extractPeakBloom` node so live graphics sliders still adjust threshold cleanly!
- **WebGL2 (`ThreeJsRenderBackend.ts:471-489`)**:
  1. Immediately after `new UnrealBloomPass(...)`, replace `bloomPass.materialHighPassFilter.fragmentShader` with the exact peak-channel soft-knee GLSL shader above (reusing `tDiffuse` and `luminosityThreshold` uniforms so `this.webglBloomPass.threshold = DEFAULT_BLOOM_THRESHOLD` works seamlessly!).
  2. Add a lightweight emitter-chroma preservation pass (or fold the 8-line `gradedLdr` chroma preservation from `WebGpuNodeMaterials.ts:317-325` into `WEBGL_RCAS_SHADER` or a pre-tonemap pass) so WebGL2 red/blue LEDs keep the same saturated crimson/sapphire hue as WebGPU under ACES Filmic.

### 4.3 Exact Bloom Constants & Non-Emissive Zero-Bleed Proof

| Parameter | Current Web Value | Target Spec Value | Verification & Safety Margin |
|---|---|---|---|
| **`DEFAULT_BLOOM_THRESHOLD`** (peak-channel linear) | `2.8` (Rec.709 luma) | **`1.85`** (peak `max(R,G,B)`) | Soft knee (`0.25 × 1.85 = 0.4625`) begins at **`1.3875` linear**. Max linear radiance of white floor paint (`albedo 0.83`) under calibrated rig = `~1.02`; concrete deck = `~0.55`; dark black prop armor shells = `~0.08..0.32`; brightest non-emissive metallic glint `< 1.30`. **Result: `0.000` bloom on decks, white markings, PVC floor, and black shells!** |
| **`DEFAULT_BLOOM_STRENGTH`** | `0.08` | **`0.22`** (scaled by `activeImaging.bloomStrength / 0.35`, clamped `[0, 2.0]`) | For an active `12.5` linear LED slit, excess = `10.65`, diluted across 5 Gaussian mips to `~3.5` adjacent to the slit -> `× 0.22 = ~0.77` linear glow halo right at the slit, falling to `0.15` at 12 px and `< 0.03` at 24 px. Matches `04-native` & `官方直播/20, 21` crisp studio halo without muddying black armor! |
| **`DEFAULT_BLOOM_RADIUS`** | `0.16` | **`0.48`** | Balances `BloomNode` mip weights `[0.616, 0.608, 0.600, 0.592, 0.584]` (tight core from mips 0–1 + soft studio air-scatter from mips 2–3, avoiding wide murky wash of `radius > 0.75`). |
| **`emitterChroma` Preservation Mix** | `smoothstep(1.0, 3.6, peak) * smoothstep(0.62, 0.94, purity) * 0.80` | **`smoothstep(1.1, 4.2, peak) * smoothstep(0.58, 0.94, purity) * 0.78`** (WebGPU & WebGL2) | Keeps intense red/blue LEDs & their optical halos deeply saturated crimson/sapphire while allowing peak `> 12` cores to show natural studio luminance punch (`whiteCore` look). |
| **Hikvision Aimbot (`previewAimbotCamera`, `-4.0 EV`)** | Bloom disabled (`wantBloom = false`) | **Keep bloom disabled (`wantBloom = false`)** | Preserves razor-sharp computer-vision armor contours for aimbot pipelines. Raising prop LEDs to `10.5–13.5` ALSO fixes dim navy-blue Outpost bars seen in `06b-web-aimbot-low-exp.png` (`13.0 × 2^-4 = 0.81` linear -> vivid bright blue in aimbot!). |
| **Standby Energy Rune / Idle Tech Core / Black Shells** | Standby rune `emissiveIntensity = 0`; idle core `role 7 = 0` | **Strict `0.0` emissive** when idle; peak `< 0.35 ≪ 1.3875` | **100% dark standby Energy Rune, 100% dark idle Tech Core scale ring, 0% red/blue bleed on black prop armor!** |

### 4.4 Target HDR Emissive Drive Table (`PropAssembly.ts` & `RobotVisualRig.ts`)

| Prop / Robot Channel | Role / Group | GLB Native `emStr` | Current Web `emissiveIntensity` | **Target Web `emissiveIntensity`** | Peak Excess (`- 1.85`) | Expected Visual Result |
|---|---|---|---|---|---|---|
| **Base Status Slits** | `role 2` | `38.0` | `8.4` | **`12.5`** | `10.65` | Crisp glowing crimson/sapphire vertical slits + soft studio halo (`官方直播/20, 21`) |
| **Base Vertical HP Core** | `role 3` | `26.0` | `9.0` | **`13.5`** | `11.65` | Vivid glowing crystal column visible through Fresnel glass sleeve (`官方直播/22`) |
| **Base Armor Lenses** | `role 15` | `12.0 / 18.0` | `6.8` | **`10.5`** | `8.65` | Clean team armor accent slits without flooding surrounding black petals |
| **Base Green Dart Crown** | `role 5` | `38.0` | `7.2` | **`11.0`** | `9.15` | Crisp emerald beacon with tight green studio glow (`官方直播/21, 22`) |
| **Base Crystal Sleeve** | `role 10` | *(shader Fresnel)* | `0.18 + 0.52 * hp` | **`0.45 + 1.15 * hp`** (max `1.60`) | `0.00` (clean scatter, below `1.85`) | Translucent glowing glass refraction without blowing out into bloom blob |
| **Outpost Armor Bars** | `role 4` | `38.0` | `9.0` | **`13.0`** | `11.15` | Bold glowing team armor bars matching `04-native` & `05-native` |
| **Outpost Status Bar** | `role 16` | `38.0` | `7.8 * (0.3+0.7hp)` | **`11.5 * (0.3 + 0.7 * hpFrac)`** | `9.65` @ full HP | Luminous vertical shaft HP indicator |
| **Outpost Green Dart Guide** | `role 6` | `38.0` | `7.2` | **`11.0`** | `9.15` | Crisp emerald beacon at top of tower (`05-native`, `官方直播/04`) |
| **Supply Station White `R`** | `role 11` | `14.0` | `3.4` | **`7.5`** | `5.65` | Clean soft white studio glow on station wall (`官方直播/01, 21`) |
| **Supply Chamber Warm Lamp** | `role 13` | `1.8` | `2.4` | **`3.2`** | `1.35` | Warm restrained bay lamp (`[1.0, 0.94, 0.87]`) |
| **Energy Rune Standby** | `role 1, 14` (idle) | `0` (`rotorLight=0`) | `0` | **`0`** | **`0.00`** | **100% dark smoked acrylic blades, ZERO bloom!** |
| **Energy Rune Lit / Bullseye / Locked / Complete** | `role 1` / `14` / hub `slot 5` | `18.0 / 28.0` | `6.8 / 8.8 / 5.6 / 7.4` | **`10.5` (lit bar) / `13.0` (lit bullseye) / `8.5` (locked bar) / `9.5` (locked bullseye) / `11.5..12.5` (complete) / `6.5` (hub active) / `11.5` (hub complete)** | `4.65..11.15` | Dramatic studio glow matching `观众拍摄/01` & `官方直播/19` when active |
| **Tech Core Outer Ring** | `role 7` | `0` idle / `18.0` active | `0` idle / `2.4..6.8` active | **`0` idle** / **`4.5 + 8.5 * glow`** active (`2.4` dim lit) | **`0.00` idle** / `2.65..11.15` active | 100% dark milky-grey ring on idle; glowing white/team sweep when assembling (`图传/15`, `观众拍摄/01`) |
| **Tech Core Pedestal Bars** | `role 8, 9` | `18.0` (when lit) | `4.6` idle / `6.2` active | **`7.5` idle / `10.0` active** | `5.65..8.15` | Crisp subtle team glow inside central pedestal (`图传/14`, `04-native`) |
| **Robot Armor / HP Bar / Aux** | `RobotVisualRig.ts` | `26.0` | `11.0 / 7.2 / 7.2` (aimbot `26/18/18`) | **`12.0 / 9.0 / 9.0`** (aimbot keep **`26.0 / 18.0 / 18.0`**) | `7.15..10.15` | Lush soft red/blue/green robot bloom matching `05-native` & `官方直播/27` |

---

## 5. Part III — Complete Quantitative PBR Material Audit & Fix Table (All 8 GLBs)

### 5.1 Critical Texture-Channel Discovery (`textures/*.png` -> `*.webp`)

In glTF 2.0 PBR, `effectiveRoughness = roughnessFactor × mrMap.G` and `effectiveMetalness = metallicFactor × mrMap.B`. Measured channel means across `rmuc2027_7v7/textures/`:

| Texture Map | Mean RGB (0..1) | Effective Multiplier Meaning |
|---|---|---|
| `court-color` / `court-mr` | `0.367` / `[1.0, 0.939, 0.0]` | Effective roughness = `factor × 0.939`, metalness = `0` |
| `deck-color` / `deck-mr` | `0.637` / `[1.0, 0.939, 0.0]` | Effective roughness = `factor × 0.939`, metalness = `0` |
| `concrete-color` / `concrete-mr` | `0.504` / `[1.0, 0.939, 0.0]` | Effective roughness = `factor × 0.939`, metalness = `0` |
| `rubber-color` / `rubber-mr` / `cad-mr` | `0.875` / `[1.0, 0.935, 0.0 or 1.0]` | Effective roughness = `factor × 0.935` |
| **`metal-color` / `metal-mr`** | **`0.799` / `[1.0, 0.537, 0.994]`** | **CRITICAL TRAP**: `metal-mr.G = 0.537` HALVES `roughnessFactor`! Blindly clamping `roughness` to `0.42` yields glossy `0.225`! |
| `led-emission` | `[1.0, 1.0, 1.0]` | Neutral 1.0 placeholder MR & base map (so `effRough = roughnessFactor` directly!) |
| `perimeter-net` | RGBA `[0.157, 0.169, 0.188, α=0.097]` | Thin dark mesh grid alpha texture |

> **Important Asset Parity Verification**: All 8 GLB files in `SimMaster-Web/assets/` have **100% identical PBR material factors** to `SimMaster/assets/` (`outpost.glb` was Meshopt-deduplicated from 16 to 12 materials with identical unique PBR entries).

### 5.2 Asset-by-Asset Material Audit & Drop-In Calibration Table

> **Note on `MR` detection in `ArenaSceneManager.ts`**: Distinguish materials bound to `metal-mr` (where `roughnessMap` image has `G ≈ 0.537`, e.g., `Base frame`, `Base insignia`, `Door bracket`, `Station paint`, `Black powder coated grille`, `Fan cast housing`) vs materials bound to `led-emission` (`G = 1.0`, e.g., `Official prop finish`, `Revised frame`, `Tech core housing`). A reliable data-driven check without hardcoding model IDs: inspect whether `mat.normalMap` is non-null with `mat.normalScale.x > 0.01` (every `metal-mr` material also pairs with `metal-normal` scale `0.09`, whereas every `led-emission` material pairs with `flat-normal` scale `0.0`!).

| Asset GLB | Material Name(s) & Role | GLB Raw (`base`, `r`, `m`, `maps`) | Native `SimRender` & Real Photo Look | Current Web Override & Defect | **Exact Recommended Web Fix** |
|---|---|---|---|---|---|
| **`field.glb`** | `Matte PVC court` | `base=[.162,.168,.182]` (`×.367` tex), `r=.98` (`eff=.92`), `m=0`, `n=0.042` | Deep matte charcoal-slate vinyl (`sRGB ~70–76`), uniform L/R brightness, subtle broad Fresnel sheen (`官方直播/02, 03, 27`, `机器人实拍/02`) | `color *= (.66,.72,.84)`, **`r=0.58`** (plastic glossy blob!), **`normalScale=1.18`** (28× noisy!), `env=0.34` | **`color *= (0.86, 0.90, 0.96)`**, **`roughness = planarRefl ? 0.82 : 0.90`** (`eff = 0.77..0.85`), **`envMapIntensity = planarRefl ? 0.26 : 0.14`**, **`normalScale = (0.22, 0.22)`**, explicit `m.envMap = env` on both backends. |
| **`field.glb`** | `Printed platform deck`, `Road deck` | `base=[.62,.66,.72]` (`×.637` tex), `r=.98` (`eff=.92`), `m=0`, `n=0.042` | Crisp neutral-cool matte architectural concrete decks (`sRGB ~170–180`), clean floor paint contrast (`官方直播/02, 04, 18, 19`, `观众拍摄/01`) | `color *= (1.06,1.08,1.12)` (slightly chalky), `r≥0.88`, **`normalScale=1.28`** (30× grainy!), `env=0.20` | **`color *= (0.94, 0.95, 0.97)`**, **`roughness = 0.94`** (`eff = 0.88`), **`metalness = 0.0`**, **`envMapIntensity = 0.14`**, **`normalScale = (0.28, 0.28)`**. |
| **`field.glb`** | `Industrial field concrete` | `base=[.286,.293,.304]` (`×.504` tex), `r=.98` (`eff=.92`), `m=0`, `n=0.18` | Mottled mid-dark matte architectural concrete walls, ramps & base plinths (`官方直播/19, 20, 21`, `观众拍摄/01`) | `r≥0.88`, **`normalScale=1.25`** (7× blotchy dark walls in `05b-fpv`!), `env=0.20` | **`color *= 1.06`**, **`roughness = 0.94`** (`eff = 0.88`), **`metalness = 0.0`**, **`envMapIntensity = 0.16`**, **`normalScale = (0.38, 0.38)`**. |
| **`field.glb`** | `Black powder coated grille`, `Fan cast housing`, `Energy cell dark separators` | `base=[.012..018,.015..021,.020..026]` (`×.799`), `r=.69..82` (`×.537` -> `eff=.37..44`), `m=.12..38`, `n=0.09` | Satin powder-coated black metal vents/housings (`图传/06, 13`) | Untouched except `r≥0.28` + global `env=0.18` (slightly too dark on WebGPU) | Keep GLB `r/m` (`metal-mr` already yields `eff r = 0.37..0.44`!), lift `color` min to `(0.020, 0.024, 0.030)`, set **`normalScale = (0.18, 0.18)`**, **`envMapIntensity = 0.48`** + explicit `m.envMap = env`. |
| **`field.glb`** | `Energy cell porcelain`, `CAD (*)` | Porcelain: `[.82,.84,.87], r=.72, m=.02`; CAD: `[0..1], r=.94, m=.05` | Matte white curved energy modules (`图传/13`) & matte composite trim | `r≥0.28`, `env=0.18` | Keep GLB `base`, `r`, `m`; set `normalScale = (0.14, 0.14)` on `rubber-normal` CAD mats, `envMapIntensity = 0.18`. |
| **`field.glb`** | `FloorPrintDecals` (`floor-print.png` SDF) | Linear RGB paint `R=(.70,.016,.012)`, `G=(.78,.80,.83)`, `B=(.014,.12,.72)`, `r=0.86, m=0` | Matte court paint bonded onto PVC/decks (`官方直播/05–17`) | Already SDF-antialiased & clean! | Keep exact SDF paint shader (`roughness = 0.88`, `metalness = 0.0`, `envMapIntensity = 0.14`). |
| **`perimeter.glb`** | `Perimeter rails`, `Perimeter filtered net` | Rails: `[.022,.026,.032], r=.96, m=.08`; Net: `α=BLEND, base=[1,1,1,.74]` | Slim matte-anodized black frame + nearly invisible fine black mesh (`济南奥体/09`, `官方直播/02`) | **`castShadows: true`** casts diagonal fence bars onto platforms! Rails overly matte (`r=.96`) | **`castShadow = false, receiveShadow = false`** on entire `perimeter.glb`! Rails: **`roughness = 0.58, metalness = 0.24, envMapIntensity = 0.45`**; Net: keep `transparent = true, depthWrite = false, opacity = 0.74, roughness = 0.90`. |
| **`base.glb`** | `Official prop finish` (`[.009..025]`), `Base support charcoal`, `Revised frame` (`r=.58,m=.38`) (`role=0`, `led-emission` MR=`1.0`) | `base=[.009..025,.011..030,.017..039]`, `r=.58..82`, `m=.13..38` | Deep matte-satin black powder-coated steel armor with crisp overhead bevel highlights & zero red/blue wash (`官方直播/20, 21, 22`, `05-native`) | Clamped `color≥(.024,.028,.036)`, `m≥0.24`, `r=0.42..0.58`, `env=0.78` (only WebGPU) | **`color` floor `(0.020, 0.024, 0.032)`**, **`roughness = clamp(r, 0.48, 0.60)`**, **`metalness = clamp(m, 0.18, 0.34)`**, **`envMapIntensity = 0.68`** + explicit `m.envMap = env` on both WebGPU & WebGL2. |
| **`base.glb`** | `Base frame` (`role=0`, **`metal-mr` `G=.537`**) & `Base insignia` (`[.38,.39,.42]`) | Frame: `[.022,.026,.031], r=.78 (eff .42), m=.14`; Insignia: `[.38,.39,.42], r=.78 (eff .42), m=.14` | Matte-satin black structural metal frame + crisp brushed-silver RoboMaster logo (`官方直播/20, 21`) | Bug: `Base frame` had `r` clamped to `0.58` -> `0.58 × 0.537 = 0.31` (too glossy!) | Detect `metal-mr` (`normalScale > 0.01`): keep **`roughness = clamp(r, 0.78, 0.95)`** (`eff = 0.42..0.51`), `metalness = 0.22`, `normalScale = (0.16, 0.16)`, `envMapIntensity = 0.58`. Keep `Base insignia` `r = 0.78` (`eff = 0.42`), `m = 0.20`, `envMapIntensity = 0.42`. |
| **`base.glb`** | `Crystal sleeve` (`role=10`, `alpha=BLEND`) | `base=[.29,.36,.40, .34], r=.18, m=.04` | Translucent optical polycarbonate tube scattering glowing vertical HP core + bright studio Fresnel rim (`官方直播/22`, `图传/10`, `forward.hlsl:4-42`) | Flat `MeshStandardMaterial`, `opacity=0.24..0.36`, `em=0.18..0.70`, no Fresnel highlight | Upgrade to **`MeshPhysicalMaterial`** (`transparent: true, depthWrite: false, opacity: 0.24 + 0.14 * hpFrac, roughness: 0.12, metalness: 0.04, clearcoat: 1.0, clearcoatRoughness: 0.08, ior: 1.49, envMapIntensity: 1.15, color: (0.065, 0.095, 0.13), emissiveIntensity: 0.45 + 1.15 * hpFrac`). |
| **`base.glb`** | `Prop LEDs red/blue/green`, `Base light core`, `Armor lenses` (`role=2,3,5,15`) | `r=.36..42, m=0, emStr=12..38` | Vivid saturated glowing slits & core with crisp bloom (`官方直播/20, 21, 22`, `04-native`) | `em=6.8..9.0` -> **0% bloom** on R/B; not in `propMaterials` | Apply Section 4.4 `emissiveIntensity` (`10.5..13.5`); add to `propMaterials` (`envMapIntensity = 0.45`, `roughness = 0.32`). |
| **`outpost.glb`** | `Official prop finish` (`[.009]` black body + colored/grey CAD subparts, `role=0`) | Black: `[.009,.011,.017], r=.72, m=.13`; Grey: `[.35], r=.79, m=.08` | Matte-charcoal hexagonal tower catching subtle vertical sheen from overhead lights (`官方直播/03, 04, 18, 19`) | Black body `env=0.78` (WebGPU only); under oblique light dark side crushes | Black parts (`maxChan < 0.025`): **`color` floor `(0.020, 0.024, 0.032)`**, **`roughness = 0.56`**, **`metalness = 0.20`**, **`envMapIntensity = 0.68`**; colored/grey CAD accents: keep GLB color, **`roughness = clamp(r, 0.58, 0.76)`**, `envMapIntensity = 0.38`. |
| **`outpost.glb`** | `Prop LEDs red/blue/green` (`role=4, 16, 6`) | `r=.42, m=0, emStr=38.0` | Bold glowing team armor & shaft HP bars + emerald top dart beacon (`04-native`, `05-native`, `官方直播/04, 18`) | `em=7.2..9.0` -> **0% bloom** on R/B! | Apply Section 4.4 `emissiveIntensity` (`role 4 = 13.0`, `role 16 = 11.5 * (0.3+0.7hp)`, `role 6 = 11.0`); register in `propMaterials` (`envMapIntensity = 0.45`). |
| **`station.glb`** | `Official prop finish`, `Revised frame`, `Door bracket` (`metal-mr`), `Station paint` (`metal-mr`) | Dark frame `[.009..021]`; Grey `[.32..56]`; Team paint `[1,.006,.002]` / `[.008,.055,1]`, `r=.69 (eff .37), m=.05` | Matte charcoal shelter frame, mid-grey concrete/composite bay walls, satin-matte red/blue painted accent panels (`官方直播/01, 02, 21`, `图传/12`) | `Door bracket` & `Station paint` use `metal-mr` (`G=.537`) -> current clamp made `Door bracket` glossy `0.26` | Dark `led-emission` frames: `color` floor `(0.020, 0.024, 0.032)`, `r = 0.54`, `m = 0.26`, `env = 0.62`. `metal-mr` `Door bracket`: `r = 0.82` (`eff = 0.44`), `m = 0.28`, `env = 0.52`. `Station paint`: **`r = 0.84` (`eff = 0.45`)**, `m = 0.06`, `env = 0.32`. Grey walls: `r = 0.78`, `m = 0.05`, `env = 0.25`. |
| **`station.glb`** | `Prop LEDs white R` (`role=11`), `Revised lamp` (`role=13`) | `role 11`: white `emStr=14.0`; `role 13`: `[1,.94,.87] emStr=1.8` | Clean white glowing `R` logo + warm interior supply bay lamp (`官方直播/21`, `图传/12`) | `role 11 = 3.4` (weak bloom at `0.08`), `role 13 = 2.4` | **`role 11`: `emissiveIntensity = 7.5`** (clean soft white bloom); **`role 13`: `emissiveIntensity = 3.2`** (gentle warm interior lamp glow). |
| **`energy.glb`** | `Official prop finish` (black gantry/arms `[.009]`, grey/silver hubs `[.305, .35, .678]`, `role=0`) | Black: `[.009,.011,.017], r=.72, m=.13`; Silver collar: `[.678,.785,.854], r=.79, m=.08` | Crisp sculpted dark satin-charcoal windmill gantry & 5 arms clearly readable against black stands (`05-native`, `深圳春茧/05`) | **Crushed pitch-black (`sRGB ~20`) in `04-web` & `05-web`!** | Black frame (`maxChan < 0.025`): **`color` floor `(0.022, 0.026, 0.034)`**, **`roughness = 0.52`**, **`metalness = 0.22`**, **`envMapIntensity = 0.75`** (+ dual opposing rim lights!). Grey/silver hardware: keep color, `r = 0.62`, `m = 0.16`, `envMapIntensity = 0.45`. |
| **`energy.glb`** | `Prop LEDs red/blue` (`role=1` blades + hub `slot 5`, `role=14` bullseyes) | `r=.42, m=0, emStr=18.0/28.0` | **Standby**: dark smoked acrylic diffusers catching subtle studio rim (**100% unlit**). **Active**: vivid glowing red/blue blades & bullseyes (`观众拍摄/01`, `官方直播/19`) | Bug 1: NOT in `propMaterials` -> crushed pitch-black on WebGPU when standby! Bug 2: `6.8..8.8` -> **0% bloom** when active! | **Push all `propLightTargets` into `propMaterials`** (`envMapIntensity = 0.55`, `roughness = 0.36`, `metalness = 0.04`). Standby: **`emissiveIntensity = 0`**, **`color = (0.024, 0.028, 0.036)`** (readable smoked diffuser!). Active: apply Section 4.4 (`6.5..13.0` -> lush studio bloom!). |
| **`core.glb`** | `Tech core housing` (`role=0`) | `[.009,.011,.017], r=.71, m=.14` | Matte-satin charcoal-black robotic arm & octagonal pedestal (`观众拍摄/01`, `图传/14, 15`) | Slightly crushed on shadowed back faces | **`color` floor `(0.022, 0.026, 0.034)`**, **`roughness = 0.54`**, **`metalness = 0.20`**, **`envMapIntensity = 0.68`** + explicit `m.envMap = env`. |
| **`core.glb`** | `Tech core LED 7` (36-slot scale ring), `LED 8/9` (inner bars) | `base=[.65,.68,.72], r=.38, m=0` | Idle `role 7`: matte milky-grey frosted polycarbonate (`图传/14`, **100% dark**). Active `role 7`: bright white/team sweep (`图传/15`, `观众拍摄/01`). `role 8/9`: glowing team inner bars (`图传/14`, `04-native`) | Not in `propMaterials`; `role 8/9` at `4.6` -> **0% bloom**! | Add to `propMaterials` (`envMapIntensity = 0.45`, `roughness = 0.36`). Idle `role 7`: **`emissiveIntensity = 0, color = (0.115, 0.120, 0.128)`** (100% unlit!). Active `role 7`: `4.5 + 8.5 * glow`. `role 8/9`: **`7.5` idle / `10.0` active**. |
| **`venue.glb`** | `Grandstand tiers`, `Stadium seats`, `Venue interior black/roof/stage`, `Venue balcony edge`, `Stadium aisle trim` | Tiers `[.095..115], r=1`; Seats `[.045..078], r=1`; Balcony `[.055,.17,.42] emStr=.48`; Aisle `[.20,.126,.073] emStr=.32` | Moody pitch-black broadcast stands (`sRGB ≤ 5`), crisp understated blue balcony ring, faint warm amber stair ticks (`01-native`, `04-native`, `官方直播/01, 02`) | `Grandstand tiers` / `seats` too bright/striped under `keyLight` (`p95=21`), aisle ticks over-dimmed (`0.08`) | `Grandstand tiers` & `Stadium seats`: **`color *= 0.0085, r=0.99, m=0, env=0.005`**; `Venue interior black/roof/stage`: **`color *= 0.035, r=0.95, m=0.05, env=0.01`**; `Venue balcony edge`: **`emissiveIntensity = 0.72, color *= 0.10`**; `Stadium aisle trim`: **`emissiveIntensity = 0.16, color *= 0.04`**; keep `Venue lamp housings` & `Broadcast ceiling panels` hidden. |

---

## 6. Part IV — Quantitative Visual Acceptance Gates (Next Parity Pass)

After applying Parts I–III, re-capturing `01-web-main-menu.png`, `04-web-arena-7v7-broadcast.png`, `05-web-arena-7v7-tpv-robot3.png`, `06-web-arena-lab-flat.png`, `06b-web-aimbot-low-exp.png`, and an activated Energy Rune / Props Console shot MUST satisfy every quantitative gate below on **both WebGPU and WebGL2**:

1. **Vertical Overhead Shadow Gate (Zero Slanted Rune Slash)**:
   - On `04-web-arena-7v7-broadcast.png`, `|median(center_deck_lit) - median(center_deck_right)| ≤ 8 sRGB` (currently `-61 sRGB` -> native is `-1 sRGB`).
   - Visual inspection confirms the Energy Rune shadow sits strictly beneath its pedestal (`< 10 cm` horizontal offset) and **zero perimeter fence shadow stripes** cross any platform or slope.
2. **Symmetric Court Illumination Gate**:
   - `|median(pvc_court_mid_left) - median(pvc_court_mid_right)| ≤ 5 sRGB` (currently `71 vs 50 = 21 sRGB` skew -> native is `70 vs 70 = 0`), with `pvc_court` median in `sRGB [66..80]` and `center_deck_lit` median in `sRGB [162..180]`.
3. **Studio Bloom & Chromatic Parity Gate**:
   - **Red Base, Blue Base, Red Outpost, Blue Outpost, Green Dart Crowns, Supply Station White `R`, and Robot Armor/HP Bars** ALL exhibit a smooth, visible soft studio bloom halo (non-zero halo luminance extending 6–16 px outward on adjacent background pixels) on **both WebGPU and WebGL2**.
   - **Zero False Bloom / Zero Shell Bleed**: White floor paint lines (`max linear ≈ 1.02`) and grey concrete decks (`max linear ≈ 0.55`) produce **0.000 bloom**; black Base/Outpost armor panels > 18 px from an LED slit stay neutral dark charcoal (`|R - B| ≤ 6 sRGB` on black armor facets).
   - **Standby Dark Guarantee**: On `01-web-main-menu.png` and idle `04-web-arena-7v7-broadcast.png`, Energy Rune blades (`role 1, 14`) and Tech Core outer 36-slot scale (`role 7`) remain **100% unlit (`emissiveIntensity = 0`)**.
4. **Dark Prop Silhouette & Grandstand Contrast Gate**:
   - On `05-web-arena-7v7-tpv-robot3.png`, the unlit Energy Rune gantry & 5 blades read cleanly in 3D (`lit facet sRGB 38..68`, no crushed `< 20` black void).
   - On `04-web-arena-7v7-broadcast.png`, `grandstand_top p95 ≤ 6 sRGB` (currently `21`, native `6`), with crisp understated blue balcony ring and subtle amber aisle ticks.
5. **Hikvision Aimbot (`-4.0 EV`) & `lab_flat` Preservation Gate**:
   - `06b-web-aimbot-low-exp.png`: bloom disabled, background pitch-dark, Red/Blue/Green LEDs vivid and razor-sharp (`max B > 220 sRGB` on blue outpost bars, `max R > 230 sRGB` on red bars).
   - `06-web-arena-lab-flat.png`: horizon/zenith sky gradient (`#384557 -> #142031`) unchanged, robot drop shadows fall cleanly straight underneath chassis.
