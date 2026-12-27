# 渲染域历史归档 · 2026-12（WebGPU/WebGL2 迁移、五大道具精修与本地 `render` 光追收口）

> 归档自 `agents/TODO.md` Wave 1–7D 及 2026-12-27 收口波次（已全部合入主线并实机验图）。当前有效渲染规范见 [conventions.md](../notes/conventions.md)。

## 2026-12-27 光追与 CUDA 并发复核

20:50:10–20:55:56，5m46s / 1.671262M。425650a 中文路径解压包，RTX 3060 Laptop 插电，D3D12 硬件光追高画质均衡，1980×1046 主视口和 1440×1080 工业相机，WSL pvision CUDA Graph。目检场地、蓝 3 轮底及完整装甲，低曝光与设置相符。默认 68° 和显式预设 1 的 60° 各连续 15 s，主视口均 59.998 FPS，相机 59.931 / 59.998 FPS，独立帧检出 899/899 和 901/901。实时段两路序号连续，零黑帧，主视口 P99 为 17.79 / 18.46 ms。饱和循环推理 161.44 / 157.00 Hz，主视口 59.998 / 59.999 FPS，相机 59.89 / 56.78 FPS，轮询各跳过 1 / 4 帧。渲染与推理退出码均为 0。见 `tmp/final-qa/rt-compare.jpg`、`tmp/drive-qa/pvision-rt/{load-d2ju1gfs,load-dboaz_xu}/summary.json`。

18:18 样本平均渲染 21.52 ms，超出 16.67 ms 后触发 500 ms 相机 30 FPS 背压。两次复测平均 2.92 / 3.04 ms，负载样本核心频率中位 1912 / 1938.5 MHz，功耗 108.5 / 107.9 W。预设 0 会钳制到 1，切回同视角后未复现慢帧。历史样本缺少当时的频率与供电记录，慢帧上游原因待出现时同录核实。

## 2026-12-27 COMBAT-SINGLE-SHOT 首轮连发与弹丸预热

20:38:44–20:47:20，8m36s / 3.334144M，含双端实测。预热按可见性遍历，漏掉弹丸池。首次 250 ms 长按中，WebGPU 曾有 180 ms 帧间隔，仿真按上限仅推进 50 ms，丢了第 3 发。17/42 mm 飞行、拖尾和静止共六组实例在原场景和目标格式中提前编译，逐个还原可见性。相同管线复用。类型检查通过，渲染 3 套 24/24。

独立静音无头 Chrome，生产 WebGPU 和 WebGL2 各 15 组。无头原生锁鼠返回 pointerlockerror，测试仅在该页禁用原生锁鼠接口，使用应用自带捕获分支、CDP 可信鼠标事件和实发弹订阅。10 Hz 亚帧、50、80、250 ms 为 1/1/1/3 发，两后端分别连测三次长按均 3 发。15/25 Hz 亚帧与冷却内短按均 1 发。右键未锁定 0 发、锁蓝 3 点按 1 发、长按 3 发，双键松开 600 ms 无补发。红 1 重装 360、60 ms 各 1 发。目检十字线、热量环、蓝 3 与重装 HUD 正常，退出 0/0，见 `tmp/final-qa/shots.jpg`、`tmp/drive-qa/shotqa-{yJC5Dl,m1Wzzs}/report.json`。

## 2026-12-27 全链路攻坚

分时归属按工单切换估算，域内重叠时段取并集。Token 含缓存，分列依次为命中输入、未命中输入、输出。详见[完工报告](../../REPORT.md)与[实测矩阵](../../review/E2E-VERIFICATION-MATRIX.md)。

- **五类道具、光追冷启与相机限频** · 07:01:35–09:27:00 内累计 67m28s · 93.716479M（92.640112M / 0.972222M / 0.104145M）。`4ec4aa5`、`c278f49` 托管道具服从同一帧状态，停转 1.8 s 角度恒定。`d315792` 独立相机限频并延迟装配，冷/热启 6.416/4.614 s。高频更新挂点时复核相机 15 FPS 限速，记录取景、分辨率和 CUDA 负载。
- **蓝 3 接地** · 18:10:24–18:21:30 · 11m06s/18m · 3.455596/3.6M（3.346539M / 0.093033M / 0.016024M）。测试把底盘固定在 z=0.20 m，改用场地 18 点射线和车轮几何得到 0.348956 m，复挂后双轮接地。见 `59d7e70`。

