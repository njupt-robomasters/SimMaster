# Render Domain Brief
> **必读约定**：开工前先读 [用户约定与防再犯清单](notes/conventions.md)；历史归档见 [archive/](archive/2026-12-migration-and-rt-polish.md)。
- 负责 `IRenderBackend` 抽象层、`ThreeJsRenderBackend`（`WebGPURenderer` 自动回退 `WebGL2`）、主画面与自瞄工业相机双预设/独立曝光/一键预览、副相机 `WebCodecs`/MJPEG 推流。
- 负责本地 C++17 光追渲染器 `backend/render/`（产物 `render`/`render.exe`，C#/TS 类按语言规范用 `Render`，UI 称「光追渲染器」）、60 FPS 零拷贝 SHM 热切、共享 Meshopt+WebP 资产直读及未来 `wgpu` 插槽预留。
- 仅在渲染边界执行 MuJoCo Z-up → Three.js Y-up 坐标变换。
