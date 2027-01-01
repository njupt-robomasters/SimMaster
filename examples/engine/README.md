# Standalone engine examples

[中文指南](../../docs/engine-cli.md) · [Render protocol](../../proto/render-v2.md)

Use Node.js 22.18+ and an extracted SimMaster Engine distribution for your platform. Keep the executable and its runtime together. Use a matching, complete `assets/` directory with `manifest.json` from the source checkout. The distribution ships without arena and robot assets.

Run these commands at the repository root. Replace the executable path with your own. No package install, Web build, browser, or physical device is required.

```sh
node examples/engine/run.mjs arena "/path/to/SimMaster.Engine"
node examples/engine/run.mjs hil "/path/to/SimMaster.Engine"
node examples/engine/run.mjs render "/path/to/SimMaster.Engine"
```

```powershell
node examples/engine/run.mjs arena "C:\SimMaster Engine\SimMaster.Engine.exe"
```

| Example | What it does |
| --- | --- |
| `arena` | Binds the flat arena and one robot. An external client submits a referee snapshot. A second, read-only client sees the updated HP. This path does not run physics. |
| `hil` | Supplies a remote collision proxy and starts the bundled QEMU firmware and MuJoCo world. Checks the simulated clock, CAN motor feedback and physics pose before stopping. |
| `render` | Sends an externally supplied pose and camera to native `render`, validates the first matching BGRA8 frame and saves `frame.png`. Requires a supported GPU. |

The launcher uses a private loopback port chosen by the OS and disables automatic device mounting. Each invocation stops its own process and prints JSON with the result and run directory. Logs, configuration, cache and any image remain under `tmp/engine-example/` by default. Override these paths with `--work-dir DIR` and `--assets-dir DIR`. Development builds can also pass `--qemu-dir DIR` and `--render-path FILE`.

## Run outside the repository

Copy this directory and the standalone TypeScript frame encoder. The encoder has only type imports, which Node strips. The `arena` and `hil` examples also work without that file.

```sh
node --input-type=module -e "import {cpSync} from 'node:fs'; for (const file of ['examples/engine','web/src/render/RenderFrameEncoder.ts']) cpSync(file,'tmp/standalone-client/'+file,{recursive:true,force:false,errorOnExist:true})"
node tmp/standalone-client/examples/engine/run.mjs render "/path/to/SimMaster.Engine" --assets-dir "/path/to/assets"
```

Move `tmp/standalone-client/` as a unit. Keep the relative paths of the two copied items. The system can then run offline with the specified local assets and runtime.

## Adapt the client

Start with [client.mjs](client.mjs) for `GET /health`, `POST /v1/session` and the `/ws` handshake. The examples refuse to take over another controller. [simulation.mjs](simulation.mjs) submits external snapshots and reads native HIL telemetry. [render.mjs](render.mjs) requests a one-use render ticket, sends a complete SRF2 scene over `/render` and reads an SMFB v2 image.

Keep tokens and tickets out of URLs, logs and persisted settings. The launcher binds only to `127.0.0.1`. For a separate machine, explicitly enable LAN pairing on a trusted network and use the code displayed by the local controller.
