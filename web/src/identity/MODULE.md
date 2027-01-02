# web/src/identity

负责本地 Ed25519 身份生成、12 位 UID 派生、PKCS#8 PEM 备份导入导出，以及清缓存与跨版本更新时的身份保护。单机和浏览大厅无需建档。

## 关键入口
- [IdentityService](IdentityService.ts)：读写本机身份，改名同步更新备份头；仅确认私钥、公钥与头部 UID 匹配后提交导入。
- [identityCrypto](identityCrypto.ts)：仅生成标准 Ed25519 密钥（优先 WebCrypto，缺失时走 [ed25519Pure](ed25519Pure.ts)），共用 PKCS#8、SPKI 与 12 位 UID 派生。
- [cryptoPrimitives](cryptoPrimitives.ts)：编码与 SHA-256；密钥与会话盐强制走 `crypto.getRandomValues`，无安全随机源即停止生成。
- [identityBackup](identityBackup.ts) & [pemCodec](pemCodec.ts)：校验三行备份头与单一私钥块，编解码 PKCS#8 PEM/DER。
- [identityVault](identityVault.ts) & [webCacheCleaner](webCacheCleaner.ts)：维护唯一受保护的当前版本身份库 `simmaster-identity`。

## 契约、依赖与测试
- **零向后兼容与更新清库**：不兼容历史旧算法或旧身份库名；清缓存与跨版本更新清空除当前唯一 `simmaster-identity` 外的一切本地数据（含历史旧身份库名），同时保护同版本多标签页并发（`onblocked`）不误删活跃共享库。
- 联机 JOIN 签名与验证由 [网络层](../net/multiplayer/join.ts) 负责；仅依赖 `@/contracts`，禁反向依赖网络、仿真、渲染或 UI。
- [本机测试](__tests__/) 核验密钥生成、导入导出与清库豁免；[JOIN 互通测试](../net/__tests__/IdentityInterop.test.ts) 核对原生与纯 JS 签名及入房资格。
