# 未来蓝图：移动端 PWA、Capacitor APP 打包与低内存画质档

> **状态**：活跃未进提案（Active / Unshipped；注：移动端触控交互、手势布局与独立低画质配置已合入主线，阶段 A `/manifest.webmanifest` PWA 与阶段 B `mobile/` Capacitor 打包尚未实施）  
> **原型目录**：无  
> **关联 Issue**：待立项  
> **前置依赖**：iOS Safari / Android Chrome 真机实测全屏与内存上限后推进阶段 A/B。  
> **定位边界**：手机端不搭载 QEMU / OpenOCD / WSL 外设桥，专注**随时随地直控对战、观战与跨端 WebRTC 联机**，直接复用统一 `web/` 前端代码（100% 零重写）。

---

## 1. WebGPU 在手机端的真实支持现状（2026 基线）

- **系统原生浏览器**：Android 12+（高通/ARM 主流 GPU）Chrome 与 iOS 26 / iPadOS 26 Safari 已默认启用 WebGPU，Three.js `WebGPURenderer` 可正常运行。
- **混合 APP 嵌入式 WebView（Android `WebView` / iOS `WKWebView`）**：WebGPU 支持仍滞后且碎片化（部分国产安卓 ROM 的系统 WebView 将 WebGPU 加入驱动黑名单；未升级 iOS 26 的老机型无 WebGPU）。
- **无缝兜底保障**：现有 `Three.js WebGPURenderer` 初始化自动回退至 **WebGL 2**（在双端 WebView 覆盖率 ~99%、稳定可靠），保证任何手机均不会黑屏无法启动。

---

## 2. 推荐两阶段落地路线

### 阶段 A（首推，零审核极速上线）：标准 PWA（添加到主屏幕）
1. 在 `web/` 根目录提供符合 W3C 标准的 **`/manifest.webmanifest`**（避免与 `/assets/manifest.json` 冲突），配置应用名、图标组、`display: "fullscreen"`、`orientation: "landscape"` 与主题色。
2. 用户通过手机 Safari / Chrome 打开网址 →「添加到主屏幕」，即可获得桌面图标、无地址栏全屏体验、IndexedDB 离线缓存 70 MB 资产，并**直接享有系统浏览器满血 WebGPU（不被嵌入式 WebView 阉割）**、免 App Store 审核与秒级热更新。

### 阶段 B（如需独立 `.apk` / `.ipa` 安装包）：Capacitor 轻壳打包
- 独立目录（如 `mobile/`）使用 **Capacitor** 直接套壳 `web/dist/`：
  - Android 侧优先评估 **TWA（Trusted Web Activity）** 直接调起系统 Chrome 享满血 WebGPU，或打包离线 `.apk`；
  - iOS 侧基于 `WKWebView` 打包 `.ipa`，自动在老系统回退 WebGL 2。

---

## 3. 移动端上线前必过的 3 道性能与体验关口

1. **防 iOS 内存爆仓闪退（最高优先）**：
   - iOS 单页/WebView 进程内存超 ~1.0–1.5 GB 即被系统强杀闪退；
   - 需为移动端内置默认 **Mobile 省内存画质档**：限制 `devicePixelRatio <= 1.5`、默认关闭 Bloom 与实时平面反射、贴图上传限制 `<= 1024px`、切换地图及时 `dispose()` 释放旧几何与纹理显存。
2. **发热降频与 WASM 物理**：
   - 复用“慢机仅降速本车、不拖慢全场世界时钟”隔离机制，老手机掉帧/降频时绝不拖慢联机队友。
3. **横屏触控细节打磨**：
   - 配合现有触控布局编辑器，全局设置 `touch-action: none`、`user-select: none`、`-webkit-touch-callout: none` 彻底禁用长按选字/缩放/下拉刷新，完整适配刘海/灵动岛安全区（`env(safe-area-inset-*)`），并在首次触屏手势时解锁 iOS `WebAudio`。
