# web/src/identity

无账号玩家加密身份与浏览器缓存安全清理模块，负责密钥生成、确定性 12 位 UID 派生、PEM 导出导入、挑战验签与保险库隔离。

## 关键入口文件
- `IdentityService.ts` 按需生成 Ed25519，支持无 WebCrypto 环境的纯 JS Ed25519 与 WebCrypto 的 ECDSA-P256。导入时从私钥推导公钥，计算 12 位分组 UID，与备份头一致才写入。改名同步更新备份。
- `identityBackup.ts` 定义唯一备份格式，依次为 SimMaster Identity Backup 标识、DisplayName、UID 三行注释和一个标准 PKCS#8 私钥块。
- `pemCodec.ts`：RFC 7468 PKCS#8 PEM（`-----BEGIN PRIVATE KEY-----`）与 ASN.1 DER 编解码器。
- `identityVault.ts`：独立 IndexedDB 保险库（`simmaster-identity`）与受保护存储范围。
- `webCacheCleaner.ts`：一键清理资产/日志缓存（`simmaster-assets-v1`、`simmaster-logs-v1`、CacheStorage、ServiceWorker）同时强制保留身份保险库。
- `cryptoPrimitives.ts`：WebCrypto 与纯 JS SHA-256 / HMAC-SHA1 / HMAC-SHA256 原语；`index.ts` 为统一导出。

## 契约与不变量
- 单人模式永不强制创建身份；清理网页缓存严禁删除 `isIdentityDatabase` 与 `isIdentityStorageKey` 保护的身份数据。

## 依赖边界与测试
- **上游依赖**：仅依赖 `@/contracts`。
- **禁止依赖**：不依赖 `sim/`、`render/`、`net/` 或 `ui/`。
- **测试**：`__tests__/IdentityService.test.ts`、`__tests__/WebCacheCleaner.test.ts`。
