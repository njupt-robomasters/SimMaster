# Official RoboMaster 2026 Student Client — Forensic UI & Interaction Specification (REA-CLIENT)

> **Purpose**: Pixel-accurate, binary-verified forensic specification of the official RoboMaster 2026 Student Client (`RoboMasterClient 12.0.0.213_Student` & `12.0.0.30_3v3_Student`), cross-referenced against official 2026 manuals and the existing native `SimMaster` Avalonia implementation, to serve as the single engineering ground truth for `SimMaster-Web`.
>
> **Coordinate Base**: All pixel measurements are normalized to canonical **`1920 × 1080`** (`16:9`) design coordinates. Scale uniformly via `s = clamp(min(vw / 1920, vh / 1080), 0.5, 2.0)`.

---

## 1. Evidence & Provenance Ledger

### 1.1 Analyzed Shipped Artifacts (Read-Only)
| Artifact | Exact Path | Size / Metadata |
|---|---|---|
| Official 7v7 Student Client IL2CPP Metadata | `E:\rm\code\potential\SimMaster\refs\裁判系统\RoboMasterClient 12.0.0.213_Student\RoboMasterClient\RoboMasterClient_Data\il2cpp_data\Metadata\global-metadata.dat` | `8,130,256 B`, Magic `0xFAB11BAF`, **IL2CPP v29** (unencrypted), 57 images, 9,672 types (`1,101` in `Assembly-CSharp.dll`), 15,020 string literals, 70,486 identifiers |
| Official 7v7 Student Client Native Code | `E:\rm\code\potential\SimMaster\refs\裁判系统\RoboMasterClient 12.0.0.213_Student\RoboMasterClient\GameAssembly.dll` | `33,987,072 B`, PE32+ x86-64 (`ImageBase = 0x180000000`), `il2cpp` section RVA `0x26B000..0x17C802C`; 53/57 `Il2CppCodeGenModule` tables resolved (`46,726` unique function VAs, `5,604` `Assembly-CSharp` methods) |
| Official 7v7 Localization Table | `...\RoboMasterClient 12.0.0.213_Student\RoboMasterClient\RoboMasterClient_Data\StreamingAssets\Config\Language\RMLanguagePack2020.json` | `151,168 B`, **GB18030** encoded JSON, `954` UI string keys |
| Official 3v3 Localization Table | `...\RoboMasterClient 12.0.0.30_3v3_Student\RoboMasterClient\RoboMasterClient_Data\StreamingAssets\Config\Language\RMLanguagePack2020.json` | `939` UI string keys |
| Official 2026 RMUC 7v7 Manual | `E:\rm\code\potential\SimMaster\refs\裁判系统\RoboMaster 2026 机甲大师超级对抗赛选手端界面说明手册-学生版（202607）.pdf` | 30 pages; extracted native embedded 16:9 captures (`2519×1417` on p03/p22/p23/p28/p30; `2240×1259` on p21; high-res crops on p09/p14/p20) via PyMuPDF (`fitz`) |
| Official 2026 RMUL 3v3 Manual | `E:\rm\code\potential\SimMaster\refs\裁判系统\RoboMaster 2026 机甲大师高校联盟赛选手端界面说明手册（20260206）.pdf` | 20 pages; extracted native embedded **4K (`3840×2160`)** captures on p04/p12/p14 |
| Native `SimMaster` Reference Source | `E:\rm\code\potential\SimMaster\src\SimMaster.Shell\` & `src\SimMaster.DesignSystem\` | `PlayerSettingsPanelView.axaml(.cs)`, `OfficialArenaHudView.*`, `HudScoreboard.axaml`, `HudRobotPanel.axaml`, `HudConsole.axaml`, `OfficialHudStrips.cs`, `OfficialScoreboardPlate.cs`, `OfficialEconomyFortressBar.cs`, `OfficialRobotRosterCard.cs`, `OfficialMyRobotBadge.cs`, `OfficialMinimapControl.cs`, `PowerRunePanel.cs`, `MainWindow.Popups.cs`, `SimRenderViewportControl.Input.cs` |

### 1.2 Tooling & REA CLI Execution Record
- **REA CLI attempted first**:
  ```powershell
  npx -y rea-agents@6.10.1 inspect-il2cpp-metadata --help
  ```
  **Observed blocker (exit code 1)**:
  `REA requires Node.js 22.x (>=22.23.4), 24.x (>=24.22.1), 26.12.1+; this process runs Node.js 24.19.0. Install a supported release, then retry.`
- **Clean static fallback (no host modification)**: Pure-Python IL2CPP v29 metadata & PE32+/Capstone symbolic disassembler + PyMuPDF/Pillow/NumPy caliper scripts written strictly under `E:\rm\code\potential\SimMaster-Web\tmp\rea-client\`:
  - `il2cpp_inspect.py`, `il2cpp_v29_dump.py`, `query_forensics.py` (metadata tables + GB18030 language pack extraction)
  - `il2cpp_disasm.py`, `disasm_deep.py`, `disasm_verify_all.py`, `verify_f_key_and_spectator.py`, `final_verify.py` (PE `Il2CppCodeGenModule` resolution + x86-64 Capstone disassembly + `.rdata` IEEE-754 RGBA float recovery)
  - `extract_pdf_imgs.py`, `pixel_measure_spec.py`, `measure_all_exact.py` (native PDF screenshot extraction & 1920×1080 pixel/hex measurement)
- **Epistemic boundary**: All binary conclusions are static observations from shipped `global-metadata.dat` + `GameAssembly.dll` + `RMLanguagePack2020.json`; no target executable was executed.

---

## 2. Top Scoreboard & Robot Roster (`1920 × 1080`)

### 2.1 Row 1 — Outpost, Base HP, Team Emblems & Center Scoreboard (Flush at `y = 0`)
Measured from native 16:9 captures (`7v7_p28_img14_2519x1417.jpeg`, `7v7_p23_img0_2519x1417.jpeg`) scaled to `1920 × 1080`:

| Element | X Range (px) | Y Range (px) | W × H (px) | Exact Visual / Color Spec |
|---|---:|---:|---:|---|
| **Full Row 1 Span** | `95 .. 1825` | `0 .. 89` | `1730 × 89` | Flush to top edge `y = 0`; symmetric around `x = 960` |
| **Red Outpost Rebuild Ring** | `95 .. 170` | `22 .. 92` | `75 × 70` | Circular icon (`A` tower) + caption `剩余重建次数:N` (`11px`, `#D0D8E0`) beneath |
| **Red Outpost HP Box** | `175 .. 314` | `30 .. 85` | `140 × 56` | Slanted dark trapezoid; top label `前哨站 [A]`, bottom slanted HP bar (`#DE3029` / `#2A1214` when 0) + numeric HP centered |
| **Red Base HP Slanted Bar** | `314 .. 724` | `35 .. 84` | `411 × 50` | Slanted inward toward center (`dx ≈ 14px`); fills **right-to-left** from emblem outward (or drains from outer left inward); vertical gradient `#F47A71` → `#F03C32` (`#DE3029` body), dark track `#22252B`, bold white tabular HP left-aligned (`3980` / `5000`) |
| **Red Team Emblem Disc** | `700 .. 788` | `19 .. 89` | `89 × 71` (`Ø 70` disc) | Circular red emblem (`#F44952 → #C9222C`) overlapping inner edge of Red Base bar |
| **Center Scoreboard Plate** | `788 .. 1131` | `0 .. 87` | `344 × 88` | 3-compartment brushed metallic bezel: top `Round -/-` trapezoid (`y = 0 .. 21`), left/right slanted score wings (`0` / `0`), center glowing cyan-rimmed clock trapezoid (`1:07`, rim `#B9D6E2`, urgent `<10s` flashes red `#FF4E50` per 3v3 manual p06) |
| **Blue Team Emblem Disc** | `1131 .. 1219` | `19 .. 87` | `89 × 69` (`Ø 70` disc) | Circular blue emblem (`#38C4F5 → #0D84C4`) |
| **Blue Base HP Slanted Bar** | `1190 .. 1600` | `35 .. 84` | `411 × 50` | Mirror of Red; vertical gradient `#5FD2F0` → `#199EEE`, bold white tabular HP right-aligned (`5000`) |
| **Blue Outpost HP Box** | `1605 .. 1744` | `30 .. 85` | `140 × 56` | Mirror of Red (`#1D94E4` fill) |
| **Blue Outpost Rebuild Ring** | `1750 .. 1825` | `22 .. 92` | `75 × 70` | Mirror of Red |

