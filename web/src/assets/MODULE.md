# web/src/assets

共享资产按清单分四阶段加载，校验字节、类型与 SHA-256。浏览器使用 IndexedDB，桌面随包模式直接读本地文件。

## 入口与分工
- `AssetManager.ts` 协调加载阶段、全量下载、取消和清缓存。公共选项与结果定义在 `assetLoad.ts`，经原入口和 `index.ts` 导出。
- `AssetCatalog.ts` 用 `no-store` 刷新清单，`manifestIndex.ts` 校验文件、分包与依赖。仅最新请求能发布新索引，`onManifest` 通知已订阅的目录。
- `AssetBundleLoader.ts` 按依赖顺序去重、检查缓存并调度并行下载。`assetProgress.ts` 分别统计各任务的速率和进度。
- `AssetFileCache.ts` 管理单文件读取、Object URL、解码失败重试及引擎取数。`assetIntegrity.ts` 校验下载流和已存记录。
- `assetTransfers.ts` 合并预览、播放和下载中的同版本请求。前台任务交接先保留共用文件，最后一个读者退出时中断传输。
- `assetDb.ts` 管理元数据索引、写入顺序、路径迁移、配额回收和内存缓存。`IndexedAssetStore.ts` 负责连接、升级及原子事务。
- `assetSnapshots.ts` 生成目录与缓存摘要。`EngineAssetSync.ts` 按场景与 ZIP 生成引擎文件表，只上传缺失内容，全部成功后提交。
- `AssetLoadingOverlay.tsx` 展示进度并接收取消操作。`format.ts` 规范化路径、格式化字节与速率。

## 契约与测试
- 使用 `@/contracts/AssetManifest`。阶段 0 加载界面与词典，阶段 1 加载赛场、战车车体和菜单音乐，阶段 2 进场加载战斗音效，阶段 3 空闲预取比赛音乐。
- `robot-local` 属于阶段 2 的独立可选包，只依赖同一车型的 `robot` 包。仅本机 MCU 驾驶席按需读取，入场和观战均不预取。手动全量下载仍覆盖清单中的所有文件。
- 全量下载与前台进度隔离。全命中可跳过遮罩，桌面随包模式跳过持久化。元数据和 Blob 同存 `simmaster-assets` 的 `assets` 对象仓库，版本为 2。
- 诊断导出仅观察已有存储，不会触发打开、升级和重建。刷新清单后，路径变更可复用已验证的同内容数据。
- 依赖契约和摘要计算工具，加载与校验不依赖仿真、渲染、联机或应用状态。
- `__tests__/` 覆盖加载交接、进度、自愈、配额与迁移、引擎同步、遮罩和 CDN 头。
