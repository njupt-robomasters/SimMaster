<div align="center">

<img src="desktop/resources/icon.png" alt="SimMaster Logo" width="96" />

# SimMaster

### Full-Pipeline RoboMaster Software Simulation

**Open-source RoboMaster 2027 simulation platform — instant 3D play in your browser, full hardware-in-the-loop MCU & sensor emulation on desktop**

<p>
  <a href="https://preview.simmaster.pages.dev/">
    <img src="https://img.shields.io/badge/Live%20Demo-Play%20in%20Browser-E63946?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Live Demo" />
  </a>
  &nbsp;
  <a href="https://github.com/njupt-robomasters/SimMaster/releases">
    <img src="https://img.shields.io/badge/Download%20Desktop-Windows%20%2F%20Linux-0096C7?style=for-the-badge&logo=github&logoColor=white" alt="Download Desktop" />
  </a>
</p>

<p>
  <a href="https://github.com/njupt-robomasters/SimMaster/releases"><img src="https://img.shields.io/github/v/release/njupt-robomasters/SimMaster?include_prereleases&style=flat-square&color=00B4D8&label=Release" alt="Release" /></a>
  <a href="https://github.com/njupt-robomasters/SimMaster/actions/workflows/ci-release.yml"><img src="https://img.shields.io/github/actions/workflow/status/njupt-robomasters/SimMaster/ci-release.yml?style=flat-square&label=CI" alt="CI Status" /></a>
  <img src="https://img.shields.io/badge/Platform-Web%20%7C%20Windows%20%7C%20Linux-2ECC71?style=flat-square" alt="Platforms" />
  <img src="https://img.shields.io/badge/Tech-WebGPU%20%7C%20MuJoCo%20%7C%20Renode%20%7C%20Diligent%20RT-3B82F6?style=flat-square" alt="Tech Stack" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT%20%2F%20CC%20BY--NC--SA%204.0-F4A261?style=flat-square" alt="License" /></a>
</p>

<p>
  <a href="#30-second-quick-start">Quick Start</a> ·
  <a href="#why-simmaster">Features</a> ·
  <a href="#end-to-end-closed-loop-architecture">Architecture</a> ·
  <a href="#built-in-robots--extensibility">Robots</a> ·
  <a href="#documentation">Docs</a> ·
  <a href="#credits--licenses">Credits</a> ·
  <a href="README.md"><strong>简体中文</strong></a>
</p>

<br />

<img src="docs/media/showcase-web-gameplay.jpg" alt="SimMaster RMUC 2027 7V7 live WebGL/WebGPU simulation with official referee HUD" width="100%" />

<sub><strong>Zero-Install Browser Experience</strong> — Three.js WebGPU / WebGL2 + MuJoCo WASM driving a wheel-legged infantry robot, active Power Rune & official RMUC 2027 HUD</sub>

</div>

<br />

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/media/showcase-rt-arena.jpg" alt="Diligent Engine Hardware Ray-Traced RMUC 2027 7V7 Arena" width="100%" />
      <br />
      <sub><strong>Hardware Ray-Traced Arena</strong> · Diligent Engine (D3D12 / Vulkan)</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/media/showcase-rt-power-rune.jpg" alt="RMUC 2027 Power Rune and Tech Core close-up in Hardware Ray Tracing" width="100%" />
      <br />
      <sub><strong>Dynamic Props & RT Reflections</strong> · Power Rune, Tech Core & Base</sub>
    </td>
  </tr>
</table>

---

## Why SimMaster?

SimMaster unifies **instant browser 7V7 gameplay** and **desktop hardware-in-the-loop robotics engineering** on one shared 3D arena and official RoboMaster 2027 referee ruleset — so mechanical, embedded, vision, and navigation engineers can test together before hardware even hits the floor.

