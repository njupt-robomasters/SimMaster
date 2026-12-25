# SimMaster

RoboMaster 2027 跨平台全栈仿真平台，支持浏览器直接运行与跨平台桌面客户端（Windows / Linux），提供 3D 赛场仿真、2027 官方裁判规则、WebRTC 与局域网多人联机、真单片机（Renode + OpenOCD）联调与 WSL/Linux 算法外设桥接。

## 快速开始

### 1. 安装依赖与构建共享资产
```bash
pnpm install
pnpm run proto:gen
pnpm run assets:build
```

### 2. 启动网页端预览服务（支持局域网访问）
```bash
pnpm run web:build
pnpm run preview:publish
pnpm run preview:serve
```
默认监听 `http://localhost:18080`（局域网设备可通过本机 IPv4 访问）。

### 3. 构建本地无头引擎与桌面离线包
```bash
pnpm run engine:build
pnpm run desktop:package
```
桌面端自动提供真单片机仿真（内置便携 Renode 1.17.1）、OpenOCD 调试、WSL 算法外设桥接（USB/IP 工业相机/串口 + MID-360 UDP）、离线局域网 mDNS 联机、可选手动局域网网页共享服务及本地 `SimRender` 渲染热切。

## 目录结构
- `web/`：全端统一前端应用（Vite + React 19 + TypeScript + Three.js WebGPU/WebGL2 + MuJoCo WASM + WebRTC）
- `desktop/`：跨平台 Electron 桌面壳、`simmaster://` 协议注册与共享内存渲染桥
- `backend/`：`.NET 8` 本地无头仿真引擎与 `SimRender` 渲染器
- `proto/`：Proto3 联机契约（`0.13.0`）
- `assets/`：共享压缩 3D 资产、物理模型、双语词典与 `asset-manifest.json`
- `functions/`：Cloudflare Pages Functions 临时 TURN 凭证签发模板