### 2.2 Row 2 — Robot Roster Cards & Centered Economy / Fortress Strip
| Element | X Range (px) | Y Range (px) | W × H (px) | Exact Visual / Color Spec |
|---|---:|---:|---:|---|
| **Red 6-Card Roster Strip** | `52 .. 755` | `105 .. 194` | `703 × 89` | Order outer→inner: `7 哨兵`, `6 无人机`, `4 步兵`, `3 步兵`, `2 工程`, `1 英雄` |
| **Single Roster Card** | Pitch **`120px`** | `105 .. 173` | `~108 × 69` | 3D silhouette (`y = 105 .. 141`), dark slanted nameplate (`y = 145 .. 163`), segmented faction HP bar (`y = 165 .. 173`, `W ≈ 68px`, `H = 8px`), italic outer unit number, level chevron icon (`v`/`vv`/`vvv`). Allowed-ammo micro-row below at `y = 177 .. 194` (`300`, `750`, `0`) |
| **Center Economy + Fortress Bay** | `798 .. 1123` | `115 .. 168` | **`326 × 54`** | Strictly centered at `(960, 142)` directly underneath Center Scoreboard Plate (`y` gap `= 28px` from plate bottom `y = 87` to strip top `y = 115`) |
| ↳ **Left Red Fortress Hex** | `799 .. 820` (`Ø 36` halo) | `124 .. 160` | `36 × 36` | Hexagonal medallion with red glow when Red holds/active |
| ↳ **Center Economy Capsule** | `845 .. 1075` | `123 .. 161` | `230 × 38` | Pointed hexagonal dark pill (left subtle red gradient `#D661262B`, right subtle blue gradient `#D6174B6E`); **strictly centered Golden `R` Coin** at `(959.5, 142.0)` (`18 × 22px`); own-team gold left/right (`650`), enemy hidden side shows blue-slashed eye icon (or `—` / numeric when visible) |
| ↳ **Right Blue Fortress Hex** | `1099 .. 1122` (`Ø 36` halo) | `124 .. 160` | `36 × 36` | Hexagonal medallion with blue glow |
| **Blue 6-Card Roster Strip** | `1165 .. 1868` | `105 .. 194` | `703 × 89` | Mirror order inner→outer: `英雄 1`, `工程 2`, `步兵 3`, `步兵 4`, `无人机 6`, `哨兵 7` |

### 2.3 3v3 Mode Variant (`RMUL 2026`, `3v3_p04_img0_3840x2160.jpeg` @ `1920 × 1080`) & Control Degree (`控制度`)
- **Victory Points Bar** replaces Base HP + Outpost on Row 1:
  - Outer dark box (`200 胜利点`) + **4-segment slanted golden bar** (`x = 282 .. 713`, `y = 57 .. 84`, `W = 432px × H = 28px`, fill **`#FFD852`**).
  - Economy Capsule stays at the **exact same center `(959.5, 142.0)`** (without Fortress hexes), flanked by 3-unit Roster (`7 哨兵`, `3 步兵`, `1 英雄`).
