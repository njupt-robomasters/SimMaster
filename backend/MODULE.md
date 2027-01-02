# 原生后端

- [engine](engine/MODULE.md) 是本地 C++20 宿主。独立进程支持浏览器直连，桌面端使用私有回环连接。宿主管理资产、控制租约、1 kHz 物理、板卡及设备。
- [qemu](qemu/MODULE.md) 提供纯 C 的 QEMU 9.2.4 ARM 机器。每块板卡一个进程，按 Wire v7 时间片锁步。
- [render](render/MODULE.md) 是 C++17 原生光追渲染器，支持 D3D12、Vulkan 和 Metal。协议见 [Render v2](../proto/render-v2.md)。
- `common/` 共用 SHM 映射、单调时钟定时器、版本生成与 CMake 编译器设置。
- 平台目录为 `windows-x64`、`linux-x64`、`macos-arm64`。各组件按操作系统分组写入 `build/<platform>/{engine,openocd_proxy,render,qemu}/`。
- `node scripts/build-engine.mjs --build-render --with-qemu --test` 按当前平台构建并运行黑盒测试。只测宿主可省略两个联动构建参数。
- 打包统一从 `build/<platform>/engine/engine/` 与 `build/<platform>/openocd_proxy/` 取文件。独立版合并至包根，桌面端将引擎嵌入资源目录、调试代理置于桌面包根。开发期 `user_data/` 隔离在应用包之外。
