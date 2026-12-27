<div align="center">

<img src="desktop/resources/icon.png" alt="SimMaster" width="92" height="92" />

<h2><picture><source media="(prefers-color-scheme: dark)" srcset="assets/images/brand/wordmark-white.svg" /><img src="assets/images/brand/wordmark.svg" alt="SimMaster" width="206" align="top" /></picture>&nbsp;&nbsp;RoboMaster Simulator · Embedded &amp; Algorithm</h2>

An open-source **RoboMaster 2027** simulator and embedded & algorithm simulation platform covering **direct gameplay, MCU firmware emulation, auto-aim vision, and SLAM navigation**.<br />
The **Web edition** supports direct control in a 3D arena and online play. The **Desktop edition** runs STM32F407 and STM32H723 firmware on Renode 1.17.1 or QEMU in lockstep with native MuJoCo at 1 kHz. Windows and Linux also support virtual cameras, USB CDC and MID-360 through USB/IP and UDP.

<p>
  <a href="https://preview.simmaster.pages.dev/"><img src="https://img.shields.io/badge/web%20demo-preview.simmaster.pages.dev-2ea44f?style=flat" alt="Web Demo" /></a>
  <a href="https://github.com/njupt-robomasters/SimMaster/releases"><img src="https://img.shields.io/badge/desktop-Windows%20%7C%20Linux%20%7C%20macOS-0969da?style=flat" alt="Desktop Downloads" /></a>
  <a href="https://github.com/njupt-robomasters/SimMaster/releases"><img src="https://img.shields.io/badge/version-v0.1.0-blue?style=flat" alt="Version v0.1.0" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT%20%2F%20CC%20BY--NC--SA%204.0-brightgreen?style=flat" alt="License" /></a>
</p>

<p>
  <a href="https://preview.simmaster.pages.dev/"><strong>Web Demo</strong></a> ·
  <a href="https://github.com/njupt-robomasters/SimMaster/releases"><strong>Download Desktop</strong></a> ·
  <a href="#arenas--dual-rendering-engines">Arenas &amp; Visuals</a> ·
  <a href="#built-in-open-source-robots">Robots</a> ·
  <a href="#four-simulation-workflows">Workflows</a> ·
  <a href="#quick-start">Quick Start</a> ·
  <a href="#documentation">Docs</a> ·
  <a href="#credits--licenses">Credits</a> ·
  <a href="README.md"><strong>简体中文</strong></a>
</p>

<br />

<img src="docs/media/showcase-web-gameplay.jpg" alt="SimMaster RMUC 2027 7V7 live raster simulation with third-person view and official HUD" width="100%" />

<sub><strong>Web Real-Time Raster · Third-Person View</strong> — Three.js WebGPU / WebGL2 &amp; MuJoCo WASM driving a wheel-legged infantry robot, active Power Rune, and official RMUC 2027 HUD</sub>

</div>

---

## Arenas & Dual Rendering Engines

### Official 2027 Arenas (7V7 / 3V3 / 1V1)

Ships with **RMUC 2027 7V7**, **RMUL 2027 3V3**, **RMUL 2027 1V1**, and **Flat Lab** arenas, complete with 2027 referee rules and articulated arena props including the Power Rune, Tech Core, Base, Outpost, and Dart Station.

<table>
  <tr>
    <td width="33.3%" align="center">
      <img src="docs/media/showcase-rt-arena.jpg" alt="RMUC 2027 7V7 Arena in Hardware Ray Tracing" width="100%" />
      <br />
      <sub><strong>RMUC 2027 7V7</strong><br />Broadcast Overview · Full Articulated Props</sub>
    </td>
    <td width="33.3%" align="center">
      <img src="docs/media/showcase-arena-3v3.jpg" alt="RMUL 2027 3V3 Arena in Hardware Ray Tracing" width="100%" />
      <br />
      <sub><strong>RMUL 2027 3V3</strong><br />Central Buff Zone &amp; Elevated Terraces</sub>
    </td>
    <td width="33.3%" align="center">
      <img src="docs/media/showcase-arena-1v1.jpg" alt="RMUL 2027 1V1 Arena in Hardware Ray Tracing" width="100%" />
      <br />
      <sub><strong>RMUL 2027 1V1</strong><br />Duel Arena &amp; Symmetric Cover</sub>
    </td>
  </tr>
