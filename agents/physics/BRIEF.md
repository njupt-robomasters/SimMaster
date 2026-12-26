# Physics / WebSim / Assets / Logs Domain Brief
> **必读约定**：开工前先读 [用户约定与防再犯清单](notes/conventions.md)；历史归档见 [archive/](archive/2026-12-sim-referee-and-audio-parity.md)。
- 负责 Web Worker `mujoco-js` WASM 物理（含 Embind 显式释放与 `NaN` 熔断）、1:1 TypeScript 2027 裁判与直控/弹道/自瞄、机器人间碰撞、本机降速仅影响本车时钟隔离、拖拽车包验证。
- 负责四阶段按需资产加载器（`/assets/manifest.json` SHA-256 + 单路径 `IndexedDB` + 三层浏览器持久化）、IndexedDB 滚动运行日志与官方原声 WebAudio（`assets/audio/` 原样无损不压缩）。