- **Control Degree (`控制度`) Layout Rule (SimMaster 2027 RMUC/RMUL)**:
  - Keep the centered Economy / Fortress / Control Degree strip strictly inside `y = 115 .. 168` (`center Y = 142`, total width `≤ 390px` so `x ∈ [765 .. 1155]` NEVER collides with Red Hero card ending at `x = 755` or Blue Hero card starting at `x = 1165`!).
  - Native `SimMaster` (`HudScoreboard.axaml:104-121`) places `RedControlPill` (`#CC34141A` / `#99E64A4A`) and `BlueControlPill` (`#CC102B40` / `#9938B6FF`) immediately flanking `EconomyFortressBar` (`244 × 38`) inside Row 2 Column 1 — ensure their combined width never pushes Red/Blue Roster strips outward past `1920px`!

---

## 3. Bottom-Right Minimap & Mouse/Keyboard Input Strip (`1920 × 1080`)

### 3.1 Official Minimap (`MapPanelItem` — Frameless!)
Measured from `7v7_p28_img14_2519x1417.jpeg` (`1920 × 1080`):
- **Bounding Box**: `x = 1460 .. 1858`, `y = 774 .. 985`
- **Exact Dimensions**: **`399 × 212 px`** (canonical target **`400 × 214 px`**)
- **Aspect Ratio**: **`1.882 : 1`** (matches official RMUC `28m × 15m` = **`1.867 : 1`**!)
- **Margins**: Right margin `= 61px` (aligned horizontally with right edge of mouse/key strip); bottom margin `= 94px` above screen bottom (leaving space for the 2-row Input Strip).
- **CRITICAL VISUAL DIFF vs Native `SimMaster`**:
  - Official minimap is **PURE & FRAMELESS** (`0px` title header bar, no `"RMUC 7V7 收起"` box chrome!).
  - Native `SimMaster` (`HudConsole.axaml:245-261`) wrapped a `396 × 226` minimap inside a `418px` padded card with a `RMUC 7V7` + `收起` header bar — **Web should keep the minimap clean & tight at `400 × 214` (exact 28:15 proportion), and omit bloated title headers when not collapsed**.
- **Minimap Content**: Dark tactical floor (`#0D131A`), highlands, ramp chevrons `>>>`, hexagonal Base & Fortress icons, glowing Outpost `A` icons, faction supply route lines (Red `#D93B43` / Blue `#1FA8E8`), friendly robot numbered green/faction discs with heading chevron (`1 ▸`).

### 3.2 Bottom-Right Key & Mouse Input Strip (`InputRecord`)
Directly below minimap (`28px` gap below `y = 985`):
- **Row 1 (`触发` — Raw Physical Keys Held)**: `y = 1013 .. 1037` (`H = 25px`), label `触发` (`x = 1460..1495`, `#DCE4EE`), input field `x = 1500 .. 1889` (`W = 390px`, fill `#4E4E4E`, 1px border `#6C6C6C`, light grey mono text e.g. `F12LeftControlLeftAlt`), right-side mouse icon + vertical status bar.
- **Row 2 (`控制` — Actual Forwarded RC/VT13 Commands)**: `y = 1042 .. 1073` (`H = 32px`, `5px` gap below Row 1), label `控制`, input field `x = 1499 .. 1889` (`W = 391px`, fill `#383838`, subtle green-tinted 1px border `#4A6658`), prints ONLY the 16 VT13 control keys (`Q W E R A S D F G Z X C V B SHIFT CTRL`) plus mouse buttons/scroll actually transmitted to the robot (confirmed by 3v3 manual p10 & `InputRecord.OnInputDeviceRecordRC`).

---

## 4. Bottom-Left HUD: Log Boxes, My Robot & Module Status Strip (`1920 × 1080`)

### 4.1 System (`系/统`) & Robot (`机/器/人`) Vertical-Tab Log Boxes (`BattleMessage` / `BotBattleMessage`)
Measured from `7v7_p28_img14_2519x1417.jpeg` + disassembled from `BattleMessage..cctor` (`RVA 0x3BE9C0`) & `BattleMessage..ctor` (`RVA 0x3BEA00`):

| Property | Official Measurement / Binary Value |
|---|---|
| **Left Margin** | `x = 14 px` |
| **Total Width** | **`460 px`** (`x = 14 .. 474`) = `32px` left vertical tab (`x = 14 .. 46`) + `428px` message box (`x = 47 .. 474`) |
| **System Box (`系统`)** | `y = 570 .. 693` (**`H = 124 px`**); left vertical tab `y = 570 .. 649` (**`32 × 80 px`**, top-left & bottom-left corner radius `6px`, label stacked vertically `系\n统`) |
| **Vertical Gap** | **`9 px`** (`y = 693 .. 702`) |
| **Robot Box (`机器人`)** | `y = 702 .. 825` (**`H = 124 px`**); left vertical tab `y = 702 .. 781` (**`32 × 80 px`**, label stacked vertically `机\n器\n人`) |
| **Tab Fill & Border** | Translucent dark slate-teal (`rgba(36, 56, 62, 0.72)`, sampled `#525A59` over mid-grey bg) with crisp `1px` light border **`#A5A5A5`** (`rgba(210, 224, 232, 0.75)`) |
| **Main Box Fill & Border** | Translucent dark neutral (`rgba(20, 24, 28, 0.38)`) with crisp `1px` border **`#A5A5A5`** (`rgba(195, 205, 214, 0.65)`), `3px` right-side corner radius |
| **Max Visible Lines** | **`QueueSize = 4`** (`BattleMessage..cctor @ 0x3BE9EE: mov dword ptr [rcx], 4`), `RectTransform` height clamp `148.0f` (`@ 0x3B76D6`) |
| **Timestamp Format** | **Match Clock `M:SS`** (e.g. `2:59 获得 50 金币`, `2:59, 空中机器人获得 20 秒空中支援时间`) — NOT wall-clock `HH:MM:SS` |
| **EXACT Log Text Colors** (from `GameAssembly.dll` `.rdata` IEEE-754 floats in `BattleMessage..ctor`) | • **Neutral / White (`colorMid`)**: **`#FFFFFF`** `(1.000, 1.000, 1.000, 1.0)`<br>• **Positive / Green (`colorGreen`)**: **`#A8FD2D`** `(0.659, 0.992, 0.176, 1.0)`<br>• **Warning / Yellow (`colorYellow`)**: **`#FFEE45`** `(1.000, 0.933, 0.271, 1.0)`<br>• **Negative / Red (`colorRed`)**: **`#FF4545`** `(1.000, 0.271, 0.271, 1.0)`<br>• **Blue / Accent (`colorBlue`)**: **`#094576`** @ `alpha 0.784` (`0xC8`)<br>• **Drop Shadow**: matching text RGB at `alpha = 0.15` (`0x3e19999a` @ `0x3B757E`) |
| **Font** | Clean sans-serif medium, `15px`–`16px` (`~16px` cap height at 1080p), `line-height: 1.55`, left padding `10px`, top padding `8px` |
| **Robot Tab (`机器人`) Purpose** | Displays robot-to-robot custom communication messages (`BotBattleMessage.OnRobotCustomMessage`), always rendered in neutral white `#FFFFFF` (manual p10). Remains an empty framed box when no inter-robot comm packets arrive. |