## 1. Three.js WebGPU / WebGL2 与演播厅光影基线（Wave 1–6）
- **`IRenderBackend` 抽象与可插拔架构**：统一纯数据 `RenderFrameState`，落地 `ThreeJsRenderBackend`（`WebGPURenderer` 自动回退 `WebGL2`），保留 `render-shm` 热切与 `wgpu-native` 预留槽位。
- **演播厅光影、Peak-Channel Bloom 与 AgX**：正顶主光垂直柔和落影、围网禁投阴影、`floor-print.png` 永久无损 PNG、按峰值通道 `max(R, G, B)` 提取 Bloom 配合 AgX 保色；修复 WebGPU `compileAsync` 目标格式错配（统一 `rgba16float`）与 4 档光线追踪（`关闭 | 平面反射 | 模拟光追 | 硬件光追`）。
- **五大场地道具与机器人高对比 PBR**：基地（半透水晶柱与平滑展开、消除无阴影点光溢色）、前哨站（哑光炭黑、去背板毛刺、平滑停转与垂直血条）、能量机关（同心圆/流动箭头/待机全灭）、飞镖/补给站（默认闭门、内舱柔光）、科技核心（2027 官方 9 态灯效与核心 IK）；`ArenaPropMaterials.ts` 拆分为 3 个 `< 450` 行内聚模块。
- **性能、限帧与工业相机零污染**：
  - 实装感知 VSync 的相位累加限帧器 `FpsCapPacer`（根除 75 Hz/高刷屏 60→38 FPS 掉档）；
  - 根治 `three@0.175.0` WebGPU `InstancedMeshNode` 首发射击 UBO 锁死长度 `1` 的 P0 Bug，校准 17mm 荧光薄荷青弹丸与拖影；
  - 修复 WebGPU 切换 4096 阴影图时误销毁 `ShadowNode` 内部 `shadowMap` 的 `Bindings._update` 报错；
  - `IndustrialCameraStreamer` 采用 `HalfFloatType` 离屏 HDR 独立曝光/ACES/sRGB，彻底隐藏头顶血条与自车且无主画布污染。

## 2. 联机灯条修复、视觉精度与原生 `render` 光追全链路收口（Wave 7B–7D / WT-44, 51, 54, 58, 63）
- **头顶血条与统一 `#1CE08A` 翠绿（Wave 7C）**：收紧头顶 3D 血条至 `0.32×0.064 m @ roof+0.12 m`，统一头顶复活绿、`LI01` 绿灯与场地道具绿灯为 `#1CE08A`；落地 42mm 白色凹坑 TPE 高尔夫球材质。
- **WT-44（WebGPU 联机红方 `LI01` 尾灯着色器投毒根治）**：解决多材质共享 `1×1` 占位贴图触发 `NodeBuilderState` 共享导致红方尾部血条仅亮中间的缺陷，改为双缓冲 `DataTexture` Ping-Pong + 逐车 `customProgramCacheKey` + `[0,1]` UV 校验，并同步加固头顶血条与基地/前哨动态贴图隔离。
- **WT-51（`5e312a7` · C++ `render` 直读共享压缩资产）**：C++17 原生支持 `EXT_meshopt_compression` + `KHR_mesh_quantization` + `EXT_texture_webp` 解码直读统一压缩 `assets/`，D3D12 硬件光追 4 赛场 + 双车型实机出图零报错（消除双份渲染资产）。
- **WT-54（`2237f56`）& `109b1a2` / `fa1d4ad` / `66e09ef`**：新增跨平台 `scripts/build-render.mjs`，接入 `.github/workflows/ci-release.yml` 的 Windows D3D12 与 Linux Vulkan Release 编译与缓存（修复 Linux Clang 严格 C++17 `targets.cpp` 与头文件 SHA-256 校验镜像重试）。
- **WT-58（`cd0eb89` · 60 FPS 零拷贝 SHM 与可取消热切）**：① 全站 UI 改称「光追渲染器」；② 显卡选择仅在光追渲染器下显示、支持核显/独显免重启热切并标明硬件光追支持；③ 切光追立即显示「启动中…」并支持随时切回 WebGPU/WebGL2 取消；④ 1080p 分辨率预算 + `preload.cjs` 直读 SHM + `rAF` 零拷贝驱动消除 14 MB Mojo IPC 瓶颈。
- **WT-63（`1644035` · 全局去 `SimRender` 更名为 `render` / `Render`）**：源码目录迁至 `backend/render/`、产物 `build/render/<rid>/`、二进制 `render`/`render.exe`、槽位 `render-shm`、C#/TS 类按语言规范统一 `Render`（如 `RenderProcessManager`、`RenderShmBackend`）。
