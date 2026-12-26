# Tag 驱动全自动发版与 Cloudflare Pages 部署规划（✅ 流水线已落地 · 维护配置留档）

> **实施状态（2026-12-27）**：仓库侧全部改造（`web/_headers` 根下输出与 `≤ 25 MiB` 守卫、Renode 1.17.1 + MuJoCo 3.17.0 SHA-256 缓存下载、Windows D3D12 与 Linux Vulkan `render` 编译打包、`.github/workflows/ci-release.yml` 与 `npx wrangler@3` 部署 Cloudflare Pages、本地预跑 `SimMaster ci`）**均已实现并经 `v0.1.0-alpha.3` 验证**（归档见 [agents/desktop/archive/2026-12-desktop-packaging-and-ci.md](../desktop/archive/2026-12-desktop-packaging-and-ci.md)）。本文保留作为流水线拓扑说明与维护者后台配置速查手册。  
> **最高安全红线**：**除非用户明确口头/文字下达“打 Tag / 发布”指令，AI 严禁自行执行 `git tag`、推送任何 Tag 或触发正式生产环境 Cloudflare Pages 部署！**（该红线已下沉至 [AGENTS.md](../../AGENTS.md) 与 [agents/shared/workflow.md](../shared/workflow.md)）

---

## 一、目标效果

- **日常开发阶段（`push main` / `pull_request`）**：只跑轻量 CI（Proto 校验、TypeScript、Web 单测/构建、Desktop 检查、.NET Engine 单测），**不发 GitHub Release，不更新线上 `simmaster.org`**。
- **正式发版阶段（仅当人类主动执行 `git tag vX.Y.Z && git push origin vX.Y.Z`）**：
  1. 云端自动编译并打包 Web + Windows (`win-x64`) + Linux (`linux-x64`) 三个真 DEFLATE `.zip` 及统一 `SHA256SUMS.txt`；
  2. 全部平台编译与校验通过后，自动创建 GitHub Release 并上传全部交付物；
  3. GitHub Release 发布成功后，自动将同一份 Web 成品（含 `_headers` 与仓库根目录 `functions/`）部署至 Cloudflare Pages，秒级切换 `simmaster.org`，保证官网与下载包版本 100% 同步。

---

## 二、流水线拓扑设计（`.github/workflows/ci-release.yml`）

```text
on:
  push:
    branches: [main, master]      # 仅跑 CI 检查，不发版不部署
    tags: ['v*']                  # 触发全链路发版与 CF Pages 更新
  pull_request:
    branches: [main, master]      # 仅跑 CI 检查
  workflow_dispatch:              # 可选：允许人工在 GitHub 网页手动触发校验或补推 CF Pages（默认不推生产）
```

### 各 Job 职责与依赖

1. **`web-and-desktop-ci`**（`ubuntu-latest`）
   - `pnpm install --frozen-lockfile`、`pnpm run proto:gen` 零 diff 校验；
   - `pnpm --filter @simmaster/web build`（输出到 `build/web/`）、`web test`、`desktop build`；
   - 仅在 `v*` Tag 时上传 `build/web/` artifact。

2. **`engine-ci`**（矩阵并发：`windows-latest` / `win-x64` + `ubuntu-latest` / `linux-x64`）
   - **便携 Renode 1.17.1 自动准备与缓存**（彻底切断对本机 `../SimMaster` 的依赖）：
     - 使用 `actions/cache@v4` 缓存 `tools/<platform>/renode`（key 包含 OS + Renode 版本号 `1.17.1`）；
     - 缓存未命中时，由构建脚本自动从 Renode 官方 Release 下载并强制校验 SHA-256 后解压至 `tools/<platform>/renode`（见第三节）；
   - 执行 `node scripts/build-engine.mjs --rid <rid> --configuration Release --test --publish build/backend/<rid>/publish`；
   - 仅在 `v*` Tag 时校验 `runtime/renode/` 完整非空，并上传 `build/backend/<rid>/publish` artifact。
   - *说明*：云端自动发版现阶段**默认不编译 C++ `SimRender`**，保持全套发版在 4~6 分钟内稳定完成、不依赖旧仓 `../SimMaster/assets`。

