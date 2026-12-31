# web/src/logging

纯网页端离线持久化滚动日志与诊断压缩包导出模块，支持四级过滤、容量/天数自动裁剪与本地引擎日志合并导出。

## 关键入口文件
- `OfflineLogger.ts`：核心单例 `offlineLogger`，提供 `error` / `warn` / `info` / `debug` 分级写入（默认 `Info`，`simmaster.log.level`）、批量异步落盘、崩溃前同步刷写、环境诊断横幅生成以及 `fflate` `.zip` 诊断包导出（支持合并 `SimMaster.Engine` / MCU（由引擎聚合 QEMU 输出）/ `render` 日志）。
- `LogPolicy.ts` 校验级别与保留策略，`LogWriteBuffer.ts` 管理批量写入和刷盘，`BrowserLogHooks.ts` 安装及移除页面级监听。
- `DiagnosticBundle.ts` 以单次存储与缓存快照导出 ZIP。`DiagnosticNative.ts` 按来源解析原生日志，区分断开、受限、超时、空日志、裁剪及读写失败。
- `DiagnosticSummary.ts` 生成 `SUMMARY.md`，`DiagnosticIssues.ts` 汇总首错与高频异常，`DiagnosticTimeline.ts` 按阶段保留事件并引用包内行号。
- `DiagnosticPrivacy.ts` 关联单包匿名别名，扫描动态键、原生日志与事件。`DiagnosticSecrets.ts` 清除密钥、口令与本地目录，保留源码位置与状态码。
- `DiagnosticSamples.ts` 保留最近 60 个采样窗的帧间隔 P95、后端代次、故障和匿名链路计数。
- `logDb.ts`：`LogStore` IndexedDB 存储层（`simmaster-logs`），按默认 10 MiB 上限与 7 天保留期自动滚动裁剪，版本不匹配静默重建，无 IndexedDB 时自动退化内存环。
- `index.ts`：统一导出日志接口与存储实现。

## 契约与不变量
- 实现 `@/contracts/LogTypes`（`LogLevel`、`LogRecord`、`LogStorageStats`、`DiagnosticEnvironmentInfo`）。
- 高频写入经缓冲批处理（默认 250 ms / 50 条）避免阻塞渲染与物理主循环。

## 依赖边界与测试
- **上游依赖**：`@/contracts`、`fflate`。
- **禁止依赖**：不依赖 `sim/`、`render/`、`net/` 或 `ui/`。
- **测试**：`__tests__/OfflineLogger*.test.ts` 覆盖写入与存储，`__tests__/Diagnostic*.test.ts` 逐文件解压校验隐私、证据与生命周期排序。
