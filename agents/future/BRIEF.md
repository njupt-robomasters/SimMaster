# 远期设想 · 孵化索引 (`agents/future/BRIEF.md`)

> **定位**：存放 SimMaster 远期构想与前沿预研方案（已从原仓迁移有效构想并持续增补）。主线 1:1 对齐与稳定性永远第一优先；算力/额度有富余时，执行侧可自行权衡是否派子智能体提前做低耦合预研，不占用活跃 `TODO.md`。

## 孵化方向索引

1. **远期总路线图**：多体育馆包、QEMU 备选核、macOS、飞镖/无人机、机器人包 JS 沙箱等总览（[roadmap.md](notes/roadmap.md)）。
2. **合成视觉数据集自动采集管线**：基于 `render` RPC 离线采集工业相机无损帧 + 装甲板 4 角点 / 6-DOF / 深度 / 分割自动真值标注 + YOLO/COCO 导出（[synthetic-cv-dataset-pipeline.md](notes/synthetic-cv-dataset-pipeline.md)）。
3. **移动端产品化（PWA & Capacitor APP）**：WebGPU 移动端现状、PWA 首推方案、Capacitor 打包与低内存画质档（[mobile-pwa-and-app-packaging.md](notes/mobile-pwa-and-app-packaging.md)）。
4. **去中心化多跳覆盖网**：类 EasyTier 内外双环（可信骨干 vs 只读观众分发层）与拓扑诊断（[overlay-mesh-routing-rfc.md](notes/overlay-mesh-routing-rfc.md)）。
5. **弹丸全量同步与地面物理交互**：按需全量同步、平滑滚动收敛、碾压踢弹与动态降摩擦打滑（[projectile-sync-and-tire-slip-rfc.md](notes/projectile-sync-and-tire-slip-rfc.md)）。
6. **赛事转播与仪式体验**：赛后自动高光、AI 自动导播/双人数字人解说与实时颁奖典礼（[broadcast-ceremony.md](notes/broadcast-ceremony.md)）。
7. **MCU 极限提速**：`rmpp` 固件 `__WFI()` 休眠提速与真板 `Timer` 时基防踩坑指南（[rmpp-wfi-speedup.md](notes/rmpp-wfi-speedup.md)）。
8. **实拍画质尺子与实时 ISP 后期**：量化 EV/色彩尺子、图传/海康低曝光 ISP 链与盲测闭环（[photoreal-ruler-and-isp-pipeline.md](notes/photoreal-ruler-and-isp-pipeline.md)）。
9. **Livox MID-360 905 nm 近红外反射率标定**：物理前向反射模型、真机实测标定与 GPU 射线演进（[mid360-reflectivity-calibration.md](notes/mid360-reflectivity-calibration.md) / [mid360-905nm-calibration.md](notes/mid360-905nm-calibration.md)）。
10. **独立无头引擎、单文件分发与 MCU 瘦身提速**：薄前端 + 无素材绿色单文件引擎（Win/Linux/macOS 免安装协议唤醒、静默后台与双击开网页策略、桌面内置隔离、单实例保活与最低版本门禁），统筹推进 Renode 按需/源码瘦身与 QEMU 高速第二核（[standalone-headless-engine-rfc.md](notes/standalone-headless-engine-rfc.md)）。
