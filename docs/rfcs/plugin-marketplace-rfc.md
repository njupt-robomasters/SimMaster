# 零服务端社区插件市场提案 (`plugin-marketplace-rfc.md`)

> **状态**：活跃未进提案（Active / Unshipped）  
> **原型目录**：无  
> **关联 Issue**：待立项  
> **前置依赖**：补齐 `arena.json`/`venue.json` 规范与 `simmaster-plugins` IndexedDB 持久层。  
> **原则**：严格遵循「零自建服务器、清单驱动、车体与 `local/` 扩展硬隔离、单文件 ≤ 25 MiB」红线，让参赛队通过 GitHub PR 审核上架机器人包、赛场包与场馆包，并让所有 Web / Desktop 玩家一键安装、持久留存与无缝联机。

---

## 0. 设计目标与硬边界

1. **零自建后端**：不维护数据库、不部署中心化存储 API、不引入账号登录体系；目录索引为静态 JSON，资产分复用 GitHub Releases / Cloudflare R2 / 静态 CDN。
2. **PR 审核上架 + 本地自由导入双轨并行**：
   - **社区市场包**：必须通过仓库 Pull Request 自动化门禁与人工 Review 后合并发布，保障脚本安全、物理合法性与开源授权合规；
   - **本地私有包**：继续保留本地导入 ZIP/目录能力（便于战队内部调试未公开车体与私有电控固件），**本地私有包永不自动上传市场，也不向联机他端广播**。
3. **`local/` 硬隔离红线（联机绝对不传控制脚本与电控）**：
   - 机器人包内 `local/` 目录（包含直控脚本 `local/controller.js`、电控配置 `local/ecu.json`、驱动脚本 `local/drivers/*.js`、固件 `local/firmware/*.elf`）严格属于**本机私有扩展**；
   - 联机房间只同步 `profileId`、`arenaId`、`venueId` 与网络位姿/关节包；**任何场景下均禁止经联机信道向他端传输 `local/` 内容或整包 ZIP**。
4. **单路径持久化与引擎同步**：
   - Web 与 Desktop 统一使用浏览器 `IndexedDB` 独立存储库 `simmaster-plugins` 持久化已安装插件（**不因刷新丢失，且默认豁免普通缓存清理**）；
   - 连接本机 `SimMaster.Engine` 时，沿用现有 `/v1/assets/plan` + `/v1/assets/commit` 内容寻址接口按 SHA-256 增量同步纯车体/赛场/场馆与本机所需扩展。

---

## 1. 支持的插件包类型与归属契约

插件市场支持三类自包含资产包（均严格压缩为 `ZIP_DEFLATED level 6`，单文件 `≤ 25 MiB`，音频禁止二次压缩）：

| 类型 (`kind`) | 安装目录逻辑根 | 必含核心文件 | 可选本机扩展 | 外部共享依赖 |
| --- | --- | --- | --- | --- |
| **`robot`**（机器人包） | `robots/<id>/` | `robot.json`、`model/robot.glb`、`physics/mujoco.xml`、`physics/collision/*` | `local/controller.js`、`local/ecu.json`、`local/drivers/*.js`、`local/firmware/*.elf` | 仅可引用全局共享件 `robots/shared/{armor-*,rear-led.glb,controllers/,drivers/}` |
| **`arena`**（赛场包） | `arenas/<id>/` | `arena.json`、`field.glb`、`minimap.png`、`physics/mujoco.xml` | — | 仅可引用 `arenas/shared/*` 或包内自包含贴图 |
| **`environment`**（场馆包） | `environments/<id>/` | `venue.json`、`env.hdr`、`stadium.glb`（贴图 100% 包内自包含） | — | **零外部依赖**，可独立下载替换任意赛场背景场馆 |

> **关键约束**：
> - 机器人包车体可按挂载坐标声明 `mounts.armor` / `mounts.rearLed` / `mounts.speedMonitor` 复用平台共享 2027 标准件，无需绑定特定 CAD 装配树；
> - 全向轮/麦轮包必须保留真实滚子刚体，禁止用各向异性摩擦柱轮冒充；
> - 市场分发的 `robot` 包支持拆分 **纯车体包（`bodyZip`，不含 `local/`）** 与 **完整本机包（`fullZip`，含审核通过的 `local/` 直控/电控示例）**，供联机客机与本机玩家按需拉取。

---

## 2. 零服务端静态索引 (`registry.json`) 与托管形态