3. **`package-web`**（`ubuntu-latest`，仅 `v*` Tag，依赖 `web-and-desktop-ci`）
   - 下载 `build/web/`，运行 `node scripts/package-desktop.mjs --web-only`；
   - 确保产出根下包含 `_headers`、完整 `assets/` 与 `index.html`，并校验**任意单文件 ≤ 25 MiB**（Cloudflare Pages 硬限制，当前最大为 `field.glb` 14.32 MB）；
   - 上传 `release/dist/SimMaster-*-web.zip` artifact。

4. **`package-desktop`**（矩阵并发：`windows-latest` + `ubuntu-latest`，仅 `v*` Tag，依赖 `web-and-desktop-ci`、`engine-ci`）
   - 恢复 `build/web/`、`build/backend/<rid>/publish` 与 `tools/<platform>/renode` 缓存；
   - 运行标准打包（确保 Windows 带官方 SimMaster PE 图标、裁剪 `locales/`、全平台统一真 DEFLATE `.zip`、Linux ZIP 保留可执行 `+x` 权限位、校验 `runtime/renode/` 完整存在）；
   - 上传 `release/dist/SimMaster-*-<rid>.zip` artifact（统一 `.zip`，移除遗留的 `.tar.gz` 匹配）。

5. **`publish-release`**（`ubuntu-latest`，仅 `v*` Tag，依赖 `package-web`、`package-desktop`）
   - 汇聚 `SimMaster-*-web.zip`、`SimMaster-*-win-x64.zip`、`SimMaster-*-linux-x64.zip`；
   - 生成统一 `SHA256SUMS.txt`（严格只含本次 3 个 `.zip`，校验无重复/残留）；
   - 通过 `softprops/action-gh-release@v2` 发布 GitHub Release（若 Tag 含 `-` 如 `v0.14.0-rc.1`，自动标记 `prerelease: true`）。

6. **`deploy-cloudflare-pages`**（`ubuntu-latest`，仅 `v*` Tag，依赖 `publish-release`）
   - 检出当前 Tag 仓库（为了带上根目录 `functions/api/turn-credentials.ts` 等 Pages Functions）；
   - 下载并解压 `publish-release` 对应的同一份 `SimMaster-*-web.zip` 到临时目录（例如 `build/pages-deploy/`），**保证上线 `simmaster.org` 的静态文件与 GitHub Release 里的 `web.zip` 字节级完全一致**，并二次断言根下存在 `_headers` 与 `index.html`；
   - 使用官方 `cloudflare/wrangler-action@v3` 从仓库根执行部署：
     - `apiToken: ${{ secrets.CLOUDFLARE_API_TOKEN }}`
     - `accountId: ${{ secrets.CLOUDFLARE_ACCOUNT_ID }}`
     - `command: pages deploy build/pages-deploy --project-name=${{ vars.CF_PAGES_PROJECT || 'simmaster' }} --branch=${{ contains(github.ref_name, '-') && 'preview' || 'main' }} --commit-dirty=true`
     - *说明*：正式 Tag（如 `v0.14.0`）推生产分支 `--branch=main`（绑定 `simmaster.org`）；预发布 Tag（如 `v0.14.0-rc.1`）推 `--branch=preview`（生成 Cloudflare 预览网址而不覆盖正式站），避免预发布把线上冲掉。
   - 若尚未配置 `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID`，给出清晰可读的报错提示（绝不打印密钥）。

---

## 三、仓库内需补齐的 3 处关键改动

### 1. 修复 Cloudflare Pages `_headers` 位置与响应头
- 将源码 `_headers` 从 `functions/_headers` 移出（如放到 `web/_headers`）并删除 `functions/_headers`（Cloudflare Pages 会忽略 `functions/` 里的 `_headers`）；
- 打包网页成品时自动复制 `_headers` 到 `release/unpacked/SimMaster-<ver>-web/_headers` 与 `SimMaster-<ver>-web.zip` 根下；
- 核对 `functions/api/turn-credentials.ts`，确保动态响应头显式包含 `Cache-Control: no-store`；
- 在网页打包步骤加入单文件 ≤ 25 MiB 守卫检查（防止未来误提交超大资产把 CF Pages 推挂）。