</table>

### Raster & Hardware Ray Tracing · Multi-Camera Views

Switch seamlessly between First-Person, Third-Person, Broadcast, Top-Down, and Free-Fly cameras. The Web edition renders via **Three.js WebGPU / WebGL2 rasterization** with zero setup; the Desktop edition adds a native **Diligent Engine C++17 Hardware Ray-Tracing renderer (D3D12 / Vulkan)** with discrete/integrated GPU selection, RT quality presets, and zero-restart shared-memory hot-switching.

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/media/showcase-fpv-raster.jpg" alt="First-Person View in Three.js WebGPU / WebGL2 Raster Engine with official HUD" width="100%" />
      <br />
      <sub><strong>Real-Time Raster · First-Person Camera</strong> · Three.js WebGPU / WebGL2 &amp; Official Aim Reticle</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/media/showcase-rt-power-rune.jpg" alt="Hardware Ray-Traced RMUC 2027 Power Rune, Tech Core, and Base close-up" width="100%" />
      <br />
      <sub><strong>Hardware Ray Tracing · Dynamic Props &amp; PBR Lighting</strong> · Power Rune, Tech Core &amp; Base</sub>
    </td>
  </tr>
</table>

---

## Built-in Open-Source Robots

Every robot's capabilities, joints, mounts, MCU boards, and device protocols are defined declaratively (`robot.json`, `physics/mujoco.xml`, `model/robot.glb`, and optional `ecu.json`). SimMaster includes two production-ready open-source robots and supports adding custom team robots via `assets/robots/<profileId>/` and the `cad/` offline STEP pipeline.

<div align="center">
  <img src="docs/media/showcase-robots.jpg" alt="SimMaster Built-in Open-Source Robots: Wheel-Legged Infantry (left) and Folding Tunnel Sentry (right)" width="100%" />
  <sub><strong>Left: Wheel-Legged Infantry (<code>wheel_leg</code>)</strong> · <strong>Right: Folding Tunnel Sentry (<code>tunnel_sentry</code>)</strong></sub>
</div>

<br />

| Profile ID | Robot | Emulated MCU & Buses | Key Mechanisms & Sensors |
| :--- | :--- | :--- | :--- |
| **`wheel_leg`** | **Wheel-Legged Infantry** | Dual STM32F407 Type-C (`up` / `down`)<br>`up.USART6` RC · `down.USART1` Referee · `up.CDC1` | Symmetric five-bar legs, 3 height presets, jump & spin-top, 17mm launcher, gimbal industrial camera, top LiDAR |
| **`tunnel_sentry`** | **Folding Tunnel Sentry** | Single STM32H723 MC02 (`main`)<br>`main.USART1` RC · `main.FDCAN1` Referee · `CDC1` + `CDC2` | Omni chassis, folding dual-gimbal, 4-wheel independent suspension, gimbal industrial camera, 15° pitched MID-360 LiDAR |

> See the **[Robot Package Guide](docs/robot-package-guide.md)** and **[CAD Offline Pipeline](cad/README.md)** to author custom robots, motor/supercap profiles, and firmware bindings.

---

## Four Simulation Workflows

One shared 3D arena and official 2027 referee ruleset connects direct gameplay, real STM32 firmware execution, and vision/navigation algorithm testing:

| Workflow | Runtime | Data & Peripheral Pipeline | Typical Use Cases |
| :--- | :--- | :--- | :--- |
| **Direct Gameplay** | Web / Desktop | Keyboard/Mouse · Gamepad · Touch → MuJoCo physics & 2027 Referee → Direct-MQTT + WebRTC peer-to-peer multiplayer (4-ch Proto3 `0.13.0`) | 7V7 / 3V3 / 1V1 scrimmages, operator training, zero-install online rooms |
| **MCU Firmware** | Desktop (Renode 1.17.1 / QEMU) | Real `.elf` binaries (STM32F407 / H723) ↔ 1 kHz native MuJoCo lockstep · CAN / FDCAN / UART / IMU · Virtual VT13 & Referee · OpenOCD SWD/GDB & 100 Hz Oscilloscope | Run real embedded firmware without physical hardware, step-debug in IDE, tune controllers |
| **Auto-Aim Vision** | Desktop → WSL2 / Linux / Docker | Low-exposure industrial camera → USB/IP virtual Hikvision U3V (`2bdf:0001`, live GenICam exposure/gain sync) & UVC (`/dev/video*`) → Vision pipeline → USB CDC (`/dev/ttyACM*`) back to MCU | Armor detection, target prediction, exposure control & ballistic closed-loop tuning |
| **SLAM Navigation** | Desktop → WSL2 / Linux / Docker | 3D scene point cloud & IMU → Standard Livox MID-360 UDP (`:56300` point cloud / `:56400` IMU) → SLAM & path planner → USB CDC chassis commands | Mapping, relocalization, tunnel/ramp planning & autonomous sentry validation |

---

## Quick Start

### Option 1: Play in Your Browser (Zero Install)

Launch the Web edition directly for instant 3D arenas, physics simulation, and WebRTC multiplayer (supports keyboard/mouse, gamepads, mobile touch controls, and offline asset caching):

> **[Open SimMaster Web → `https://preview.simmaster.pages.dev/`][web-demo]**

### Option 2: Download Portable Desktop Edition

Verify the archive against `SHA256SUMS.txt` before extracting. Published builds are on **[GitHub Releases][releases]**. Local builds go to `release/dist/`.

- **Windows (`x64`)**: Extract `SimMaster-<version>-win-x64.zip` and run **`SimMaster.exe`**
- **Linux (`x64`)**: Extract `SimMaster-<version>-linux-x64.zip` and run **`./SimMaster`**
- **macOS (Apple silicon)** Extract `SimMaster-<version>-osx-arm64.zip` and open **`SimMaster.app`**.

In a dual-backend build, select **Robot & Control → MCU simulation → Backend**. macOS supports WebGPU, WebGL2 and virtual OpenOCD. Native ray tracing and USB/IP mounting are available on Windows and Linux. See [firmware](docs/specs/MCU-FIRMWARE.md), [packaging](docs/specs/MCU-DESKTOP.md) and [A/B tests and debugging](docs/specs/MCU-BENCHMARK.md).

### Option 3: Build from Source & Peripheral Verification

Prerequisites: **Node.js 22+**, **`pnpm` 9+**, **.NET 8 SDK** (plus **Python 3.10+** for Linux / WSL2 peripheral checks).

```bash
git clone https://github.com/njupt-robomasters/SimMaster.git
cd SimMaster
```

Use **`.\SimMaster.ps1`** on Windows or **`./SimMaster.sh`** on Linux / macOS. Run with **no arguments** to open the interactive numbered menu, or pass subcommands directly:

| Command | Description |
| :--- | :--- |
| `.\SimMaster.ps1` / `./SimMaster.sh` | Open the interactive numbered launcher menu |
| `... setup <web\|desktop\|engine\|all>` | Install scoped dependencies/tools on demand (`setup web` skips Electron download) |
| `... doctor` | Inspect installed runtimes and ready development scopes |
| `... web` | Serve the latest unpacked Web build in your browser (`--dev` for Vite HMR) |
| `... desktop` | Launch the portable Desktop app (`--dev` for Electron dev mode) |
| `... build [web\|desktop\|engine\|qemu\|render\|all]` | Build selected target (`web`/`desktop`/`all` also package into `release/`) |
| `... test [web\|desktop\|scripts\|engine\|all]` | Run unit tests for the selected scope |
| `... ci [web\|engine\|render\|all] [--fast]` | Run the shared local/CI verification suite |
| `... clean [--all]` | Remove `build/` intermediates (`--all` also clears `release/` and `tmp/`) |

After enabling peripheral bridges in Desktop, run the zero-dependency **`SimSensors.py`** tool inside WSL2 / Linux (no arguments opens the interactive menu):