### 2.1 仓库与发布流
维护独立轻仓库（或子目录）`SimMaster-Registry`：
1. 战队提交 PR：新增 `packages/<kind>/<id>/meta.json`（含开源协议、作者/战队名、封面图、版本号、下载链接或待发布构建源）；
2. **CI 自动化门禁**校验通过并经维护者人工 Review（重点审查 `local/controller.js` 与 `local/drivers/*.js` 安全性、协议合规及版权声明）；
3. PR 合入 `main` 后，GitHub Actions 自动拉取/校验压缩包、计算全量 `sha256` 与字节大小、生成合并索引 `registry.json` 与分包清单，发布至静态 CDN（Cloudflare Pages / R2 / GitHub Pages，配置 `Cache-Control: max-age=300` 与 CORS `*`）。

### 2.2 静态索引结构（`registry.json` v1）

```json
{
  "schemaVersion": 1,
  "generatedAt": "2027-01-15T12:00:00Z",
  "packages": [
    {
      "id": "scnu_swerve_2027",
      "kind": "robot",
      "name": { "zh-CN": "全向舵轮步兵", "en-US": "Swerve Infantry" },
      "summary": { "zh-CN": "四舵轮底盘 + 单轴高速云台", "en-US": "4-swerve chassis with single-axis gimbal" },
      "version": "1.2.0",
      "minAppVersion": "0.14.0",
      "author": "Example RoboMaster Team",
      "license": "MIT",
      "homepage": "https://github.com/example/robot-package",
      "tags": ["infantry", "swerve", "mcu-hil"],
      "previewUrl": "https://registry.simmaster.app/previews/scnu_swerve_2027.webp",
      "hasLocalController": true,
      "hasLocalEcu": true,
      "body": {
        "url": "https://registry.simmaster.app/zips/robot-scnu_swerve_2027-1.2.0-body.zip",
        "sha256": "<64-hex>",
        "sizeBytes": 4829104
      },
      "full": {
        "url": "https://registry.simmaster.app/zips/robot-scnu_swerve_2027-1.2.0-full.zip",
        "sha256": "<64-hex>",
        "sizeBytes": 5412890
      }
    }
  ]
}
```

- `id` 全局唯一，强制匹配 `^[a-z0-9][a-z0-9_-]{1,47}$`，禁止覆盖官方内置保留 ID（`wheel_leg`、`tunnel_sentry`、`rmuc2027_7v7`、`rmul2027_3v3`、`rmul2027_1v1`、`lab_flat`、`shenzhen_bay_sports_center_gymnasium`、`shared`）。
- 客户端只认索引中由 PR 审核锁定的 `sha256`，下载后先做字节级哈希比对再解压，杜绝中间人篡改或上游链接被替换。

---

## 3. PR 审核与 CI 自动化门禁规范

所有上架 PR 必须同时通过以下自动检查与人工复核：

1. **压缩包与路径安全**：
   - 拒绝 `..` 路径穿越、绝对路径、符号链接、隐藏系统文件、可执行二进制（`.exe`/`.dll`/`.so`/`.dylib`/`.sh`/`.bat`）以及 `> 25 MiB` 单文件；
   - ZIP 头部校验 `PK\x03\x04`，限制解压膨胀比（防 Zip Bomb）与总解压大小上限（单包 `≤ 120 MiB`）。
2. **Schema 与物理无头验证**：
   - 复用仓库现有 `robotZip` 校验器并扩展 `arenaZip` / `venueZip` 校验器；
   - 在无头 Node + `mujoco-js` 中真实加载该包的 `physics/mujoco.xml` 步进 200 步：验证无 `NaN` / 炸飞 / 穿透、质量惯量合法、装甲板挂点不互相遮挡；
   - 验证 GLB 内部无越界外链（`environment` 必须 0 外链，`robot`/`arena` 仅允许约定共享前缀）。
3. **脚本静态扫描与人工代码审查**：
   - 针对 `local/controller.js` 与 `local/drivers/*.js`：静态扫描禁用 `fetch`、`XMLHttpRequest`、`WebSocket`、`indexedDB`、`localStorage`、`eval`、`Function`、`importScripts`、`postMessage`、`document`、`window` 等宿主 API；
   - 人工审查脚本可读性（禁止高度混淆/压缩不可读的恶意脚本上架）与开源许可证文件完整性。

---

## 4. 客户端安装、持久化存储与本地引擎同步

### 4.1 独立 IndexedDB 存储（`simmaster-plugins`）
将社区/本地持久化安装与官方缓存彻底分层，互不干扰：

| 存储库 | 用途 | 清缓存行为 |
| --- | --- | --- |
| `simmaster-identity` | Ed25519 密钥与 12 位 UID | 永不清理 |
| `simmaster-assets` | 官方内置资产缓存 | 一键清缓存时清空 |
| **`simmaster-plugins`** | 已安装的社区市场包与用户勾选持久化的本地导入包 | **默认豁免普通清缓存**，提供独立的「插件管理 → 卸载 / 清理」操作 |

