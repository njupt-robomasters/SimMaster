<div align="center">

<img src="desktop/resources/icon.png" alt="SimMaster" width="92" height="92" />

<h2><picture><source media="(prefers-color-scheme: dark)" srcset="assets/images/brand/wordmark-white.svg" /><img src="assets/images/brand/wordmark.svg" alt="SimMaster" width="206" align="top" /></picture>&nbsp;&nbsp;Full-Stack RoboMaster Simulator</h2>

<strong>Arena Combat · MCU · Algorithm Simulation</strong><br /><br />

Open-source **RoboMaster 2027** 3D full-stack simulator covering **Direct Play · MCU · Auto-Aim · Navigation**.<br />
Play 3D multiplayer in your browser, or run real STM32 firmware with virtual cameras, serial, and LiDAR on desktop.

<p>
  <a href="https://preview.simmaster.app/"><img src="https://img.shields.io/badge/web%20demo-preview.simmaster.app-2ea44f?style=flat" alt="Web Demo" /></a>
  <a href="https://github.com/njupt-robomasters/SimMaster/releases"><img src="https://img.shields.io/badge/desktop-Windows%20%7C%20Linux%20%7C%20macOS-0969da?style=flat" alt="Desktop Downloads" /></a>
  <a href="https://github.com/njupt-robomasters/SimMaster/releases"><img src="https://img.shields.io/github/v/release/njupt-robomasters/SimMaster?include_prereleases&label=version&color=blue&style=flat" alt="Latest Release" /></a>
  <a href="#licenses--credits"><img src="https://img.shields.io/badge/license-MIT%20%2F%20GPL--2.0%2B%20%2F%20CC%20BY--NC--SA%204.0-brightgreen?style=flat" alt="License" /></a>
</p>

<p>
  <a href="https://preview.simmaster.app/"><strong>Web Demo</strong></a> ·
  <a href="https://github.com/njupt-robomasters/SimMaster/releases"><strong>Download Desktop</strong></a> ·
  <a href="#arenas--dual-rendering-engines">Arenas &amp; Visuals</a> ·
  <a href="#built-in-open-source-robots">Robots</a> ·
  <a href="#four-simulation-workflows">Workflows</a> ·
  <a href="#roadmap">Roadmap</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#documentation">Docs</a> ·
  <a href="#licenses--credits">Licenses</a> ·
  <a href="README.md"><strong>简体中文</strong></a>
</p>

<br />

<img src="docs/assets/showcase-web-gameplay.jpg" alt="SimMaster RMUC 2027 7V7 live raster simulation with third-person view and official HUD" width="100%" />

<sub><strong>Web Real-Time Raster · Third-Person View</strong> — Live physics driving a wheel-legged infantry robot, active Power Rune, and 1:1 official RMUC 2027 HUD</sub>

</div>

---

## Arenas & Dual Rendering Engines

### Official 2027 Arenas (7V7 / 3V3 / 1V1)

Ships with **RMUC 2027 7V7**, **RMUL 2027 3V3**, **RMUL 2027 1V1**, and **Flat Lab** arenas, complete with 2027 referee rules and articulated arena props including the Power Rune, Tech Core, Base, Outpost, and Dart Station.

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

Switch between first-person, third-person, broadcast, top-down, and free-fly views. Both the Web and Desktop editions provide **WebGPU / WebGL2 real-time rasterization**; the Desktop app and browsers connected to the standalone engine can also hot-switch to the **Ray Tracing renderer** (D3D12 on Windows, Vulkan on Linux, Metal on Apple Silicon macOS 14+; hardware ray tracing depends on GPU support).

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

## Built-in Open-Source Robots