```bash
python3 SimSensors.py                  # Interactive peripheral verification menu
python3 SimSensors.py install-deps     # Check/install v4l-utils, ffmpeg, gstreamer, usbutils
python3 SimSensors.py hik check        # Verify Hikvision USB3 Vision camera (2bdf:0001)
python3 SimSensors.py uvc view         # Live preview standard UVC camera (/dev/video*)
python3 SimSensors.py serial check     # Check CDC serial device & permissions (/dev/ttyACM*)
python3 SimSensors.py lidar check      # Verify MID-360 UDP discovery, point cloud & IMU rates
```

---

## Documentation

| Guide | Topics Covered |
| :--- | :--- |
| **[Architecture Map & Diagrams](docs/ARCHITECTURE-MAP.md)** | Markmap full-repo mindmap, [Mermaid topology & CI/PR workflows](docs/ARCHITECTURE-DIAGRAMS.md), [hard contracts](docs/specs/ARCHITECTURE-CONTRACT.md) & [RFCs](docs/rfcs/) |
| **[Robot Package Guide](docs/robot-package-guide.md)** | Right-handed Z-up conventions, `robot.json` / `mujoco.xml` / `materials.json` / `ecu.json` schemas & asset compression |
| **[MCU Simulation & Algorithm Sensors Guide](docs/mcu-and-sensors-guide.md)** | Renode / QEMU 1 kHz simulation, virtual VT13, 100 Hz oscilloscope, OpenOCD SWD/GDB, WSL2/Linux USB/IP cameras & serial, MID-360 LiDAR & `SimSensors.py` |
| **[WebRTC Multiplayer Guide](docs/multiplayer-webrtc-guide.md)** | 4-channel Proto3 contract, zero-account PKCS#8 identity, MQTT/Nostr relays, STUN diagnostics & self-hosted `coturn` TURN |
| **[CAD Source & Offline Pipeline](cad/README.md)** | Official 2027 STEP checksums, OCCT tessellation, MJCF collision generation & `pnpm run assets:build` |

---

## Credits & Licenses

### Project License

- **SimMaster source code & original documentation**: **[MIT License](LICENSE)**.
- Full third-party notices, bundled runtime licenses & trademark notices: **[THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md)**.

### Open-Source 3D Arena & Robot Assets (CC BY-NC-SA 4.0)

The bundled 2027 arena and standard robot 3D derivative assets are adapted from the open-source mechanical works below with **secondary modifications and simulation reconstruction**, remaining under **[CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)** (Attribution-NonCommercial-ShareAlike 4.0 International). Note that both built-in robots have **modified motor models, gear ratios, selected mechanical details, and sensor/MCU configurations** for simulation and bundled firmware—they do not represent 1:1 stock hardware of the original teams; always refer to each robot's `robot.json`, `ecu.json`, and `physics/mujoco.xml` (see [THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md) for modification details):

| # | Category | Original Open-Source Work | Authors / Teams | Source |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **Official Arena** | `RMU 2027 场地图纸 & 可移动道具开源` | DJI / RoboMaster Organizing Committee | [RoboMaster BBS #1970956](https://bbs.robomaster.com/article/1970956) |
| **2** | **Wheel-Legged Infantry** | `【RM2026-串联腿步兵机械结构开源】` | Nanjing University of Aeronautics and Astronautics Jincheng College · Born of Fire | [RoboMaster BBS #1938192](https://bbs.robomaster.com/article/1938192) |
| **3** | **Tunnel Sentry** | `【RM2026-元胤哨兵机器人机械结构开源】` | South China University of Technology · South China Tigers | [RoboMaster BBS #1969791](https://bbs.robomaster.com/article/1969791) |

<sub>Notice: RoboMaster / RMUC / RMUL names and official marks belong to SZ DJI Technology Co., Ltd. / RoboMaster Organizing Committee. SimMaster is an independent non-commercial open-source community project.</sub>

---

<div align="center">

Issues, Pull Requests, and open-source robot packages are warmly welcome!<br />
If SimMaster helps your team prepare for the season, consider giving it a **Star**.

</div>

[web-demo]: https://preview.simmaster.pages.dev/
[releases]: https://github.com/njupt-robomasters/SimMaster/releases