| Capability | Web Edition (Zero-Install Browser) | Desktop Edition (Windows & Linux Portable) |
| :--- | :--- | :--- |
| **3D Rendering** | Three.js `WebGPURenderer` (auto WebGL2 fallback), PBR & Bloom, independent main viewport & industrial camera exposure preview | Everything in Web plus native **Diligent Engine C++17 Ray-Tracing Renderer (`render`)** (D3D12 / Vulkan) with GPU selection, RT quality presets, and zero-restart shared-memory hot-switching |
| **Physics & 2027 Referee** | In-browser `MuJoCo WASM` physics in Web Worker; full RMUC 2027 7V7, RMUL 3V3 / 1V1 & Flat Lab arenas, animated arena props, and official HUD | Native **1 kHz in-process MuJoCo** physics lockstepped with emulated robot MCUs |
| **Real MCU Firmware** | Keyboard/mouse, Gamepad, mobile virtual touch controls with draggable layout editor, built-in web auto-aim & ballistic prediction | Bundled **Portable Renode 1.17.1** executing real **STM32F407 (Type-C) & STM32H723 (MC02)** `.elf` binaries with dual-board CAN / FDCAN / UART / IMU / virtual VT13 remote / Referee (`0x0301` custom UI) & **OpenOCD virtual SWD / GDB debugging** |
| **Algorithm Sensors** | In-browser low-exposure aim camera preview | **WSL2 / Native Linux USB/IP & UDP** virtual hardware: **Hikvision USB3 Vision (`2bdf:0001`) & UVC industrial cameras**, **USB CDC serial (`/dev/ttyACM*`)**, and **Livox MID-360 UDP point cloud & IMU** |
| **Multiplayer** | Serverless **Direct-MQTT + WebRTC** peer-to-peer rooms (4-channel Proto3 `0.13.0`), automatic STUN/TURN resilience with path diagnostics, host migration, zero-account PKCS#8 PEM identity & room code / QR join | Full cross-network WebRTC multiplayer plus **single-control-lease** seamless takeover across desktop & browser tabs without interrupting running MCUs or sensors |
| **Diagnostics & Cache** | 4-stage SHA-256 offline asset cache with one-click full download & diagnostic `.zip` export | **100 Hz real-time Oscilloscope**, **3D position indicators**, **built-in updater**, and merged engine/Renode/renderer diagnostic `.zip` export |

---

## End-to-End Closed-Loop Architecture

```mermaid
flowchart LR
  subgraph MCU["MCU Emulation (Desktop · Renode 1.17.1)"]
    STM["STM32F407 Type-C / STM32H723 MC02\nReal .elf Firmware · CAN / UART / IMU"]
    OCD["OpenOCD Virtual SWD\nGDB :3333 · Tcl :6666"]
  end

  subgraph Core["Simulation Core (1 kHz Native MuJoCo / Browser WASM)"]
    PHY["Rigid-Body Dynamics & 2027 Referee\n7V7 / 3V3 / 1V1 / Flat Lab · Ballistics"]
    HUD["Unified UI · Official HUD / 100 Hz Oscilloscope\nVirtual VT13 · 0x0301 Custom UI"]
  end

  subgraph Render["Dual Render Backends"]
    WEBGPU["Three.js\nWebGPU / WebGL2"]
    RT["Diligent Engine C++17\nD3D12 / Vulkan Ray Tracing"]
  end

  subgraph Algo["Algorithm Peripheral Virtualization (WSL2 / Linux / Docker)"]
    CAM["Industrial Camera USB/IP\nHikvision U3V 2bdf:0001 · UVC"]
    CDC["USB CDC Serial\n/dev/ttyACM* (CDC1/CDC2)"]
    LIDAR["MID-360 LiDAR\nUDP Point Cloud :56300 · IMU :56400"]
    CV["Auto-Aim Vision & SLAM Navigation"]
  end

  subgraph Net["Cross-Network Multiplayer"]
    RTC["Direct-MQTT + WebRTC\n4-Ch Proto3 · STUN/TURN Resilience"]
  end

  OCD <--> STM
  STM <-->|"1 ms Lockstep · Motors / Referee / VT13"| PHY
  PHY <--> HUD
  PHY --> WEBGPU
  PHY --> RT
  RT -.->|"Low-Exposure Camera Stream"| CAM
  WEBGPU -.->|"Camera Stream"| CAM
  STM <-->|"CDC Link"| CDC
  PHY -->|"3D Point Cloud & IMU"| LIDAR
  CAM --> CV
  LIDAR --> CV
  CV <-->|"Gimbal / Chassis Commands"| CDC
  PHY <-->|"30 Hz Pose / Shots / Match Sync"| RTC
```

