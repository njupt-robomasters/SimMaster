# web/src/platform

浏览器与宿主图形驱动平台适配层，通过注册表解析平台能力画像，将驱动特异性策略与主渲染代码彻底解耦。

## 关键入口文件
- `types.ts`：定义通用 `WebGlPlatformAdapter` 与 `WebGlPlatformProfile` 接口。
- `index.ts`：注册平台适配器列表，导出 `readWebGlRendererName`、`resolveWebGlPlatformProfileForRenderer` 与 `resolveWebGlPlatformProfile`。
- `wsl/webgl.ts`：集中隔离 WSLg Mesa Gallium D3D12 的 WebGL2 适配策略（禁用 `EXT_disjoint_timer_query_webgl2` 以规避跨场馆驱逐重载时的 `futex_do_wait` GPU 看门狗死锁）。

## 依赖边界与测试
- **隔离边界**：所有 WSL/WSLg 驱动特判仅允许存在于 `platform/wsl/`；主渲染层仅消费通用 `WebGlPlatformProfile` 能力字段。
- **上游依赖**：零外部包与业务模块依赖；严禁依赖 `render/`、`sim/`、`net/`、`store/` 或 `ui/`。
- **测试**：`__tests__/wslWebGl.test.ts` 校验 WSLg 与原生 GPU 渲染器画像、`FrameTelemetry` 定时器查询开关及 CPU 回退。