### 4.2 My Robot Avatar, HP Bar, Buffer Energy & Combat State Badge (`StatusbarItem`)
Measured from `7v7_p28_img14_2519x1417.jpeg` (`1920 × 1080`):
- **Circular Portrait Badge**: Centered around `(x = 104, y = 925)`, radius `~55px`, top-left level chevron disc (`vv`), left curved golden EXP arc (`#F7D430`), bottom circular unit number badge (`1` / `3`, black disc with faction rim).
- **Slanted HP Bar**: `x = 164 .. 501`, `y = 913 .. 955` (**`W = 338 × H = 43 px`**), slanted parallel collar joining portrait seamlessly (`OfficialRobotBarConnector`), Red fill `#F03C32` / Blue fill `#199EEE`, bold centered white text `157 / 165` (`~20px` bold).
- **Buffer / Chassis Energy Sub-Bars**: Directly below HP bar at `x = 144 .. 413`, `y = 963 .. 984` (**`W = 270 × H = 22 px`**), top 60J buffer energy bar (ice-white cyan **`#DBF8F4`**) + bottom chassis energy / reserve bar (teal-blue **`#1F6A9A`**).
- **Combat State Badge**: To the right of HP bar at `x = 525 .. 591`, `y = 932 .. 946` — diamond glyph + `已脱战` (`CrosshairItem_OutBattleState`, emerald **`#00F68C`**) or `未脱战` (`CrosshairItem_BattleStateIng`, amber/red).

### 4.3 Bottom-Left Module Status Strip (`Signallamp` / `SignallampRMUL3V3`) — **`自定义控制器` vs `自定义客户端` RESOLVED!**

> [!IMPORTANT]
> **FORENSIC VERDICT ON `自定义控制器` vs `自定义客户端`**:
> - **Bottom-Left Module Status Strip (`Signallamp`)** MUST say **`自定义控制器`**!
>   - **Binary Proof**: `RMLanguagePack2020.json` (`12.0.0.213`) defines `"Noun_CC": { "Chinese": "自定义控制器", "English": "Custom CNTRLR" }`, and `Signallamp.DoUpdate()` (`RVA 0x2CFDF0`) drives `customcontrollamp` from `CCSPortManager.Instance.isConnected` (the physical Custom Controller serial port `0x0302`/`0x0306`!). Every single official 2026 screenshot (7v7 p03, p09, p21, p22, p23, p28, p30 & 3v3 p04, p09, p12, p14) displays **`自定义控制器`**.
> - **P-Key Settings → UI设置/操作设置 → `键鼠控制指令来源`** uses **`官方客户端` / `自定义客户端`**!
>   - **Binary Proof**: `SettingPanel_UI` (`CustomClientCtrlText`, `global-metadata.dat` literal `[14877] 自定义客户端`) toggles `ClientDataManager.isOfficialClientControl` (`+0x2ea`), switching keyboard/mouse input authority between the official client and the MQTT/Protobuf Custom Client (`CustomClientManager` / `CustomClientThread`).
> - **Native `SimMaster` Defect Found**: Native `OfficialHudStrips.cs:84` mistakenly placed `officialHudStrips.CustomClient` (`自定义客户端`) in the bottom-left module status strip. **Web MUST fix this to `自定义控制器`!**

**Exact 2-Row Borderless Module Status Strip Spec (`1920 × 1080`, measured on `a28`)**:
- **Container**: **Borderless** floating 2-row layout, starting at `x = 48 px`, sitting `12 px` above the bottom edge (`y = 1015 .. 1070`, total height `55 px`).
- **Row 1 (`y = 1016 .. 1034`, 5 items)**:
  1. `机器人` (`robotlamp`, `Noun_Robot`) — slash at `x = 48 .. 61`
  2. `遥控器` (`controllamp`, `Noun_RC`) — slash at `x = 137 .. 146`
  3. **`自定义控制器`** (`customcontrollamp`, `Noun_CC`) — slash at `x = 224 .. 234`
  4. `图传` (`videolamp`, `Noun_VTM`) — slash at `x = 366 .. 377`
  5. `RFID识别` (`rfid`, `Noun_StateOfOccupation`) — slash at `x = 436 .. 453` *(Aerial drone replaces with `激光检测模块`, `Noun_LaserDet`)*
