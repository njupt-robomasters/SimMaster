# functions

Cloudflare Pages 为 WebRTC 换取一小时的临时 TURN 凭证并提供站点访客统计，不接受房间状态或信令。

## 关键文件
- [POST /api/turn-credentials](api/turn-credentials.ts) 调用 [Cloudflare Realtime TURN](https://developers.cloudflare.com/realtime/turn/generate-credentials/)，只返回带临时账号口令的 TURN 地址、`expiresAtUnixSec` 和 `ttlSeconds`。所有响应均带 CORS 头与 `Cache-Control: no-store`。
- [Pages 方法路由](https://developers.cloudflare.com/pages/functions/api-reference/) 让 POST 走签发处理，OPTIONS 预检返回 204，其余方法返回 405。

## 契约与依赖边界
- Pages 环境分别绑定 `CF_TURN_KEY_ID` 与密文 `CF_TURN_API_TOKEN`（TURN Key 的 secret）。仅能提供匹配令牌的部署可启用 `TURNSTILE_SECRET_KEY`，默认客户端不弹出验证。
- `VITE_ENABLE_CF_TURN=true` 控制前端 TURN 请求。Web 同源，桌面走 `https://simmaster.app`。客户端 [TurnCredentialResolver](../web/src/net/TurnCredentialResolver.ts) 预取失败时继续使用 STUN。函数与前端共用 [超时常数](../web/src/net/netConstants.ts)，令牌不进客户端和打包目录。

## 站点统计
- 在仓库根执行 `npx wrangler@4 deploy --config workers/stats/wrangler.toml`。独立 [Worker](../workers/stats/index.ts) 的 v1 迁移创建 SQLite Durable Object `SiteStats`，关闭公开地址。
- 在 Pages 的设置中将 Durable Object 绑定 `SITE_STATS` 指向 `simmaster-stats` 的 `SiteStats`，另设随机高熵密文 `STATS_IP_SALT` 并重新部署 Pages。生产环境应保持盐值稳定，更换后同一 IP 会被视为新访客。预览可留空。
- [GET /api/stats](api/stats.ts) 缓存 10 秒。POST 返回最新计数，Pages 将 `CF-Connecting-IP` 加盐后做 SHA-256，只有哈希、访问日、随机会话 ID 及最后心跳时间进入 SQLite。按北京时间切日统计 `todayDau`，累计按哈希去重统计 `totalUniqueVisitors`。
- [Web](../web/src/ui/panels/mainMenu/SiteStatsBadge.tsx) 可见时每 45 秒发送 POST，`online` 统计近 90 秒活跃的 `X-Stats-Session`。缺失会话头时按访客哈希合并。缺少绑定时普通请求返回 503，网页以 `?optional=1` 获取 204 并隐藏角标。