---

## 30-Second Quick Start

### Option 1: Play Instantly in Your Browser (Zero Install)

Launch the full 3D RMUC 2027 arena, physics engine, and WebRTC multiplayer directly in any modern browser (supports desktop mouse/keyboard, gamepads, mobile touch controls, and one-click offline asset caching):

> **[Launch SimMaster Web Demo → `https://preview.simmaster.pages.dev/`][web-demo]**

---

### Option 2: Download Portable Desktop Edition

Grab the portable archive for your platform from **[GitHub Releases][releases]**, verify against `SHA256SUMS.txt`, extract, and run — all runtimes (`.NET 8` Engine, native Ray-Tracing `render`, portable Renode, compressed 3D assets) are bundled:

- **Windows (`x64`)**: Extract `SimMaster-<version>-win-x64.zip` and launch **`SimMaster.exe`**
- **Linux (`x64`)**: Extract `SimMaster-<version>-linux-x64.zip` and run **`./SimMaster`**

---

### Option 3: Build from Source & Peripheral Debug

#### Prerequisites

- **Web & Desktop Shell**: Node.js 22+, `pnpm` 9+
- **Local Engine**: .NET 8 SDK
- **Peripheral Helper (Linux / WSL2 optional)**: Python 3.10+

#### Unified CLI (`.\SimMaster.ps1` / `./SimMaster.sh`)

Run with **no arguments** for an interactive numbered menu, or invoke subcommands directly:

| Command | Description |
| :--- | :--- |
| `.\SimMaster.ps1` / `./SimMaster.sh` | Open the interactive numbered launcher menu |
| `... install-deps` | Install workspace packages and generate Proto3 descriptors |
| `... web` | Serve the latest unpacked Web build in your browser (`--dev` for Vite HMR) |
| `... desktop` | Launch the portable Desktop app (`--dev` for Electron dev mode) |
| `... build all` | Build & package both Web and Desktop bundles into `release/` (or `build web` / `build desktop`) |
| `... ci --fast` | Run local type-checking, Web/Desktop/script tests, and `.NET 8` Engine tests |
| `... clean [--all]` | Remove intermediate build outputs (`--all` also clears `release/` and `tmp/`) |

#### Linux / WSL2 Peripheral Verification (`SimSensors.py`)

```bash
python3 SimSensors.py                  # Interactive peripheral check menu
python3 SimSensors.py install-deps     # Check/install v4l-utils, ffmpeg, gstreamer, usbutils
python3 SimSensors.py hik check        # Verify Hikvision USB3 Vision camera (2bdf:0001)
python3 SimSensors.py uvc view         # Live preview standard UVC camera (/dev/video*)
python3 SimSensors.py serial check     # Check CDC serial device & permissions (/dev/ttyACM*)
python3 SimSensors.py lidar check      # Verify MID-360 UDP discovery, point cloud & IMU rates
```

---

## Built-in Robots & Extensibility

Every robot in SimMaster is manifest-driven (`robot.json` + `physics/robot.xml` + `model/robot.glb` + optional `ecu.json` / `firmware/*.elf`). Drop any custom `.zip` robot package straight into the Web or Desktop UI for instant validation and zero-restart hot loading.

| Profile ID | Robot | Emulated MCU & Buses | Key Mechanisms & Sensors |
| :--- | :--- | :--- | :--- |
| **`wheel_leg`** | **Wheel-Legged Infantry** | Dual STM32F407 Type-C (`up` / `down`)<br>`up.USART6` RC · `down.USART1` Referee · `up.CDC1` | Symmetric five-bar legs, 3 height modes (`Z/X/C`), jump (`E`), spin-top, 17mm launcher, gimbal aim camera, top LiDAR |
| **`tunnel_sentry`** | **Folding Tunnel Sentry** | Single STM32H723 MC02 (`main`)<br>`main.USART1` RC · `main.FDCAN1` Referee · `CDC1` + `CDC2` | Omni chassis, folding dual-gimbal (`E` fold / `Q` unfold), 4-wheel suspension, gimbal aim camera, 15° pitched MID-360 LiDAR |

