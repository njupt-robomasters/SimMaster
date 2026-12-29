# web/src/assets

声明式共享资产 4 阶段按需加载、SHA-256 增量校验、本地持久化缓存与加载遮罩模块。

## 关键入口文件
- `AssetManager.ts` 拉取 `assets/manifest.json`（强制 `no-store`），分阶段下载、测速、复用 `blob:` ObjectURL，支持单条目损坏驱逐与回源重拉。
- `EngineAssetSync.ts` 按当前赛场、场馆、参赛车型和 ZIP 生成逻辑文件表。只为引擎缺失的 SHA-256 读取已验证的缓存，合并同内容路径，所有上传成功后一次提交。原始清单结构保持不变。
- `assetTransfers.ts` 合并预览、播放和资源包对同一版本文件的请求，前台任务交接时先保留同版在途文件，最后一个调用方退出时中断传输。只有当前任务能结束全局进度。
- `assetDb.ts`：`AssetStorage` 持久化后端，全环境统一单路径 IndexedDB（`simmaster-assets`，schema v2）在单事务内原子存取元数据与 Blob，版本不匹配或损坏自动静默重建，无存储环境退化内存缓存。
- `AssetLoadingOverlay.tsx`：订阅加载进度、速率、已就绪文件数与取消信号的加载进度遮罩组件。
- `format.ts`：资产路径规范化与字节/速率格式化工具；`index.ts` 为统一桶导出。

## 契约与不变量
- 遵循 `@/contracts/AssetManifest`（`AssetManifest`、`AssetLoadProgress`、`AssetCacheSummary`）。
- 远程 `manifest.json` 中任一文件 SHA-256 变更时仅增量重拉该文件，全命中时静默返回零闪烁。
- 阶段 0 保留界面与词典，阶段 1 按需加载赛场、战车与菜单音乐。阶段 2 的战斗音效随进场加载，阶段 3 的比赛音乐进场后空闲预取。桌面固件独立于战车包。

## 依赖边界与测试
- **上游依赖**：`@/contracts`。
- **禁止依赖**：不依赖 `sim/`、`render/`、`net/` 或 `store/`；由 `app/`、`render/`、`audio/` 消费。
- **测试**：`__tests__/AssetManager.test.ts`、`__tests__/EngineAssetSync.test.ts`、`__tests__/AssetLoadingOverlay.test.tsx`。