- **Row 2 (`y = 1050 .. 1070`, 6 items for 7v7 Ground; 4 items for 3v3 Ground omitting `UWB`/`Marker`)**:
  1. `模块` (`modulelamp`, `Noun_Module`) — slash at `x = 48 .. 61` *(aggregate health of all robot referee modules via `Signallamp.CheckModuleOnline` + `CheckModuleKickOff`; blinks yellow if speed monitor improperly installed!)*
  2. `UWB` (`uwb`, `Module_UWB`) — slash at `x = 134 .. 148` *(omitted in 3v3)*
  3. `Marker` (`marker`) — slash at `x = 224 .. 234` *(omitted in 3v3)*
  4. `底盘` (`chassis`, `Message_Chassis`) — slash at `x = 319 .. 333` *(power output ON/OFF)*
  5. `云台` (`pan`, `Message_pan`) — slash at `x = 400 .. 414` *(power output ON/OFF)*
  6. `17mm电源` (`Message_ShooterSmall`) for Infantry/Sentry **OR** `42mm电源` (`Message_ShooterBig`) for Hero (`shooter`) — slash at `x = 478 .. 496` *(Engineer omits shooter power!)*
- **Slanted `/` LED Indicator Geometry & Colors**:
  - Shape: Bold **~20° forward-slanted parallelogram** (`width ≈ 5.5 px`, `height ≈ 17 px`, horizontal skew `dx ≈ 6 px`, total bbox `14 × 18 px` including halo).
  - **Online (Normal)**: Core **`#BEF47E` / `#A8FD2D`** with soft green outer bloom (`rgba(168, 253, 45, 0.35)`), steady (`TransAlpha.StopAndFull()`).
  - **Offline / Unpowered**: Core **`#EA3B36` / `#FF4545`** with soft crimson bloom (`rgba(234, 59, 54, 0.45)`), **pulsing/blinking alpha** (`TransAlpha.Begin()` verified in `Signallamp.DoUpdate @ RVA 0x2CFDA4`!).
  - **Warning (e.g., VTM degraded 2–10 Mbps or improper speed-monitor install)**: Yellow/amber `#FFEE45`.
- **Label Typography**:
  - Font: Sans-serif Medium (`weight 500`), **`16 px`** (`cap-H = 17–18 px` at `1080p`), gap from slash right edge to text `≈ 8 px`, inter-item horizontal gap `≈ 26–32 px`, row vertical pitch `= 34 px`.
  - Text color: **`#F2F6FA`** (pure crisp white/off-white) with subtle dark drop shadow (`0 1px 2px rgba(0,0,0,0.85)`). Note: even when a lamp is red/offline, the official client keeps the label crisp white (`#DCE3EC`–`#F2F6FA`), NOT dim unreadable grey!

---

## 5. P-Key Official Login & Settings Modal (`SettingPanel`, `1920 × 1080`)

### 5.1 Exact Pixel Dimensions & Layout (`7v7_p23_img0_2519x1417.jpeg`)
Toggled by pressing **`P`** (`KeyCode.P = 0x70` in `BattlePanel.Update @ 0x3D8004`) and also dismissible via **`P`** or **`ESC`** (`SinglePanel.HideCurrent @ 0x3D831F`).