> See **[Robot Package Authoring & Import Guide](docs/robot-package-guide.md)** to package your own team's robot and firmware.

<details>
<summary><strong>⌨️ Keyboard Controls & Official Referee Shortcuts</strong></summary>

| Category | Keys | Action |
| :--- | :--- | :--- |
| **Chassis** | `W` `A` `S` `D` | Move chassis (pan camera in free-fly mode) |
| **Spin / Elevation** | `Shift` / `Ctrl` | CCW / CW spin-top (ascend / descend in free-fly mode) |
| **Mechanisms** | `E` / `Q` · `Z` / `X` / `C` · `R` | Jump / fold-unfold · leg height presets · upright robot |
| **Combat & Views** | `LMB` / `RMB` · `1`–`5` · `Scroll` · `Alt` | Fire / Auto-Aim · FPV / TPV / Broadcast / Top-Down / Free-Fly · Zoom · Toggle pointer lock |
| **Referee Actions** | `O` / `I` · `H` · `F` · `F1` · `Y` / `N` | Supply exchange (17mm/42mm) · Remote exchange · Hold to trigger Power Rune · Buyback respawn · Confirm / Cancel |
| **Panels & Debug** | `P` · `M` · `Tab` · `~` · `F10` · `F11` · `F12` · `Esc` | Seat & settings · Tactical big map · Match stats · Damage & module diagnostics · Virtual VT13 · Fullscreen · Shortcuts help · Menu |

</details>

---

## Documentation

| Guide | Topics Covered |
| :--- | :--- |
| **[Robot Package Guide](docs/robot-package-guide.md)** | Z-up coordinate system, `robot.json` / `robot.xml` / `materials.json` schemas, `.zip` hot-import & asset compression |
| **[MCU Simulation & Algorithm Sensors Guide](docs/mcu-and-sensors-guide.md)** | Renode 1 kHz HIL, virtual VT13, 100 Hz oscilloscope, OpenOCD SWD/GDB, WSL2/Linux USB/IP cameras & serial, MID-360 LiDAR & `SimSensors.py` |
| **[WebRTC Multiplayer Guide](docs/multiplayer-webrtc-guide.md)** | 4-channel Proto3 contract, zero-account PKCS#8 identity, MQTT/Nostr relays, STUN diagnostics & self-hosted `coturn` TURN |

---

## Credits & Licenses

### License

- **SimMaster source code & original documentation**: **[MIT License](LICENSE)**.
- Full third-party notices, bundled runtime licenses & trademark notices: **[THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md)**.

### Open-Source 3D Arena & Robot Assets (CC BY-NC-SA 4.0)

Derived 3D arena, prop, and standard robot assets remain under **[CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/)** (Attribution-NonCommercial-ShareAlike 4.0 International):

| # | Category | Original Open-Source Work | Authors / Teams | Source |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **Official Arena** | `RMU 2027 场地图纸 & 可移动道具开源` | DJI / RoboMaster Organizing Committee | [RoboMaster BBS #1970956](https://bbs.robomaster.com/article/1970956) |
| **2** | **Wheel-Legged Infantry** | `【RM2026-串联腿步兵机械结构开源】` | Nanjing University of Aeronautics and Astronautics Jincheng College · Born of Fire | [RoboMaster BBS #1938192](https://bbs.robomaster.com/article/1938192) |
| **3** | **Tunnel Sentry** | `【RM2026-元胤哨兵机器人机械结构开源】` | South China University of Technology · South China Tiger + Nanjing University of Posts and Telecommunications · Potential RMLAB | [RoboMaster BBS #1969791](https://bbs.robomaster.com/article/1969791) |

<sub>Notice: RoboMaster / RMUC / RMUL names and official marks belong to SZ DJI Technology Co., Ltd. / RoboMaster Organizing Committee. SimMaster is an independent non-commercial open-source community project.</sub>

---

<div align="center">

Contributions, bug reports, and custom `.zip` robot packages are warmly welcome!<br />
If SimMaster helps your team prepare for the season, consider giving it a **Star**.

</div>

[web-demo]: https://preview.simmaster.pages.dev/
[releases]: https://github.com/njupt-robomasters/SimMaster/releases
