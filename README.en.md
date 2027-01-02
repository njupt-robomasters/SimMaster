<div align="center">

<p>
  <picture><source media="(prefers-color-scheme: dark)" srcset="web/src/assets/images/brand/simmaster-wordmark-white.svg" /><img src="web/src/assets/images/brand/simmaster-wordmark.svg" alt="SimMaster" width="288" align="center" /></picture>&nbsp;&nbsp;&nbsp;<strong>×</strong>&nbsp;&nbsp;&nbsp;<picture><source media="(prefers-color-scheme: dark)" srcset="web/src/assets/images/brand/luoma-logo-white.svg" /><img src="web/src/assets/images/brand/luoma-logo.svg" alt="LuoMa" height="48" align="center" /></picture>
</p>

<h2>Full-Stack RoboMaster Simulator<br /><sub>Arena Combat · MCU · Algorithm Simulation</sub></h2>

Open-source **RoboMaster 2027** 3D simulator covering **Direct Play · Real MCU · Auto-Aim · Navigation**.<br />
Play 3D multiplayer directly in your browser, or run real STM32 firmware with virtual cameras, serial, and LiDAR on desktop.

<p>
  <a href="https://simmaster.app/"><img src="https://img.shields.io/badge/web%20demo-simmaster.app-2ea44f?style=flat" alt="Web Demo" /></a>
  <a href="https://github.com/njupt-robomasters/SimMaster/releases"><img src="https://img.shields.io/badge/desktop-Windows%20%7C%20Linux%20%7C%20macOS-0969da?style=flat" alt="Desktop Downloads" /></a>
  <a href="https://github.com/njupt-robomasters/SimMaster/releases"><img src="https://img.shields.io/github/v/release/njupt-robomasters/SimMaster?include_prereleases&label=version&color=blue&style=flat" alt="Latest Release" /></a>
  <a href="#licenses--credits"><img src="https://img.shields.io/badge/license-MIT%20%2F%20GPL--2.0%2B%20%2F%20CC%20BY--NC--SA%204.0-brightgreen?style=flat" alt="License" /></a>
</p>

<p>
  <a href="https://simmaster.app/"><strong>Web Demo</strong></a> ·
  <a href="https://github.com/njupt-robomasters/SimMaster/releases"><strong>Download Desktop</strong></a> ·
  <a href="#four-simulation-capabilities">Capabilities</a> ·
  <a href="#arenas--dual-rendering-engines">Arenas &amp; Visuals</a> ·
  <a href="#built-in-robots--roadmap">Robots &amp; Roadmap</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#documentation">Docs</a> ·
  <a href="#licenses--credits">Licenses</a> ·
  <a href="README.md"><strong>简体中文</strong></a>
</p>

<br />

<img src="docs/assets/showcase-web-gameplay.jpg" alt="SimMaster RMUC 2027 7V7 live raster simulation with third-person view and official HUD" width="100%" />

<sub><strong>RMUC 2027 7V7 Live Gameplay</strong> — Real-time physics driving a wheel-legged infantry robot, articulated Power Rune, and 1:1 official player HUD</sub>

</div>

---

## Four Simulation Capabilities

One shared 3D arena and official 2027 referee ruleset lets operators, embedded engineers, vision, and navigation teams iterate in parallel—even before physical robots or arenas are ready:

### 1. Direct Gameplay & Online Multiplayer

- Play with keyboard/mouse, gamepads, or touch controls across 7V7 / 3V3 / 1V1 / Flat Lab arenas with full 2027 referee rules.
- Host account-free WebRTC multiplayer rooms with spectator seats, team formations, and configurable fairness rules for scrimmages and operator training.

<div align="center">
  <img src="docs/assets/showcase-match-setup.jpg" alt="SimMaster arena selection and online multiplayer room configuration" width="100%" />
  <sub><strong>Arena Selection &amp; Multiplayer Setup</strong> · Switch all four 2027 arenas, enable online rooms, and customize match fairness rules</sub>
</div>

### 2. Real MCU Firmware Simulation (Embedded HIL)

- Execute real STM32F407 / H723 `.elf` binaries in 1 kHz lockstep with native MuJoCo physics, emulating CAN / FDCAN, IMU, power rails, and referee UART links.
- Includes a virtual VT13 controller, firmware `0x0301` custom HUD rendering, OpenOCD virtual SWD / GDB step-debugging, and a 100 Hz multi-channel oscilloscope.

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/showcase-mcu-hil.jpg" alt="Dual STM32 firmware running live with custom 0x0301 HUD, virtual VT13 controller, and SWD controls" width="100%" />
      <br />
      <sub><strong>Live MCU Execution &amp; Virtual VT13</strong><br />Dual-board HIL · Custom 0x0301 HUD · Virtual VT13 · SWD / OpenOCD</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/showcase-oscilloscope.jpg" alt="100 Hz multi-channel real-time oscilloscope paired with virtual VT13 controller" width="100%" />
      <br />
      <sub><strong>100 Hz Real-Time Oscilloscope</strong><br />Live gimbal, wheel &amp; power traces · Normalized view · CSV export</sub>
    </td>
  </tr>
