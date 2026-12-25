# Render Domain Brief
> **必读约定**：开工前先读 [用户约定与防再犯清单](notes/conventions.md)。
- 负责 `IRenderBackend` 抽象层、`ThreeJsRenderBackend`（`WebGPURenderer` 自动回退 `WebGL2`）、主画面与自瞄工业相机双预设/独立曝光/一键预览、副相机 `WebCodecs`/MJPEG 低带宽推流、`SimRender` 热切对接与未来 `wgpu` 插槽预留。
- 仅在渲染边界执行 MuJoCo Z-up → Three.js Y-up 坐标变换。
