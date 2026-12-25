# web/src/identity

无账号玩家加密身份与浏览器缓存安全清理模块，负责密钥生成、确定性 12 位 UID 派生、PEM 导出导入、挑战验签与保险库隔离。

## 关键入口文件
- `IdentityService.ts`：核心服务 `IdentityService` / `identityService`，支持按需生成 `Ed25519`（自动回退 `ECDSA-P256`，非 HTTPS 局域网回退 `HMAC-SHA256-LAN`）、派生 12 位分组 UID（`XXXX-XXXX-XXXX`）、Ch3 Challenge-Response 签名验签、导入导出标准 PKCS#8 PEM 及兼容 `SMID-1-` 身份码。
- `pemCodec.ts`：RFC 7468 PKCS#8 PEM（`-----BEGIN PRIVATE KEY-----`）与 ASN.1 DER 编解码器。
- `identityVault.ts`：独立 IndexedDB 保险库（`simmaster-identity-vault`）与受保护存储键集合。
- `webCacheCleaner.ts`：一键清理资产/日志缓存（`simmaster-assets-v1`、`simmaster-logs-v1`、CacheStorage、ServiceWorker）同时强制保留身份保险库。
- `cryptoPrimitives.ts`：WebCrypto 与纯 JS SHA-256 / HMAC-SHA1 / HMAC-SHA256 原语；`index.ts` 为统一导出。

## 契约与不变量
- 单人模式永不强制创建身份；清理网页缓存严禁删除 `PROTECTED_IDENTITY_DB_NAMES` 与 `PROTECTED_IDENTITY_STORAGE_KEYS`。

## 依赖边界与测试
- **上游依赖**：仅依赖 `@/contracts`。
- **禁止依赖**：不依赖 `sim/`、`render/`、`net/` 或 `ui/`。
- **测试**：`__tests__/IdentityService.test.ts`、`__tests__/WebCacheCleaner.test.ts`。