Ships with two production-ready open-source robot configurations ready for direct play, real STM32 firmware simulation, and vision/LiDAR algorithm closed-loop testing. **Custom team robot asset packages are not yet supported** and are planned on our [Roadmap](#roadmap).

<div align="center">
  <img src="docs/assets/showcase-robots.jpg" alt="SimMaster Built-in Open-Source Robots: Wheel-Legged Infantry (left) and Folding Tunnel Sentry (right)" width="100%" />
  <sub><strong>Left: Wheel-Legged Infantry</strong> · <strong>Right: Folding Tunnel Sentry</strong></sub>
</div>

<br />

| Robot | Emulated MCU Architecture | Key Mechanisms & Peripherals |
| :--- | :--- | :--- |
| **Wheel-Legged Infantry** | Dual STM32F407 Type-C boards (upper & lower)<br>RC, referee UART, and algorithm virtual serial links | Symmetric five-bar legs, 3 height presets, jump & spin-top, 17mm launcher, gimbal industrial camera, top LiDAR |
| **Folding Tunnel Sentry** | Single STM32H723 MC02 mainboard<br>RC, CAN referee relay, and dual algorithm virtual serial links | Omni chassis, folding dual-gimbal, 4-wheel independent suspension, gimbal industrial camera, 15° pitched MID-360 LiDAR |

> For detailed board wiring, factory firmware controls, and debugging setup, see the **[MCU & Algorithm Sensors Guide](docs/mcu-and-sensors-guide.md)**.

---

## Four Simulation Workflows

One shared 3D arena and official 2027 referee ruleset connects direct gameplay, real STM32 firmware execution, and vision/navigation closed-loop testing:

| Workflow | Runtime | Key Capabilities | Typical Use Cases |
| :--- | :--- | :--- | :--- |
| **Direct Gameplay** | Web / Desktop | Keyboard/Mouse, Gamepad & Touch controls, live physics with 2027 referee rules, and WebRTC peer-to-peer multiplayer | 7V7 / 3V3 / 1V1 scrimmages, operator training, zero-install online rooms |
| **MCU Firmware** | Desktop / Browser + Standalone Engine | Real STM32F407 / H723 `.elf` binaries in 1 kHz physics lockstep, virtual VT13 & referee links, OpenOCD SWD/GDB debugging, and 100 Hz live oscilloscope | Run real embedded firmware without physical hardware, step-debug in IDE, tune controllers |
| **Auto-Aim Vision** | Desktop or Engine → Linux / WSL2 / Docker | Low-exposure industrial camera rendering exposed via USB/IP as virtual Hikvision U3V & UVC cameras, with USB CDC serial feedback to MCU | Armor detection, target prediction, exposure control & ballistic closed-loop tuning |
| **SLAM Navigation** | Desktop or Engine → Linux / WSL2 / Docker | Real-time 3D arena point cloud & IMU streamed over standard Livox MID-360 UDP, with USB CDC chassis commands | Mapping, relocalization, tunnel/ramp planning & autonomous sentry validation |

---

## Roadmap

- **Custom Team Robot Asset Packages**: Standardized workflow for teams to author and import custom mechanical models, physics parameters, sensor mounts, and firmware configurations.
- **Additional Official Robot Classes**: Expand built-in configurations to Hero, Engineer, and additional MCU board templates.
- **Sim2Real Sensors & Autonomous Decision**: Continue 905 nm LiDAR reflectivity / optical camera calibration and end-to-end RL decision simulation support.

---

## Quick Start

### Option 1: Play in Your Browser (Zero Install)

Launch the Web edition directly for instant 3D arenas, physics simulation, and WebRTC multiplayer (keyboard/mouse, gamepads, touch controls, and offline asset caching):

> **[Open SimMaster Web → `https://preview.simmaster.app/`][web-demo]**
> <sub>Latest `master` build: <a href="https://canary.simmaster.app/"><code>canary.simmaster.app</code></a> (stable releases publish to <code>simmaster.app</code>; mirror: <a href="https://preview.simmaster.pages.dev/"><code>preview.simmaster.pages.dev</code></a>)</sub>

### Option 2: Download Portable Desktop Edition

Find published builds on **[GitHub Releases][releases]** and local builds in `release/dist/`. Verify the archive against `SHA256SUMS.txt` before extracting it.

- **Windows (`x64`)**: Extract `SimMaster-<version>-windows-x64.zip` and run **`SimMaster.exe`**
- **Linux (`x64`)**: Extract `SimMaster-<version>-linux-x64.zip` and run **`./SimMaster`**
- **macOS (Apple Silicon)**: Extract `SimMaster-<version>-macos-arm64.zip` and open **`SimMaster.app`**

Under **Robot & Control → MCU simulation**, QEMU runs real firmware with virtual OpenOCD debugging. USB/IP mounting requires Windows or Linux. Desktop data lives in `user_data/` beside the executable or Mac app bundle (or `~/Library/Application Support/SimMaster/<version>/` on a read-only Mac volume).

### Option 3: Browser + Standalone Local Engine

1. Download `SimMaster-Engine-<version>-<rid>.zip` (`windows-x64`, `linux-x64`, or `macos-arm64`) from [GitHub Releases][releases], verify `SHA256SUMS.txt`, and extract it to a writable directory.
2. Open the [Web edition][web-demo], then run `.\SimMaster.Engine.exe` (Windows) or `./SimMaster.Engine` (Linux / macOS) in the extracted folder.
3. Click **Connect local engine** on the Web main menu to enable MCU simulation, debugging, and hardware ray tracing right inside your browser.

The standalone engine ships with runtimes only and syncs arena/robot assets from your browser on demand (see [offline preparation](docs/mcu-and-sensors-guide.md#离线使用与资产同步)). Accompanying `*-qemu-source.zip` archives are for source inspection and rebuilding QEMU only.

### Option 4: Run & Build from Source

Prerequisites: **Node.js 22+** and **`pnpm` 9+** (add **C++20, CMake, Ninja, and Python 3** for desktop/engine builds, **Python 3.10+** for WSL2/Linux peripheral checks).

```bash
git clone https://github.com/njupt-robomasters/SimMaster.git
cd SimMaster
./SimMaster.sh setup web       # Use .\SimMaster.ps1 on Windows (web | desktop | engine | all)
./SimMaster.sh web --dev       # Start Web dev server (desktop --dev for Electron, doctor for env check)
./SimMaster.sh ci web          # Run shared local/cloud CI checks (use build to package)
```

> Run `.\SimMaster.ps1` / `./SimMaster.sh` with no arguments to open the interactive menu. For WSL2/Linux virtual camera, serial, and LiDAR checks, run `python3 SimSensors.py` (see the [MCU & Sensors Guide](docs/mcu-and-sensors-guide.md)).

---

## Documentation

| Guide | Overview |
| :--- | :--- |
| **[Architecture Map & Contracts](docs/ARCHITECTURE-MAP.md)** | Full-repo Markmap, [Mermaid topology & CI/PR workflows](docs/ARCHITECTURE-DIAGRAMS.md), [hard contracts](docs/specs/ARCHITECTURE-CONTRACT.md) & [RFCs](docs/rfcs/) |
| **[MCU & Algorithm Sensors Guide](docs/mcu-and-sensors-guide.md)** | Standalone engine, offline assets, LAN pairing, 1 kHz QEMU, OpenOCD SWD/GDB, virtual cameras/serial & MID-360 |
| **[WebRTC Multiplayer Guide](docs/multiplayer-webrtc-guide.md)** | Zero-account PKCS#8 identity, MQTT/Nostr relays, STUN diagnostics & self-hosted TURN |
| **[CAD Offline Pipeline](cad/README.md)** | Official 2027 STEP checksums, mesh tessellation & collision generation |
| **[Internal Robot Package Spec](docs/robot-package-guide.md)** | Internal coordinate & manifest reference (team custom asset package import is planned on our Roadmap) |

---

## Licenses & Credits

- **Code and original documentation** use the [MIT License](LICENSE) unless marked otherwise. **GPL-2.0-or-later** covers the QEMU 9.2.4 executable and the [STM32 machine sources](backend/qemu-mcu/) bearing that identifier. See [third-party notices](THIRD-PARTY-LICENSES.md) for source archives and component licenses.
- **3D arena & robot derivative assets**: adapted from the open-source works below under **[CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)** (Attribution-NonCommercial-ShareAlike). Both built-in robots have **modified motor models, gear ratios, selected mechanical details, and sensor/MCU configurations** for simulation and bundled firmware—they are not 1:1 stock hardware of the original teams; refer to the robot manifests in this repository for exact simulation parameters.

| Category | Original Open-Source Work | Authors / Teams | Source |
| :--- | :--- | :--- | :--- |
| **Official Arena** | `RMU 2027 场地图纸 & 可移动道具开源` | DJI / RoboMaster Organizing Committee | [BBS #1970956](https://bbs.robomaster.com/article/1970956) |
| **Wheel-Legged Infantry** | `【RM2026-串联腿步兵机械结构开源】` | NJU Jincheng College · Born of Fire | [BBS #1938192](https://bbs.robomaster.com/article/1938192) |
| **Tunnel Sentry** | `【RM2026-元胤哨兵机器人机械结构开源】` | South China Univ. of Tech. · South China Tigers | [BBS #1969791](https://bbs.robomaster.com/article/1969791) |

<sub>Notice: RoboMaster / RMUC / RMUL names and official marks belong to SZ DJI Technology Co., Ltd. / RoboMaster Organizing Committee. SimMaster is an independent non-commercial open-source community project.</sub>

---

<div align="center">

Issues, Pull Requests, and feedback from teams are warmly welcome!<br />
If SimMaster helps your team prepare for the season, consider giving it a **Star**.

</div>

[web-demo]: https://preview.simmaster.app/
[releases]: https://github.com/njupt-robomasters/SimMaster/releases