### 2. `build-engine.mjs` 支持自动下载官方便携 Renode 1.17.1
- 复用原仓 `SimMaster/scripts/renode.py` 已验证的版本与摘要：
  - 版本：`1.17.1`
  - Windows：`https://github.com/renode/renode/releases/download/v1.17.1/renode-1.17.1.windows-portable.zip`  
    SHA-256：`226e7f984e9532847733ef3befe11063a225991e6ad7e7c1423d1f59edf2e744`
  - Linux：`https://github.com/renode/renode/releases/download/v1.17.1/renode-1.17.1.linux-portable.tar.gz`  
    SHA-256：`ac94177678f0ad8f76f0a95bb1b8ad666b448d9a71545b1a06c80b3a847f8d9c`
- 查找顺序：`tools/<platform>/renode` →（本机兼容回退）`../SimMaster/tools/<platform>/renode` →（找不到时按需 `--ensure-renode` 或自动）下载官方包、校验 SHA-256、解压到 `tools/<platform>/renode` 并设 Linux `+x` 权限；
- `.gitignore` 增加 `/tools/`，避免下载的便携工具被误提交进 Git。

### 3. 更新 `.github/workflows/ci-release.yml` 并清理过时路径
- 全量对齐 `build/` + `release/{dist,unpacked}` 路径与全平台 `.zip`（移除旧的 `web/dist`、`backend/.artifacts`、`linux-x64.tar.gz`）；
- 接入上述 `actions/cache@v4`（Renode）与 `deploy-cloudflare-pages` Job；
- 在部署文档 / README 简明记录维护者一次性后台配置步骤（无过程废话，客观陈述用法）。

---

## 四、维护者一次性后台配置清单（人类操作，约 5 分钟）

1. **Cloudflare 创建 Direct Upload 模式 Pages 项目**：
   - 在 Cloudflare 后台创建项目 `simmaster`（**不要 Connect to Git**，防止普通 `push main` 绕过 Tag 覆盖线上），或在本地执行一次 `npx wrangler pages project create simmaster --production-branch=main`；
   - 在项目 `Custom domains` 绑定 `simmaster.org`。
2. **Cloudflare 创建最小权限 API Token**：
   - `My Profile → API Tokens → Create Token → Custom token`
   - 仅授予 1 项权限：`Account → Cloudflare Pages → Edit`
   - 记录 Token 与 `Account ID`。
3. **GitHub 仓库配置 Secrets**：
   - `Settings → Secrets and variables → Actions → Secrets` 新增：
     - `CLOUDFLARE_API_TOKEN`
     - `CLOUDFLARE_ACCOUNT_ID`
   - *（可选：如果 Pages 项目名不是 `simmaster`，在 `Variables` 新增 `CF_PAGES_PROJECT`。）*

---

## 五、本机自检方式（不打 Tag、不触碰生产！）

执行侧改完后，只在本机与普通分支验证以下项即可，**严禁打 Tag 或推生产**：
1. 校验 `.github/workflows/ci-release.yml` YAML 语法合法且无残留旧路径（`web/dist`、`.artifacts`、`tar.gz`）；
2. 本地跑 `node scripts/package-desktop.mjs --web-only`，验证 `release/unpacked/SimMaster-*-web/_headers` 与 `SimMaster-*-web.zip` 内存在 `_headers` 且单文件全 ≤ 25 MiB；
3. 验证 Renode 自动查找/下载脚本（至少做参数解析、SHA-256 校验函数单测或 `--dry-run`，如本机已有 `../SimMaster/tools` 不重复覆盖）；
4. 检查 `git status` 确认无新建 Tag、无密钥文件、`/tools/` 已被 `.gitignore` 忽略。
