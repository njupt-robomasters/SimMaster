# web/src/i18n

全端中英双语国际化模块，统一管理桌面端、手机端与运行时/HUD/弹窗/设置的 `zh-CN` / `en-US` 单源词典、语言偏好与通知格式化。

## 关键入口文件
- `I18nProvider.tsx`：React Context 与 `useI18n` Hook，支持 `auto` / `zh-CN` / `en-US` 切换、持久化及按需加载 `assets/i18n/{zh-CN,en-US}.json`。
- `fallbackDictionary.ts`：内置启动兜底词典 `BUILTIN_FALLBACK_ZH` / `BUILTIN_FALLBACK_EN`（中英键集 100% 对称，禁含内部技术词）。
- `splashSlogans.ts`：主菜单随机标语加载与去重。
- `formatRefereeNotice.ts`、`formatRobotNotice.ts`、`refereeNoticeLabels.ts`、`localizeRuntimeError.ts`：统一生成比赛/战车通知与错误本地化（优先识别 JSON 异常防误报 HTTP 403）。
- `format.ts`（`formatTemplate` 占位符插值）、`index.ts`（统一导出）。

## 契约与不变量
- 切换 `en-US` / `zh-CN` 时，桌面端、手机端与运行时全部走词典单源，严禁半中半英、`handheld && en` 分叉或原始英文直出 Toast。
- `assets/i18n/zh-CN.json` 与 `en-US.json` 键集严格 0 差集；加载失败时安全保留内置兜底词典不抛未捕获异常。

## 依赖边界与测试
- **上游依赖**：仅依赖 React 及浏览器 `fetch` / `localStorage`。禁止依赖 `sim/`、`render/`、`net/` 或 `ui/`。
- **测试**：`__tests__/I18n.test.ts`、`__tests__/Issue98BilingualAudit.test.tsx`、`__tests__/FormatRefereeNotice.test.ts`、`__tests__/localizeRuntimeError.test.ts` 及 `contracts/__tests__/ArchitectureGuards.test.ts`。
