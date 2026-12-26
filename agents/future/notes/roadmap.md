# 未来规划库 (`agents/future/notes/roadmap.md`)

> **定位**：SimMaster 远期构想与前沿技术预研总库（从原仓迁移并持续扩充）。  
> **协作口径**：主线 1:1 对齐与稳定性永远第一优先；当算力/额度有富余时，执行侧可自主权衡是否派子智能体提前做隔离预研（需评估后期合并成本）。

---

## 1. 移动端产品化（PWA 与 Capacitor APP）
- **方案详述**：[mobile-pwa-and-app-packaging.md](./mobile-pwa-and-app-packaging.md)
- **核心路线**：先零成本落地标准 PWA（`/manifest.webmanifest` + 满血浏览器 WebGPU + 离线缓存），再按需用 Capacitor 打包离线 `.apk`/`.ipa`；同步配齐移动端低内存画质档（防 iOS 闪退）与横屏防误触。

---

## 2. 去中心化覆盖网与弹丸高阶物理交互
- **类 EasyTier 去中心化多跳覆盖网（含内外双环隔离与拓扑诊断图）**：[overlay-mesh-routing-rfc.md](./overlay-mesh-routing-rfc.md)（详见同步备忘 [FUTURE-ROADMAP.md](../../review/FUTURE-ROADMAP.md)）
- **弹丸全量按需同步、平滑滚动收敛、碾压踢弹与动态降摩擦打滑**：[projectile-sync-and-tire-slip-rfc.md](./projectile-sync-and-tire-slip-rfc.md)

---

## 3. 赛事转播、高光与仪式体验
- **赛后自动高光 + AI 自动导播 + 双人数字人解说 + 实时颁奖典礼**：[broadcast-ceremony.md](./broadcast-ceremony.md)
- **硬边界**：仅消费联机协议流或 30 Hz 轻量回放流，作为独立扩展端运行，零拖累参赛端帧率。

---

## 4. 真实感画质与近红外雷达标定（Sim2Real）
- **实拍照片量化尺子、实时相机 ISP 后期与盲测闭环**：[photoreal-ruler-and-isp-pipeline.md](./photoreal-ruler-and-isp-pipeline.md)
- **Livox MID-360 905 nm 近红外反射率高逼真模拟与实测校准**：[mid360-reflectivity-calibration.md](./mid360-reflectivity-calibration.md) / [mid360-905nm-calibration.md](./mid360-905nm-calibration.md)

---

## 5. MCU 与仿真底层极致性能探索
- **`rmpp` 固件引入 `__WFI()` 休眠提速方案**：[rmpp-wfi-speedup.md](./rmpp-wfi-speedup.md)（突破 Renode 空转开销，路线 A 须同步迁移 `Timer` 时基避开真板 `DWT->CYCCNT` 停走坑）。
- **轻量 QEMU 原生 C 执行后端（Renode 性能天花板备选）**：若未来 14 车同机多板对抗或 480 MHz STM32H7 遇到 Renode 吞吐瓶颈，再评估引入纯 C 轻量 QEMU 执行核，保持统一 `SimMaster-OpenOCD` 调试协议与同一份板卡外设白名单配置。

---

## 6. 赛区场馆、新兵种与开放生态扩展
- **多体育馆场馆生态包**：丰富深圳春茧 / 长沙贺龙 / 济南奥体 / 沈阳刘长春等可热加载场馆包（`.glb` + `.hdr` + 灯光配置 JSON），主程序零体积膨胀。
- **macOS 原生适配与硬件光追验证**：补齐 macOS Electron `.dmg` 签名打包、本地 `.NET Engine`（`osx-arm64`）与（如保留 `render` 时的）Metal 后端验证。
- **合成视觉数据集（Synthetic CV Dataset）自动采集管线**：基于 `render` RPC 采集无损 1080p 工业相机成像 + 亚毫米精确深度/语义掩码/装甲板 2D-3D 真值，一键导出自瞄神经网络训练集（详见 [synthetic-cv-dataset-pipeline.md](./synthetic-cv-dataset-pipeline.md)）。
- **正式发布产物签名**：为 GitHub Releases 归档与 `SHA256SUMS.txt` 补齐 Cosign / GPG `.sig` 签名校验链。
- **飞镖与无人机新赛季仿真接入** + **战队自定义 URDF 审核导入**：待地面战车全闭环成熟后立项。
- **机器人资产包轻量 JS 脚本沙箱扩展**：允许战队在机器人资产包内通过少量受限 JS 纯函数扩展自定义电机协议、超电通信、裁判转发或直控逻辑（前端天然可用受限 Worker 沙箱，后端可选纯 C# MIT 协议 `Jint` 引擎），无需重编主程序源码。
- **品牌氛围细节**：创建房间页右下角动态 Slogan 标语位等仪式感打磨。

> *(注：原仓 `web-electron-and-p2p-multiplayer.md` 所规划的 Web/Electron 单前端与去中心化 P2P 联机方案已正式立项演进为本仓主线，故不再列为远期构想。)*
