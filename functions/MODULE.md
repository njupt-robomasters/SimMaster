# functions

Cloudflare Pages 仅为 WebRTC 换取一小时的临时 TURN 凭证，不接受房间状态或信令。

## 关键文件
- [POST /api/turn-credentials](api/turn-credentials.ts) 调用 [Cloudflare Realtime TURN](https://developers.cloudflare.com/realtime/turn/generate-credentials/)，只返回带临时账号口令的 TURN 地址、`expiresAtUnixSec` 和 `ttlSeconds`。所有响应均带 CORS 头与 `Cache-Control: no-store`。
- [Pages 方法路由](https://developers.cloudflare.com/pages/functions/api-reference/) 让 POST 走签发处理，OPTIONS 预检返回 204，其余方法返回 405。

## 契约与依赖边界
- Pages 环境分别绑定 `CF_TURN_KEY_ID` 与密文 `CF_TURN_API_TOKEN`（TURN Key 的 secret）。仅能提供匹配令牌的部署可启用 `TURNSTILE_SECRET_KEY`，默认客户端不弹出验证。
- `VITE_ENABLE_CF_TURN=true` 控制前端请求与 Pages 部署。Web 同源，桌面走 `https://simmaster.app`。客户端 [TurnCredentialResolver](../web/src/net/TurnCredentialResolver.ts) 预取失败时继续使用 STUN。函数与前端共用 [超时常数](../web/src/net/netConstants.ts)，令牌不进客户端和打包目录。