| Region | X Range (px) | Y Range (px) | W × H (px) | Background / Border / Color Spec |
|---|---:|---:|---:|---|
| **Outer Modal Shell** | `160 .. 1759` | `281 .. 791` | **`1600 × 511`** (~`1600 × 512`) | Surface **`#212121`** (`rgba(33, 33, 33, 0.96)`), corner radius `6px`, deep drop shadow `0 16px 48px rgba(0,0,0,0.75)` |
| **Top Header Bar** | `160 .. 1759` | `281 .. 364` | `1600 × 83` | Surface **`#272727`**, left title **`设置面板`** (`22px` bold `#FFFFFF`) + version string (`12.0.0.91` / `SimMaster Web`, `14px` `#8C939C`), centered **`[一键重置]`** button (`#2E2E2E`, `1px` border `#5A5F66`, `108 × 36 px`) + warning copy **`一键重置所有设置项，请谨慎使用`** (`14px` `#D8DEE6`), right-aligned **`P键关闭面板`** (`14px` `#8C939C`, clickable to close) |
| **4-Column Body Band** | `187 .. 1730` | `364 .. 723` | `1544 × 360` | **4 distinct bordered dark cards** (`1px` border **`#454950`**, `4px` radius, card bg **`#1C1E22`**, internal horizontal gaps `33–37 px`) |
| ↳ **Col 1 Card (`登录`)** | `187 .. 506` | `364 .. 723` | **`320 × 360`** | Padding `20px`:<br>• Title **`登录`** (`16px` bold `#FFFFFF`)<br>• Robot Slot Dropdown (`R1 - Hero`, `284 × 42 px`, bg `#26282D`, chevron `∨`, **disabled/greyed when already logged in** per `SettingPanel_Login.OnLoginStatus @ 0x2BE755`!)<br>• Full-width Cyan-Glow Action Button (`285 × 39 px`, `y = 480 .. 518`, border **`#368A8C` / `#3CA8BC`**, subtle dark-teal radial/linear sheen fill, label **`登录`** when logged out / **`登出`** when logged in)<br>• Centered Status Pill (`#2B2E33`, `4px` radius): green check **`#8AE59D`** + **`已登录`** (when logged in), OR compact red error pill **`登录失败`** / **`登录角色已存在`** ONLY on failure/conflict! |
| ↳ **Col 2 Top Card (`性能设置 ⓘ`)** | `543 .. 902` | `364 .. 529` | **`360 × 166`** | Title **`性能设置`** + `ⓘ` tooltip icon (`每局比赛需设置机器人性能，准备及自检阶段允许修改性能设置，比赛过程中不允许修改...`).<br>• **Hero**: `整机类型` (`远程优先` / etc.) or **Infantry**: `底盘类型` (`血量优先` / `功率优先`) + `17mm发射机构类型` (`冷却优先` / `爆发优先`). Disabled during active match (`SettingPanel_Performance.LockDropDown*`). |
| ↳ **Col 2 Bottom Card (`图传`)** | `543 .. 902` | `561 .. 723` | **`360 × 163`** | `32px` vertical gap below Top Card. Title **`图传`**:<br>• `图传方向`: **`正向 ∨`** / `反向` (active cyan **`#00DBFF`** / `#52DFF5`)<br>• `图传解码方式`: **`自动调节 ∨`** / `强制软解` (cyan `#00DBFF`)<br>• `信道配置`: **`- ∨`** (dark bordered dropdown) |
| ↳ **Col 3 Card (`硬件设置/图形设置`)** | `939 .. 1298` | `364 .. 723` | **`360 × 360`** | Title **`硬件设置/图形设置`**:<br>• `控制灵敏度`: value **`36`** (`1..100`, cyan `#00DBFF`), white circular thumb slider<br>• `音量设置`: value **`50`** (`0..100`, cyan `#00DBFF`)<br>• `背景音量设置`: value **`50`** (`0..100`, cyan `#00DBFF`)<br>• `垂直同步 ⓘ`: **`关闭 ∨`** / `开启` (cyan `#00DBFF`)<br>• `帧率设置`: **`60 FPS ∨`** (`30 FPS` / `60 FPS` / `120 FPS`, white `#FFFFFF`) |
| ↳ **Col 4 Card (`UI 设置/操作设置`)** | `1331 .. 1730` | `365 .. 724` | **`400 × 360`** | Title **`UI 设置/操作设置`**:<br>• `自定义UI`: 2 equal dark-bordered buttons **`[隐藏]`** (`切换显示/隐藏`) and **`[清除]`** (`#2A2D32`, `1px` border `#585E66`, `112 × 36 px`)<br>• `准心显示`: **`显示 ∨`** / `隐藏` (cyan `#00DBFF`)<br>• `小地图设置`: **`显示 ∨`** / `隐藏` (cyan `#00DBFF`)<br>• `显示设置`: **`全屏 ∨`** / `窗口化` (cyan `#00DBFF`)<br>• `键鼠控制指令来源 ⓘ`: **`官方客户端 ∨`** / **`自定义客户端`** (cyan `#00DBFF`; toggles `isOfficialClientControl`) |
| **Bottom Full-Width Status Bar** | `160 .. 1759` | `724 .. 791` | **`1600 × 68`** | Surface **`#181818`**, top `1px` border `#34383F`:<br>• Left: **`图传`** (bold white) + 3 status LEDs (`● 图传串口`, `● 图传USB口`, `● 连接状态`; online `#8AE59D`, offline `#B03D3B`)<br>• Right: `信道模式 -` | `速率 ●` | `温度 -` | `模式 正赛` (or `备赛`) | `信道 -` |

### 5.2 Exact Binary-Verified Defaults & One-Click Reset (`SettingPanel.OnReset @ 0x2BF290` & `SettingPanel_UI.OnReset @ 0x2C7C20`)
- **`控制灵敏度`**: `36` (`0x2BF2A9: float=36`)
- **`音量设置`**: `50` (`0x2BF2CA: float=50`)
- **`背景音量设置`**: `50` (`0x2BF2EB: float=50`)
- **`帧率设置`**: `60 FPS` (`index 1`; options `0 = 30`, `1 = 60`, `2 = 120` @ `OnFrameRateOp 0x2BF080`)
- **`垂直同步`**: `关闭` (`index 0`, `vSyncCount = 0` @ `OnVSyncOp 0x2BF340`)
- **`自定义UI`**: Cleared (`CustomUIRawData.operate_type = 5`)
- **`准心显示`**: `显示` (`+0x201 = 1`)
- **`小地图设置`**: `显示` (`+0x20c = 1`)
- **`键鼠控制指令来源`**: `官方客户端` (`+0x2ea = 1`)
- **`图传方向`**: `正向`; **`性能设置`**: reset to `初始设置` (only allowed in Free/Prep phase).
- **Exact Active/Status Palette from `SettingPanel_UI.Start @ 0x2C9B37`**:
  - `checkedColor` (Cyan active selection): **`#00DBFF`** `(0.00, 0.86, 1.00, 1.00)`
  - `green` (Online / Logged in): **`#8AE59D`** `(0.54, 0.90, 0.615, 1.00)`
  - `red` (Offline / Error): **`#B03D3B`** `(0.69, 0.24, 0.23, 1.00)`

### 5.3 Login Robot Slot List (`Utility.GetRobotIDByLoginIndex @ 0x327460`) & Native `SimMaster` Comparison
- Official 7v7 Student Client dropdown exposes **12 playable robot seats**: Red `1, 2, 3, 4, 6, 7` (`R1-Hero`, `R2-Engineer`, `R3-Standard`, `R4-Standard`, `R6-Aerial`, `R7-Sentry`) and Blue `101, 102, 103, 104, 106, 107` (`B1..B7`).
- **Why users praised native `SimMaster`'s `PlayerSettingsPanelView.axaml`**:
  - Kept the exact official 4-column P-key layout + top header (`一键重置` + `P键关闭面板`) + bottom full-width `图传` telemetry bar (`1140px` compact width — Web should use **`1280–1440px`** or exact **`1600px`** scaled cleanly on 1920×1080 so inner 4 bordered cards match the official proportions without cramped dropdowns!).
  - Added **multiplayer occupied-seat protection** (shows `（当前）` for own seat, disables occupied seats with `（玩家名）`, and only displays a red conflict banner on error — zero clutter during normal login!).
  - **One visual polish to make Web even closer to official**: render the **4 distinct bordered sub-cards** (`Col 1`, `Col 2 Top + Col 2 Bottom`, `Col 3`, `Col 4`) with `1px solid #454950` borders and `#00DBFF` cyan active dropdown values, matching `7v7_p23_img0` 1:1!

