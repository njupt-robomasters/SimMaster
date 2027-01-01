# web/src/i18n

全端中英双语国际化模块，负责语言偏好检测、远端词典异步加载、内置兜底词典与模板插值渲染。

## 关键入口文件
- `I18nProvider.tsx`：React Context 提供器与 `useI18n` Hook，支持 `auto` / `zh-CN` / `en-US` 切换、持久化（`LANGUAGE_STORAGE_KEY`）及按需加载 `assets/i18n/{zh-CN,en-US}.json`。
- `fallbackDictionary.ts`：内置最小启动兜底词典 `BUILTIN_FALLBACK_ZH` / `BUILTIN_FALLBACK_EN`，确保首屏与离线错误态零空白键。
- `splashSlogans.ts`：主菜单随机标语加载与解析器，中文模式下加载 `assets/i18n/splashes.zh-CN.txt` 并去重、避免连续重复及提供静态兜底。
- `formatRefereeNotice.ts` 按比赛和场地命令生成通知，`formatRobotNotice.ts` 处理战车事件，双方共用 `refereeNoticeLabels.ts` 的角色与成员称谓。
- `format.ts`：`formatTemplate` 占位符格式化工具；`index.ts` 为统一导出入口。

## 契约与不变量
- 所有用户可见 UI 文案均通过词典键获取，加载完整 JSON 词典后无缝覆盖内置兜底词条。
- 词典加载失败时自动保留兜底词典并退回键名或英文原文，不抛未捕获异常。

## 依赖边界与测试
- **上游依赖**：仅依赖 React 及浏览器 `fetch` / `localStorage`。
- **禁止依赖**：不依赖 `sim/`、`render/`、`net/` 或 `store/`。
- **测试**：`__tests__/I18n.test.ts`。
- `formatRefereeNotice`、`formatRobotNotice` 和 `refereeNoticeLabels` 统一映射判罚、赛果和状态。更新两种语言时同步校验内置回退词典与资产清单。
