<div align="center">

<img src="desktop/resources/icon.png" alt="SimMaster" width="92" height="92" />

<h2><picture><source media="(prefers-color-scheme: dark)" srcset="assets/images/brand/wordmark-white.svg" /><img src="assets/images/brand/wordmark.svg" alt="SimMaster" width="206" align="top" /></picture>&nbsp;&nbsp;RoboMaster Simulator · Embedded &amp; Algorithm</h2>

Open-source **RoboMaster 2027** 3D simulator covering **Direct Play · MCU · Auto-Aim · Navigation**.<br />
Play 3D multiplayer in your browser, or run real STM32 firmware with virtual cameras, serial, and LiDAR on desktop.

<p>
  <a href="https://preview.simmaster.pages.dev/"><img src="https://img.shields.io/badge/web%20demo-preview.simmaster.pages.dev-2ea44f?style=flat" alt="Web Demo" /></a>
  <a href="https://github.com/njupt-robomasters/SimMaster/releases"><img src="https://img.shields.io/badge/desktop-Windows%20%7C%20Linux%20%7C%20macOS-0969da?style=flat" alt="Desktop Downloads" /></a>
  <a href="https://github.com/njupt-robomasters/SimMaster/releases"><img src="https://img.shields.io/github/v/release/njupt-robomasters/SimMaster?include_prereleases&label=version&color=blue&style=flat" alt="Latest Release" /></a>
  <a href="#licenses--credits"><img src="https://img.shields.io/badge/license-MIT%20%2F%20GPL--2.0%2B%20%2F%20CC%20BY--NC--SA%204.0-brightgreen?style=flat" alt="License" /></a>
</p>

<p>
  <a href="https://preview.simmaster.pages.dev/"><strong>Web Demo</strong></a> ·
  <a href="https://github.com/njupt-robomasters/SimMaster/releases"><strong>Download Desktop</strong></a> ·
  <a href="#arenas--dual-rendering-engines">Arenas &amp; Visuals</a> ·
  <a href="#built-in-open-source-robots">Robots</a> ·
  <a href="#four-simulation-workflows">Workflows</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#documentation">Docs</a> ·
  <a href="#licenses--credits">Licenses</a> ·
  <a href="README.md"><strong>简体中文</strong></a>
</p>

<br />

<img src="docs/assets/showcase-web-gameplay.jpg" alt="SimMaster RMUC 2027 7V7 live raster simulation with third-person view and official HUD" width="100%" />

<sub><strong>Web Real-Time Raster · Third-Person View</strong> — Three.js WebGPU / WebGL2 &amp; MuJoCo WASM driving a wheel-legged infantry robot, active Power Rune, and official RMUC 2027 HUD</sub>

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

Switch between first-person, third-person, broadcast, top-down and free-fly views. The Web and desktop editions use **Three.js WebGPU / WebGL2**. Windows and Linux also support **Diligent Engine C++17 hardware ray tracing (D3D12 / Vulkan)** with GPU selection, quality presets and shared-memory switching without a restart.

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/assets/showcase-fpv-raster.jpg" alt="First-Person View in Three.js WebGPU / WebGL2 Raster Engine with official HUD" width="100%" />
      <br />
      <sub><strong>Real-Time Raster · First-Person Camera</strong> · Three.js WebGPU / WebGL2 &amp; Official Aim Reticle</sub>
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

Every robot's capabilities, joints, mounts, MCU boards, and device protocols are defined declaratively (`robot.json`, `physics/mujoco.xml`, `model/robot.glb`, and optional `ecu.json`). SimMaster includes two production-ready open-source robots and supports adding custom team robots via `assets/robots/<profileId>/` and the `cad/` offline STEP pipeline.

<div align="center">
  <img src="docs/assets/showcase-robots.jpg" alt="SimMaster Built-in Open-Source Robots: Wheel-Legged Infantry (left) and Folding Tunnel Sentry (right)" width="100%" />
  <sub><strong>Left: Wheel-Legged Infantry (<code>wheel_leg</code>)</strong> · <strong>Right: Folding Tunnel Sentry (<code>tunnel_sentry</code>)</strong></sub>