---

## 6. Power Rune `F`-Key Interaction & Keyboard Forwarding Conflict Rule (BINARY-PROVED!)

### 6.1 Exact Official `BigRuneStatus` Mechanics (`GameAssembly.dll` RVA `0x3D93C0..0x3DA918`)
1. **Hold Duration**: **`pressMaxTime = 1.0f` seconds** (`BigRuneStatus.Start @ 0x3D96C0: mov dword ptr [rbx + 0x70], 0x3f800000`).
2. **All 7 Visibility & Activation Gates (`BigRuneStatus.Update @ 0x3DA70B..0x3DA8DD`)**:
   - `LoginStatus == 1` (logged in)
   - `selfRobot.status.isOnline != 0` (online)
   - `GameProgressStatus == 5` (match running — in SimMaster practice/waiting, allow Infantry to practice-trigger as well)
   - `selfRobot.robotType == 1` (**Infantry / `RobotType.INFANTRY` ONLY**!)
   - `selfRobot.curHP > 0` (alive)
   - `DataManager.Instance.isMiddleMapShow == 0` (**Big map `M` not open**; also gate out when P-key / Supply modal or text input is focused!)
   - To charge hold: `(small_can_open_times >= 1 || big_can_open_times >= 1) && canEnterActivating == true`
3. **Hold Progress & Command Dispatch**:
   - While holding `KeyCode.F` (`0x66`): `pressKEnterTime += Time.deltaTime`; `ProgressBar.fillAmount = (1.0 - pressKEnterTime) / 1.0` (drains clockwise/vertically from `1 → 0` over 1.0s).
   - At `pressKEnterTime >= 1.0f`: resets timer to `0` and calls `BigRuneStatus.OpenRune()` (`@ 0x3D93C0`), sending Small Rune (`code 3`) or Large Rune (`code 8`) activate command to server.
   - Releasing `F` early immediately resets `isFpressed = false; pressKEnterTime = 0`.
4. **Exact Official Copy (`RMLanguagePack2020.json`) & 3 Visual States (`7v7_p14_img25_826x564.jpeg`)**:
   - **Small Rune (`小能量机关`)**:
     - Unavailable (`0` chances): muted grey (`#AFAFAF` @ 69%, dark `[F]` keycap) — `长按开启小能量机关(0)`
     - Available (`≥1` chance): glowing bright ice-cyan `[F]` keycap + crisp white text — `长按开启小能量机关(1)`
     - Activated / Open: muted `[F]` keycap + crisp white countdown — `已开启,20s后结束`
   - **Large Rune (`大能量机关`)**:
     - Unavailable: `长按开启大能量机关(0) 已激活(N)`
     - Available: `长按开启大能量机关(1) 已激活(N)`
     - Activated / Open: `已开启,20s后结束 已激活(N)` + expands ring-score breakdown table (`平均环数/总臂数`, `不可命中环数`, `第1组..第5组`)
5. **Exact Official Position (`1920 × 1080`, `7v7_p21_img0_2240x1259.jpeg`)**:
   - Left-aligned directly under the Red Roster strip (`x = 0 .. 380`, `y = 193 .. 235`, `H = 42–56 px`), `[F]` keycap box `40 × 40 px` at left (`x ≈ 24`), translucent dark horizontal gradient bar (`rgba(15, 22, 32, 0.85)` fading transparent to the right). *(Note: if top-left room capsule occupies `y = 8..70`, `y = 193` sits cleanly below both Top-Left Capsule and Roster Strip with ZERO overlap!)*

### 6.2 `F`-Key vs Robot Keyboard Forwarding — Exact Binary Truth & Conflict Rule
- **Official Binary Fact (`RobotInput.GetInputStatus @ 0x31B820` + `VideoSerialPortThread2025.OnSendInputStatus @ 0x36C050` + `SerialPortThread.OnSendInputStatus @ 0x292AF0`)**:
  - `RobotInput` polls ALL 16 VT13 keys at **30 Hz (`0.033s`)** unconditionally, mapping `KeyCode.F (0x66)` → **`bit 9 (0x0200)`**.
  - Neither `RobotInput`, nor `VideoSerialPortThread2025`, nor `SerialPortThread` EVER masks out bit 9 (`F`) when `BigRuneStatus.isFpressed == true`.
  - **Simultaneously**, `BigRuneStatus.Update()` ALSO polls `UnityEngine.Input.GetKey(0x66)` independently every frame — **it is NEVER blocked or swallowed by mouse lock / robot driving input!**
- **Why Native `SimMaster` Broke (`MainWindow.Popups.cs:435-441`)**:
  - Native `SimMaster` ran `if (ArenaViewport.TryHandleCapturedMcuKey(e.Key)) { e.Handled = true; return; }` in `PreviewKeyDown`, which **short-circuited and swallowed `Key.F`** whenever MCU mouse capture was active — making Power Rune activation impossible while driving an MCU robot!
