# web/src/identity

负责本地身份生成、12 位 UID 派生、备份导入导出与清缓存时的身份保护。单机和浏览大厅无需创建身份。

## 关键入口

- [IdentityService](IdentityService.ts) 读写本机身份。改名同步更新备份头。只有确认私钥、公钥及头部 UID 匹配后才提交导入。
- [identityCrypto](identityCrypto.ts) 只新建 Ed25519 密钥。优先使用 WebCrypto，缺少 Ed25519 时使用 [纯 JS 实现](ed25519Pure.ts)。两种方式共用标准 PKCS#8、SPKI 和 UID 算法。
- [cryptoPrimitives](cryptoPrimitives.ts) 提供编码和 SHA-256。密钥和会话盐使用 [crypto.getRandomValues](https://developer.mozilla.org/en-US/docs/Web/API/Crypto/getRandomValues)，无安全随机源则停止生成。
- [identityBackup](identityBackup.ts) 校验备份标识、昵称与 UID 三行注释及单个私钥块。[pemCodec](pemCodec.ts) 处理 PKCS#8 PEM 和 DER。
- [identityVault](identityVault.ts) 维护独立的 `simmaster-identity` IndexedDB。[webCacheCleaner](webCacheCleaner.ts) 清理缓存时必须保留 `isIdentityDatabase` 与 `isIdentityStorageKey` 保护的数据。

## 依赖与测试

- 保留已有 ECDSA P-256 本机身份和备份，导入需 WebCrypto。禁止自动换密钥。联机仅使用 Ed25519，JOIN 的签名与验证由[网络层](../net/multiplayer/join.ts)负责。
- 依赖 `@/contracts`，禁止反向引用网络、模拟、渲染或 UI。
- [本机测试](__tests__/) 核验密钥生成、导入导出与清理豁免。[JOIN 互通测试](../net/__tests__/IdentityInterop.test.ts) 核对原生和纯 JS 签名字节及入房资格。
