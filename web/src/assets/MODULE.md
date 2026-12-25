# web/src/assets

声明式共享资产 4 阶段按需加载、SHA-256 增量校验、本地持久化缓存与加载遮罩模块。

## 关键入口文件
- `AssetManager.ts`：核心单例 `assetManager`，拉取 `assets/manifest.json`（强制 `no-store`），按阶段 0（核心启动）/ 1（赛场与战车）/ 2（道具热切）/ 3（后台 BGM）并发下载、测速、生成并复用 `blob:` ObjectURL，支持单条目损坏驱逐与回源重拉。
- `assetDb.ts`：`AssetStorage` 持久化后端，全环境统一单路径 IndexedDB（`simmaster-assets`，schema v2）在单事务内原子存取元数据与 Blob，版本不匹配或损坏自动静默重建，无存储环境退化内存缓存。
- `AssetLoadingOverlay.tsx`：订阅加载进度、速率、缓存命中数与取消信号的加载进度遮罩组件。
- `format.ts`：资产路径规范化与字节/速率格式化工具；`index.ts` 为统一桶导出。

## 契约与不变量
- 遵循 `@/contracts/AssetManifest`（`AssetManifest`、`AssetLoadProgress`、`AssetCacheSummary`）。
- 远程 `manifest.json` 中任一文件 SHA-256 变更时仅增量重拉该文件，全命中时静默返回零闪烁。

## 依赖边界与测试
- **上游依赖**：`@/contracts`。
- **禁止依赖**：不依赖 `sim/`、`render/`、`net/` 或 `store/`；由 `app/`、`render/`、`audio/` 消费。
- **测试**：`__tests__/AssetManager.test.ts`、`__tests__/AssetLoadingOverlay.test.tsx`。