- **MANDATORY Web Engineering Rule (Power Rune `F`-Key)**:
  1. **NEVER swallow `KeyF` in viewport/MCU input capture before the Power Rune hold state machine sees it.** When the player is an alive Infantry with an activatable Power Rune (and no modal/chat/big-map open), holding `F` for `1.0s` MUST ALWAYS charge the Power Rune progress indicator and trigger activation!
  2. **Forwarding policy for VT13 bit 9 (`F`)**:
     - **Default (Strict Official Parity)**: Match `GameAssembly.dll` — **dual-dispatch** `KeyF` to both `BigRuneStatus` (1.0s hold trigger) and the 30 Hz VT13 keyboard bitmask (`1 << 9`), EXCEPT when a modal (`P`/`O`/`I`/`H`/`M`/ESC menu) or `<input>` has focus (where neither fires).
     - **Non-Infantry / Rune Unavailable**: `BigRuneStatus` is inactive/hidden, so `KeyF` flows purely to VT13 bit 9 (`1 << 9`) with zero interference.
     - *(If the product later wants an optional "suppress robot `F` while holding to trigger Rune" toggle for custom firmware convenience, keep it strictly opt-in and scoped ONLY to `isInfantry && runeCanActivate && isHoldingF`, never blocking `BigRuneStatus`!)*

---

## 7. Spectator vs Logged-In Player Selection Box & HUD Visibility Spec

| Behavior | Official Student Client (`12.0.0.213`) | `SimMaster` Web Requirement |
|---|---|---|
| **Spectator / OB Role Exists?** | **No** — `Utility.GetRobotIDByLoginIndex` only supports the 12 playable seats (`R1..R7`, `B1..B7`). | **Yes** (`Spectator` seat is a SimMaster simulator extension for free-camera / multi-robot observation). |
| **Top Roster Card Selection Frame** | Never shown (cards are read-only status indicators). | • **Logged-in Player**: **STRICTLY ZERO selection border** (`selectedSlot = null`); left-clicking a Roster card MUST NOT switch/attach camera, and `Tab` MUST NOT cycle spectate targets (in official client, `Tab` holds open the Match Stats scoreboard overlay!).<br>• **Spectator**: Clicking a Roster card (or spectator-cycle hotkey) attaches camera and draws an **outer rectangular cyan selection frame** (`#36EEFF` `1.6px` border + `#5500E5FF` `3.4px` outer glow + `#1C00E5FF` tint fill) wrapping the **entire outer card bounding box** (NEVER tracing the inner slanted trapezoid!). Switching back to FreeFly / Broadcast / TopDown clears selection immediately. |
| **Top Roster Card Hover** | N/A | Outer subtle ice-white rectangular frame (`#D8E6F5FF` `1.35px`) + clean 2-line hover tooltip (Line 1: Robot Name + Lv + HP; Line 2: Player Name + RTT or `未上线`/`已离线`). |
| **Bottom-Left `MyRobotPanel` (Avatar, HP, Buffer, 2-Row Module Strip)** | Always visible when logged in. | Visible **ONLY when logged into a robot seat** (`localSlot !== Spectator`). Hidden in Spectator mode. |
| **Bottom-Left System / Robot Log Boxes** | Always visible in Arena. | Visible in Arena; System box (`系统`) shows timestamped match events (`M:SS`), Robot box (`机器人`) shows robot-to-robot messages (empty clean frame when none). |

---

## 8. Concise Drift Audit: Native `SimMaster` vs Official 2026 (Checklist for `SimMaster-Web`)

| Area | What Native `SimMaster` Got Right (KEEP) | What Drifted from Official 2026 (FIX IN WEB) |
|---|---|---|
| **P-Key Settings Modal** | 4-column structure (`登录` / `性能+图传` / `硬件+图形` / `UI+操作`), top header (`一键重置` + `P键关闭面板`), bottom full-width `图传` LED/telemetry bar, occupied-slot protection & clean status pill | Render **4 distinct `1px #454950` bordered inner cards** (`320 / 360 / 360 / 400` ratio inside `1600×512` design frame), use exact cyan `#00DBFF` active values & `#368A8C` teal-glow login button |
| **Bottom-Left Module Strip** | Borderless 2-row slanted `/` glowing green/red LEDs, crisp white text with drop shadow | **FIX LABEL**: Change Row 1 item 3 from `自定义客户端` → **`自定义控制器`** (`Noun_CC`); keep `自定义客户端` strictly inside P-key `键鼠控制指令来源`; add soft pulsing alpha on offline red slashes (`TransAlpha`) |
| **Bottom-Left Log Boxes** | Separate `系统` and `机器人` vertical-tab stacked boxes, 4-line cap | Match exact `460px` (`32px` tab + `428px` box) × `124px` height, `9px` gap, official `BattleMessage` hexes (`#FFFFFF` / `#A8FD2D` / `#FFEE45` / `#FF4545`), and **`M:SS` match-clock timestamps** |
| **Bottom-Right Minimap** | Exact RMUC terrain topology + live robot markers + camera cone | Remove bloated `RMUC 7V7 收起` card header; render **frameless `400 × 214 px` (28:15)** minimap at `(right: 61px, bottom: 94px)` directly above the `触发 / 控制` input strip |
| **Top Scoreboard** | Flush at `y = 0`, 3-compartment brushed metallic plate, slanted Base HP & Outpost bars, centered dual Economy + Fortress hex bar | Ensure Row 2 central Economy + Fortress / Control Degree bay fits cleanly within `x = 765..1155` (`y = 115..168`, center `y = 142`) with `120px` Roster card pitch (`W ≈ 108 × 69`) and zero overlap |
| **Power Rune `F`-Key** | `1.0s` hold timer, draining sweep progress on `F` keycap, large-rune 5-group ring table | **FIX SWALLOW BUG**: Never let MCU viewport key capture swallow `KeyF` before `BigRuneStatus`! Dual-dispatch `KeyF` cleanly to both Power Rune hold logic (Infantry only, when activatable & no modal/map open) and VT13 bit 9 (`0x0200`) |
| **Spectator vs Player Selection** | `SetSelectedCard` forces `null` for logged-in player; outer cyan box only for Spectator | Preserve exact separation in Web; also keep `Tab` as official Match Stats scoreboard when logged in (only cycle spectate targets in Spectator mode) |