</table>

### 3. Auto-Aim Vision Closed Loop

- Renders a dedicated low-exposure virtual industrial camera exposed over USB/IP as standard Hikvision U3V and UVC devices with live GenICam exposure/gain sync.
- Connects directly to Linux / WSL2 / Docker vision pipelines and feeds target commands back over virtual USB CDC serial for end-to-end ballistic verification.

<div align="center">
  <img src="docs/assets/showcase-aimbot-camera.jpg" alt="Left: standard FPV camera; Right: low-exposure virtual industrial camera output" width="100%" />
  <sub><strong>Standard FPV Feed (Left) vs Low-Exposure Industrial Camera (Right)</strong> · Isolating illuminated Power Rune &amp; armor light bars</sub>
</div>

### 4. LiDAR SLAM & Autonomous Navigation

- Streams real-time 3D arena ray-cast point clouds and 200 Hz IMU packets over standard Livox MID-360 UDP directly into team SLAM and planning stacks.
- Sends velocity commands back to the emulated MCU over virtual serial to validate mapping, relocalization, ramp climbing, and tunnel traversal.

<div align="center">
  <img src="docs/assets/showcase-lidar-navigation.jpg" alt="Left: Folding Tunnel Sentry in RMUC 2027 arena; Right: real-time MID-360 3D point cloud scan" width="100%" />
  <sub><strong>Tunnel Sentry in RMUC 2027 (Left) vs Real-Time MID-360 3D Point Cloud (Right)</strong> · 10 Hz scan &amp; 200 Hz IMU stream</sub>
</div>

---

## Arenas & Dual Rendering Engines

### Official 2027 Arenas (7V7 / 3V3 / 1V1)

Ships with **RMUC 2027 7V7**, **RMUL 2027 3V3**, **RMUL 2027 1V1**, and **Flat Lab** arenas, complete with 2027 referee rules and articulated props including the Power Rune, Tech Core, Base, Outpost, and Dart Station.

<table>
  <tr>
    <td width="33.3%" align="center">
      <img src="docs/assets/showcase-rt-arena.jpg" alt="RMUC 2027 7V7 Arena in Hardware Ray Tracing" width="100%" />
      <br />
      <sub><strong>RMUC 2027 7V7</strong><br />Broadcast Overview · Full Articulated Props</sub>
    </td>
    <td width="33.3%" align="center">
      <img src="docs/assets/showcase-arena-3v3.jpg" alt="RMUL 2027 3V3 Arena in Hardware Ray Tracing" width="100%" />
      <br />
      <sub><strong>RMUL 2027 3V3</strong><br />Central Buff Zone &amp; Elevated Terraces</sub>
    </td>
    <td width="33.3%" align="center">
      <img src="docs/assets/showcase-arena-1v1.jpg" alt="RMUL 2027 1V1 Arena in Hardware Ray Tracing" width="100%" />
      <br />
      <sub><strong>RMUL 2027 1V1</strong><br />Duel Arena &amp; Symmetric Cover</sub>
    </td>
  </tr>
</table>

### Raster & Hardware Ray Tracing · Multi-Camera Views

Switch seamlessly between first-person, third-person, broadcast, top-down, and free-fly views. Both Web and Desktop editions provide **WebGPU / WebGL2 real-time rasterization**; the Desktop app and browsers paired with the standalone engine can hot-switch to the native **Ray Tracing renderer** (D3D12 on Windows, Vulkan on Linux, Metal on Apple Silicon macOS 14+; hardware ray tracing depends on GPU support).

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/showcase-fpv-raster.jpg" alt="First-Person View in Real-Time Raster Engine with official HUD" width="100%" />
      <br />
      <sub><strong>Real-Time Raster · First-Person Camera</strong> · 1:1 Official Aim Reticle &amp; Minimap HUD</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/assets/showcase-rt-power-rune.jpg" alt="Hardware Ray-Traced RMUC 2027 Power Rune, Tech Core, and Base close-up" width="100%" />
      <br />
      <sub><strong>Hardware Ray Tracing · Dynamic Props &amp; PBR Lighting</strong> · Power Rune, Tech Core &amp; Base</sub>
    </td>
  </tr>
</table>

---

## Built-in Robots & Roadmap

### Two Built-in Open-Source Robots