表结构：
- `packages`：主键 `kind:id`，记录 `version`、`source`（`marketplace` | `local`）、`scope`（`body` | `full`）、`sha256`、`installedAt`、`manifestJson`、`previewBlob`、`fileIndex[]`；
- `blobs`：主键 `sha256`，内容寻址去重存储各解压后文件 `Blob`（同一份材质/固件不重复占盘）。

### 4.2 安装与更新流程
1. **浏览与搜索**：前端主菜单 / 战车与赛场选择页增加「插件市场」入口，离线时仅展示已安装列表且不阻塞启动；在线时按需拉取 `registry.json`（带超时与静默失败保护）。
2. **原子安装**：流式下载 ZIP（展示真实速率与字节进度）→ 校验 `SHA-256` → 运行 `robotZip`/`arenaZip`/`venueZip` 严格校验 → 在单个 IndexedDB 事务内写入 `blobs` + `packages` → 立即热注册进 `RobotManifestRegistry` / 赛场与场馆目录（无需重启页面）。
3. **版本升级与卸载**：对比本地 `version`/`sha256` 提示「有更新」；卸载时先确认当前未在对局中占用该资源，删除 `packages` 记录并回收无引用的孤立 `blobs`。

### 4.3 与本机 `SimMaster.Engine` 同步
- 当用户选用已安装的市场/本地包并连接本机 `SimMaster.Engine`（MCU HIL 或原生光追渲染器）时，前端无需任何新协议：直接把 `simmaster-plugins` 中的文件清单与 Blob 送入现有 `/v1/assets/plan` → `/v1/assets/commit` 内容寻址同步管线；
- C++ 引擎校验哈希与边界后在本地资产视图中驻留该包，原生 `render` 与 QEMU HIL 零差异加载。

---

## 5. 联机场景兼容性与安全策略

联机时绝不因一方装了市场车型或新赛场导致房间崩溃或破坏安全边界：

1. **市场已上架车型（`robot`）**：
   - 房主/玩家使用市场车型 `id` 时，房间元数据照常广播 `profileId`（带 `source: 'marketplace'` 提示，**绝不附带下载直链**，防止恶意房主注入任意第三方 URL）；
   - 客机收到未知 `profileId` 后，仅在**本地可信的官方 `registry.json`** 中按 `id` 检索：
     - 若命中，弹窗或按用户设置自动拉取 **`body` 纯车体包**（不含 `local/` 控制脚本与固件！），校验官方索引 `sha256` 后热加载渲染与碰撞；
     - 下载完成前，客机平滑降级渲染现有轻量线框占位体，绝不阻塞进房或掉帧。
2. **本地未上架私有车型**：
   - 不会在官方 `registry.json` 命中，客机保持线框占位体（或双方各自提前本地导入同一私有包后自动按 `profileId` 匹配）。
3. **市场赛场包（`arena`）与场馆包（`environment`）**：
   - **场馆包（`environment`）** 纯属本地视觉环境，**完全本地自由切换，不参与联机同步**；
   - **赛场包（`arena`）** 决定物理与裁判地形：房主开房选择市场赛场时，客机加入前须先从官方 `registry.json` 核验并下载同一 `sha256` 的赛场包，不一致时明确提示一键同步后再入场。

---

## 6. 分阶段落地路线图

| 阶段 | 范围 | 交付与验证重点 |
| --- | --- | --- |
| **Phase 1 — 规范与校验器补齐** | 补齐 `arena.json` / `venue.json` 规范与 `arenaZip` / `venueZip` 校验器；实现 `simmaster-plugins` IndexedDB 持久层（先把现有「本地导入机器人刷新丢失」升级为持久安装） | 纯本地单测 + 刷新恢复实测 + Engine 资产同步回归 |
| **Phase 2 — 社区 Registry 仓库与 CI 门禁** | 建立静态索引构建流水线、ZIP/MJCF/脚本安全自动化门禁与首版 `registry.json` 发布 | 模拟合规包通过 + 恶意路径/禁调 API/缺碰撞包必拦 |
| **Phase 3 — 市场 UI 与联机按需拉取** | 前端插件市场浏览/安装/更新/卸载页（Web + Desktop 共用）；联机客机按可信索引自动/确认拉取纯车体 `body` 包与赛场包 | 双端真联机实测（客机零预装自动拉取纯车体且验证 0 `local/` 文件落地） |

---

## 7. 非目标（明确不做）

- 不建设用户账号、评论点赞、云端存档或付费交易系统；
- 不支持从联机房主发来的任意第三方 HTTP URL 直接下载并执行资产包（所有远程自动拉取只信任内置可信 `registry.json` 与其锁定 SHA-256）；
- 不支持在社区市场分发原生可执行二进制插件（`.dll`/`.so`/`.exe`）。