</div>

<br />

| Profile ID | Robot | Emulated MCU & Buses | Key Mechanisms & Sensors |
| :--- | :--- | :--- | :--- |
| **`wheel_leg`** | **Wheel-Legged Infantry** | Dual STM32F407 Type-C (`up` / `down`)<br>`up.USART6` RC · `down.USART1` Referee · `up.CDC1` | Symmetric five-bar legs, 3 height presets, jump & spin-top, 17mm launcher, gimbal industrial camera, top LiDAR |
| **`tunnel_sentry`** | **Folding Tunnel Sentry** | Single STM32H723 MC02 (`main`)<br>`main.USART1` RC · `main.FDCAN1` Referee · `CDC1` + `CDC2` | Omni chassis, folding dual-gimbal, 4-wheel independent suspension, gimbal industrial camera, 15° pitched MID-360 LiDAR |

> See the **[Robot Package Guide](docs/robot-package-guide.md)** and **[CAD Offline Pipeline](cad/README.md)** to author custom robots and firmware bindings.

---

## Four Simulation Workflows

One shared 3D arena and official 2027 referee ruleset connects direct gameplay, real STM32 firmware execution, and vision/navigation algorithm testing:

| Workflow | Runtime | Data & Peripheral Pipeline | Typical Use Cases |
| :--- | :--- | :--- | :--- |
| **Direct Gameplay** | Web / Desktop | Keyboard/Mouse · Gamepad · Touch → MuJoCo physics & 2027 Referee → Direct-MQTT + WebRTC peer-to-peer multiplayer (4-ch Proto3 `0.13.0`) | 7V7 / 3V3 / 1V1 scrimmages, operator training, zero-install online rooms |
| **MCU Firmware** | Desktop or browser with local engine (QEMU 9.2.4) | Real `.elf` binaries (STM32F407 / H723) ↔ 1 kHz native MuJoCo lockstep · CAN / FDCAN / UART / IMU · Virtual VT13 & Referee · OpenOCD SWD/GDB & 100 Hz Oscilloscope | Run real embedded firmware without physical hardware, step-debug in IDE, tune controllers |
| **Auto-Aim Vision** | Desktop → WSL2 / Linux / Docker | Low-exposure industrial camera → USB/IP virtual Hikvision U3V (`2bdf:0001`, live GenICam exposure/gain sync) & UVC (`/dev/video*`) → Vision pipeline → USB CDC (`/dev/ttyACM*`) back to MCU | Armor detection, target prediction, exposure control & ballistic closed-loop tuning |
| **SLAM Navigation** | Desktop → WSL2 / Linux / Docker | 3D scene point cloud & IMU → Standard Livox MID-360 UDP (`:56300` point cloud / `:56400` IMU) → SLAM & path planner → USB CDC chassis commands | Mapping, relocalization, tunnel/ramp planning & autonomous sentry validation |

---

## Quick Start

### Option 1: Play in Your Browser (Zero Install)

Launch the Web edition directly for instant 3D arenas, physics simulation, and WebRTC multiplayer (keyboard/mouse, gamepads, touch controls, and offline asset caching):

> **[Open SimMaster Web → `https://preview.simmaster.pages.dev/`][web-demo]**
> <sub>Latest `master` build: <a href="https://master.simmaster.pages.dev/"><code>master.simmaster.pages.dev</code></a> (stable releases will publish to <code>simmaster.pages.dev</code>)</sub>

### Option 2: Download Portable Desktop Edition

Find published builds on **[GitHub Releases][releases]** and local builds in `release/dist/`. Verify the archive against `SHA256SUMS.txt` before extracting it.

