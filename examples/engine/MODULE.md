# 无界面引擎示例

- [使用指南](../../docs/engine-cli.md)和 [README](README.md) 提供独立调用、复制与参数说明。示例位于源码仓库，不进入运行时包。
- `run.mjs` 启动专用引擎子进程，校验回环端点并通过 EOF 收尾。`client.mjs` 负责 HTTP 会话、WebSocket 子协议与按请求编号匹配回执。
- `simulation.mjs` 演示外部快照广播和 QEMU HIL 物理遥测。参考 [Session](../../backend/engine/server/session.cpp) 与 [Hil](../../backend/engine/mcu/hil.cpp)。
- `render.mjs` 复用 [SRF2 编码器](../../web/src/render/RenderFrameEncoder.ts)，只依赖纯数据帧。会话与像素格式遵循 [Render Protocol v2](../../proto/render-v2.md)。
- 离线回归运行 `node --test --test-concurrency=1 scripts/__tests__/engine-examples.test.mjs`。真实引擎另按[验收矩阵](../../docs/specs/E2E-VERIFICATION-MATRIX.md#原生引擎与外设回归)逐项检查。
