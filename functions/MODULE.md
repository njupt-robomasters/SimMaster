# functions

Cloudflare Pages Functions 无服务器边缘函数与自建 TURN 配置模板目录，为公网 WebRTC 联机签发临时 TURN 中继凭证。

## 关键文件
- `api/turn-credentials.ts`：Cloudflare Pages Function（`POST /api/turn-credentials`），优先调用 Cloudflare Realtime TURN API 生成短效凭证，兼容自建 `coturn` 的 `draft-uberti-behave-turn-rest`（HMAC-SHA1）签发（并可在双配时兜底回退），支持可选 Turnstile 校验；所有动态响应显式设置 `Cache-Control: no-store` 与 CORS 头。
- `coturn.conf.example`：自建 `coturn` 服务端配置模板（`use-auth-secret` / `static-auth-secret`、监听端口与中继端口范围）。

## 契约与依赖边界
- **环境变量绑定**：Cloudflare Realtime TURN（`CF_TURN_KEY_ID`、`CF_TURN_API_TOKEN`）或自建 `coturn`（`TURN_SHARED_SECRET`、`TURN_URLS` 逗号分隔 `turn:`/`turns:`），可选 `TURNSTILE_SECRET_KEY`。
- **调用方**：前端 [`TurnCredentialResolver.ts`](../web/src/net/TurnCredentialResolver.ts)（`cf-functions` 模式）；零外部导入、仅作边缘函数部署，不被 `web/`、`desktop/` 或 `backend/` 直接打包导入。