- **Windows (`x64`)**: Extract `SimMaster-<version>-windows-x64.zip` and run **`SimMaster.exe`**
- **Linux (`x64`)**: Extract `SimMaster-<version>-linux-x64.zip` and run **`./SimMaster`**
- **macOS (Apple silicon)** Extract `SimMaster-<version>-macos-arm64.zip` and open **`SimMaster.app`**.

Under **Robot & Control → MCU simulation**, QEMU runs the firmware with virtual OpenOCD debugging. USB/IP mounting requires Windows or Linux. Desktop data lives in `user_data/` beside the executable or the Mac app bundle. On a read-only Mac volume the app uses `~/Library/Application Support/SimMaster/<version>/`.

For browser use, extract `SimMaster-Engine-<version>-<platform>.zip`, run `SimMaster.Engine` (`.exe` on Windows) and select **Connect local engine**. The browser transfers missing assets over loopback. Compatible GPUs and browsers use low-latency H.264 or HEVC. Electron uses shared memory.

### Option 3: Run & Build from Source

Prerequisites: **Node.js 22+** and **`pnpm` 9+** (add **C++20, CMake, Ninja and Python 3** for desktop/engine builds, **Python 3.10+** for WSL2/Linux peripheral checks).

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
| **[Robot Package Guide](docs/robot-package-guide.md)** | Coordinate conventions, custom robot manifests, firmware bindings & asset compression |
| **[MCU & Algorithm Sensors Guide](docs/mcu-and-sensors-guide.md)** | 1 kHz QEMU simulation, OpenOCD SWD/GDB, virtual cameras/serial, MID-360 & `SimSensors.py` |
| **[WebRTC Multiplayer Guide](docs/multiplayer-webrtc-guide.md)** | Zero-account PKCS#8 identity, MQTT/Nostr relays, STUN diagnostics & self-hosted TURN |
| **[CAD Offline Pipeline](cad/README.md)** | Official 2027 STEP checksums, mesh tessellation & collision generation |

---

## Licenses & Credits

- **Code and original documentation** use the [MIT License](LICENSE) unless marked otherwise. **GPL-2.0-or-later** covers the QEMU 9.2.4 executable and the [STM32 machine sources](backend/qemu-mcu/) bearing that identifier. See [third-party notices](THIRD-PARTY-LICENSES.md) for source archives and component licenses.
- **3D arena & robot derivative assets**: adapted from the open-source works below under **[CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)** (Attribution-NonCommercial-ShareAlike). Both built-in robots have **modified motor models, gear ratios, selected mechanical details, and sensor/MCU configurations** for simulation and bundled firmware—they are not 1:1 stock hardware of the original teams; always refer to each robot's `robot.json`, `ecu.json`, and `physics/mujoco.xml`.

| Category | Original Open-Source Work | Authors / Teams | Source |
| :--- | :--- | :--- | :--- |
| **Official Arena** | `RMU 2027 场地图纸 & 可移动道具开源` | DJI / RoboMaster Organizing Committee | [BBS #1970956](https://bbs.robomaster.com/article/1970956) |
| **Wheel-Legged Infantry** | `【RM2026-串联腿步兵机械结构开源】` | NJU Jincheng College · Born of Fire | [BBS #1938192](https://bbs.robomaster.com/article/1938192) |
| **Tunnel Sentry** | `【RM2026-元胤哨兵机器人机械结构开源】` | South China Univ. of Tech. · South China Tigers | [BBS #1969791](https://bbs.robomaster.com/article/1969791) |

<sub>Notice: RoboMaster / RMUC / RMUL names and official marks belong to SZ DJI Technology Co., Ltd. / RoboMaster Organizing Committee. SimMaster is an independent non-commercial open-source community project.</sub>

---

<div align="center">

Issues, Pull Requests, and open-source robot packages are warmly welcome!<br />
If SimMaster helps your team prepare for the season, consider giving it a **Star**.

</div>

[web-demo]: https://preview.simmaster.pages.dev/
[releases]: https://github.com/njupt-robomasters/SimMaster/releases