Ships with two high-fidelity open-source configurations ready for direct play, real STM32 firmware simulation, and vision/LiDAR testing (see the [MCU & Sensors Guide](docs/mcu-and-sensors-guide.md) for board wiring and factory firmware controls):

<div align="center">
  <img src="docs/assets/showcase-robots.jpg" alt="SimMaster Built-in Open-Source Robots: Wheel-Legged Infantry (left) and Folding Tunnel Sentry (right)" width="100%" />
  <sub><strong>Left: Wheel-Legged Infantry</strong> · <strong>Right: Folding Tunnel Sentry</strong></sub>
</div>

<br />

- **Wheel-Legged Infantry**: Symmetric five-bar legs with 3 height presets, jump, and spin-top; emulated dual STM32F407 Type-C boards, 17mm launcher, gimbal industrial camera, and top LiDAR.
- **Folding Tunnel Sentry**: Omni chassis with 4-wheel independent suspension and folding dual-gimbal; emulated STM32H723 MC02 mainboard, gimbal industrial camera, and 15° pitched MID-360 LiDAR.

### Import a Custom Robot

Drag a [robot ZIP](docs/robot-package-guide.md) into the solo setup or robot controls panel. Once in the arena, press `P` to take a seat and select the robot before the match starts. Import it again after reloading the page.

Direct control and spectating use the body package, which includes the model, materials, physics, moving joints and sensor mounts. Add `local/` for MCU configuration and firmware. In multiplayer, each participant imports the same body under the same profile ID. The room never sends ZIP files or firmware to other players.

### Roadmap

- **Additional Official Robot Classes**: Expand built-in templates to Hero, Engineer, and additional MCU board families.
- **Sim2Real Sensors & Autonomous Decision**: Advance 905 nm LiDAR reflectivity / optical camera calibration and end-to-end RL decision simulation support.

---

## Quick Start

### Option 1: Play in Your Browser (Zero Install)

Launch the Web edition directly for instant 2027 arenas, physics simulation, and WebRTC multiplayer (keyboard/mouse, gamepads, touch controls, and offline caching):

> **[Open SimMaster Online → `https://simmaster.app/`][web-demo]**

Other web channels:

- Pre-release: [preview.simmaster.app](https://preview.simmaster.app/)
- Latest `master` build: [canary.simmaster.app](https://canary.simmaster.app/)
- Mirror: [simmaster.pages.dev](https://simmaster.pages.dev/)

### Option 2: Download Portable Desktop Edition

Download the portable archive for your platform from **[GitHub Releases][releases]**, extract, and launch for real STM32 simulation, live oscilloscope, algorithm peripherals, and hardware ray tracing:

- **Windows (`x64`)**: Extract `SimMaster-Desktop-<version>-windows-x64.zip` and run **`SimMaster.exe`**
- **Linux (`x64`)**: Extract `SimMaster-Desktop-<version>-linux-x64.zip` and run **`./SimMaster`**
- **macOS (Apple Silicon)**: Extract `SimMaster-Desktop-<version>-macos-arm64.zip` and open **`SimMaster.app`**

**Notes & Checksums**:

- Open **Robot & Control → MCU Simulation** inside the arena to run factory firmware and enable virtual SWD for external OpenOCD / EmberProbe debugging. USB/IP camera & serial mounting supports Windows (WSL2) and native Linux.
- Each release also provides the static site archive `SimMaster-Web-<version>.zip` and `SHA256SUMS.txt` for verification.
- All platforms share one [QEMU corresponding source archive](https://github.com/njupt-robomasters/SimMaster/releases/tag/qemu-sources) (`SimMaster-QEMU-Source-<sourceHash8>.zip`), linked from the release notes and the header of `licenses/qemu.txt`.

<details>
<summary><strong>Advanced: Browser + Standalone Engine / Build from Source</strong></summary>

#### Option 3: Browser + Standalone Local Engine

1. Download `SimMaster-Engine-<version>-<rid>.zip` from [GitHub Releases][releases] and extract it to a writable folder.
2. Double-click to launch:
   - **Windows**: `SimMaster.Engine.exe`
   - **Linux**: `SimMaster.Engine`
   - **macOS**: `SimMaster Engine.app`
   First launch registers the path and opens the [Web edition][web-demo] (keep the extracted folder intact).
3. Click **Connect local engine** in the browser; if blocked after an idle shutdown, start the engine manually and click retry.

Terminal usage:

```bash
./SimMaster.Engine serve       # Windows: .\SimMaster.Engine.exe serve (loopback by default)
./SimMaster.Engine doctor      # Peripheral & environment diagnostics (--menu for interactive)
```

> See [Standalone Engine CLI](docs/engine-cli.md) and [MCU & Sensors Guide](docs/mcu-and-sensors-guide.md) for ports, offline assets, and LAN pairing.

#### Option 4: Run & Build from Source

- **Web**: **Node.js 22+** and **`pnpm` 9+**.
- **Native Engine / Renderer**: **C++20, CMake, and Ninja** (QEMU also requires its platform build toolchain; see [Build Instructions](docs/specs/MCU-DESKTOP.md#开发机组装)).

```bash
git clone https://github.com/njupt-robomasters/SimMaster.git
cd SimMaster
./SimMaster.sh setup web       # Windows: .\SimMaster.ps1 (web | desktop | engine | all)
./SimMaster.sh web --dev       # Start Web dev server (desktop --dev for Electron, doctor to inspect)
./SimMaster.sh ci web          # Run shared local/cloud CI checks (use build to package)
```

> Run `.\SimMaster.ps1` or `./SimMaster.sh` with no arguments to open the interactive developer menu.

</details>

---

## Documentation

*(Technical documentation under `docs/` is maintained in Chinese.)*

### Guides

- **[MCU & Algorithm Sensors Guide](docs/mcu-and-sensors-guide.md)** — Standalone engine, 1 kHz firmware HIL, OpenOCD / EmberProbe debugging, virtual cameras/serial & MID-360
- **[Standalone Engine CLI](docs/engine-cli.md)** — Launch, ports, LAN pairing, and headless HTTP/WebSocket integration
- **[WebRTC Multiplayer Guide](docs/multiplayer-webrtc-guide.md)** — Account-free identity, public lobby discovery, and P2P/TURN setup
- **[Custom Robot Package Guide](docs/robot-package-guide.md)** — Body layers, physics assets, and optional local ECU extensions
- **[CAD Offline Pipeline](cad/README.md)** — Official 2027 STEP verification, mesh compression, and collision generation

### Architecture & Specs

- **[Architecture Map](docs/ARCHITECTURE-MAP.md)** · **[System Diagrams](docs/ARCHITECTURE-DIAGRAMS.md)** — Repository layout, data flow, and CI/release workflows
- **[Specifications & Contracts (`docs/specs/`)](docs/specs/ARCHITECTURE-CONTRACT.md)** — Cross-module contracts, 2027 rules audit, rendering specs, bug dossier & E2E matrix
- **[Domain Conventions (`docs/conventions/`)](docs/conventions/)** — Maintenance guardrails across Desktop, Engine, HUD, Net, Physics, and Render

### Proposals (RFCs)

- **[Design Proposals (`docs/rfcs/`)](docs/rfcs/)** — 905 nm LiDAR & camera calibration, RL autonomous decision, auto-broadcasting, and community plugins

---

## Licenses & Credits

- **Source Code**: Licensed under the [MIT License](LICENSE) unless noted otherwise; QEMU 9.2.4 and marked [STM32 machine sources](backend/qemu/) use **GPL-2.0-or-later**. See [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md) for full component notices.
- **Derivative 3D Assets**: Built-in arena and robot models are adapted from the open-source works below under [**CC BY-NC-SA 4.0**](https://creativecommons.org/licenses/by-nc-sa/4.0/) (Attribution-NonCommercial-ShareAlike), with selected motor, mechanical, and ECU adjustments for simulation.
- **Authorized Background Music**: Background track *Robot Heart* (《机甲之心》) by **South China University of Technology · South China Tigers · RoboSouls**, used with authorization for non-commercial simulation.

| Category | Original / Authorized Work | Authors / Teams | Source / License |
| :--- | :--- | :--- | :--- |
| **Official Arena** | `RMU 2027 场地图纸 & 可移动道具开源` | DJI / RoboMaster Organizing Committee | [BBS #1970956](https://bbs.robomaster.com/article/1970956) |
| **Wheel-Legged Infantry** | `【RM2026-串联腿步兵机械结构开源】` | NJU Jincheng College · Born of Fire | [BBS #1938192](https://bbs.robomaster.com/article/1938192) |
| **Tunnel Sentry** | `【RM2026-元胤哨兵机器人机械结构开源】` | South China Univ. of Tech. · South China Tigers | [BBS #1969791](https://bbs.robomaster.com/article/1969791) |
| **Background Music** | *Robot Heart* (《机甲之心》) | South China Univ. of Tech. · South China Tigers · RoboSouls | Used with permission |

<sub>Notice: RoboMaster / RMUC / RMUL names and official marks belong to SZ DJI Technology Co., Ltd. / RoboMaster Organizing Committee. SimMaster is an independent non-commercial open-source community project.</sub>

---

<div align="center">

Issues, Pull Requests, and feedback from teams are warmly welcome!<br />
If SimMaster helps your team prepare for the season, consider giving it a **Star**.

</div>

[web-demo]: https://simmaster.app/
[releases]: https://github.com/njupt-robomasters/SimMaster/releases
