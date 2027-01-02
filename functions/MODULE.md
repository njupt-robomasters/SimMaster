# functions

Cloudflare Pages 为 WebRTC 换取一小时的临时 TURN 凭证并提供站点访客统计，不接受房间状态或信令。

## 关键文件
- [POST /api/turn-credentials](api/turn-credentials.ts) 调用 [Cloudflare Realtime TURN](https://developers.cloudflare.com/realtime/turn/generate-credentials/)，只返回带临时账号口令的 TURN 地址、`expiresAtUnixSec` 和 `ttlSeconds`。所有响应均带 CORS 头与 `Cache-Control: no-store`。
- [Pages 方法路由](https://developers.cloudflare.com/pages/functions/api-reference/) 让 POST 走签发处理，OPTIONS 预检返回 204，其余方法返回 405。

## 契约与依赖边界
- Pages 环境分别绑定 `CF_TURN_KEY_ID` 与密文 `CF_TURN_API_TOKEN`（TURN Key 的 secret）。仅能提供匹配令牌的部署可启用 `TURNSTILE_SECRET_KEY`，默认客户端不弹出验证。
- Pages 默认部署签发函数。缺少绑定时 `?optional=1` 返回 204，常规请求返回 503。HTTP 回环跳过预取。Web 同源，桌面走 `https://simmaster.app`。客户端 [TurnCredentialResolver](../web/src/net/TurnCredentialResolver.ts) 预取失败时继续使用 STUN。函数与前端共用 [超时常数](../web/src/net/netConstants.ts)，令牌不进客户端和打包目录。

## 站点统计
- 正式版标签发布先部署统计 Worker，再部署 Pages。预发布与 PR 跳过 Worker。手动部署在仓库根执行 `npx wrangler@4 deploy --config workers/stats/wrangler.toml`。独立 [Worker](../workers/stats/index.ts) 的 v1 迁移创建 SQLite Durable Object `SiteStats`，关闭公开地址。
- 在 Pages 设置中将 Durable Object 绑定 SITE_STATS 指向 simmaster-stats 的 SiteStats。对象首次启动在 SQLite meta 表生成并保存 32 字节随机盐，按不同前缀计算设备与 IP 的加盐哈希。
- [GET /api/stats](api/stats.ts) 缓存 10 秒。POST 仅接收 X-Stats-Client 随机 UUID，按北京时间统计每日和累计独立访客。每端每日写一行，冷启动从当天记录恢复去重与 IP 配额，同一 IP 每天最多 64 个新增访客、同时最多 64 个在线。
- [客户端](../web/src/ui/panels/mainMenu/SiteStatsBadge.tsx) 用 localStorage 跨标签共享 UUID，可见时每 60 秒心跳。在线状态只驻留内存，满 130 秒过期。在线期间使用一个[到期计时器](https://developers.cloudflare.com/changelog/post/2026-10-01-pending-io-keep-alive/)维持驻留，计入 DO 持续时长。最后一条记录过期后允许休眠。Web 同源，桌面走 https://simmaster.app。缺少绑定时普通请求返回 503，?optional=1 返回 204 并隐藏角标。
