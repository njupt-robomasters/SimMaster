# SimMaster 协作流程、验证与发版铁律

> 本文件承接全局工程执行、真机实测、测试隔离、打包规范与发版权限的全部细则；各领域专有约定见对应 `agents/<domain>/notes/conventions.md`。

---

## 一、真机实测与看图交付门禁（最高红线）

1. **禁止未经真机实测宣告完成**：绝不凭“编译通过 / 单元测试全绿 / 理论应该可行”声称功能可用，更严禁把未经实测或存在已知报错的渲染器、物理仿真、联机或外设功能标为正常。
2. **实际构建产物端到端验收 + 逐图目检**：
   - 凡涉及功能、UI、渲染、物理、联机、桌面端、单片机或外设改动，推送或交付前必须对**实际构建产物**（`release/unpacked/` 或 `build/web/`）真机跑通受影响链路，并亲眼审阅关键状态截图（无黑屏、无错位、无截断、零 `console.error` / `pageerror` / HTTP `>= 400`）。
   - 凡涉及悬停提示（Hover Tooltip）、下拉框或浮层，必须真实模拟悬停与点击并截交互态图校验锚点与边界防溢出；发现一处错位须举一反三横扫全站同类浮层。
   - 若某技术路线连续修改两次仍达不到目标质感或稳定性，立刻停手并提出替代方案。
3. **独立审查闭环（防自报与偷工减料）**：
   - 施工者自报与 mock 单测假绿绝不作数。每次大合流或正式发版前，必须把历史实测缺陷库 [LIVE-BUG-DOSSIER.md](../review/LIVE-BUG-DOSSIER.md) 与真机验收矩阵 [E2E-VERIFICATION-MATRIX.md](../review/E2E-VERIFICATION-MATRIX.md) 喂给独立审查子智能体，逐条核验真实端到端接线、原版对照与实拍截图，并逐项给出 `已验实 / 缺漏 / 空壳 / 新发现同类隐患` 结论。
4. **发版前五模块真机覆盖面**：
   - ① 单机全流程（全 UI/配色/居中/防 NaN/全装甲反弹/示波器/预设出生位）；
   - ② 双端真联机全流程（无 `BroadcastChannel` 跨进程真信令与 WebRTC、双端实操、单倍扣血、买活与免费复活、补给/远程兑换/性能/符/重置比赛）；
   - ③ 桌面端与原生光追渲染器 `render`/`render.exe` 真窗实切、首帧与稳态帧率实测看图；
   - ④ 清场低负载真单片机仿真（完整便携 Renode + VT13 + `0x0301` 自定义 UI）；
   - ⑤ WSL2 / 原生 Linux 算法外设实挂（UVC `/dev/video0`、海康 U3V、CDC `/dev/ttyACM0`、MID-360 UDP）及退场零残留。

---

## 二、自动化测试静默、静音与零防火墙弹窗纪律

1. **全程静音**：所有自动化浏览器与桌面端脚本必须强制静音（如 Chromium `--mute-audio`、应用启动 `--mute`），严禁在宿主扬声器出声干扰。
2. **后台无头无前台弹窗**：所有自动化测试、E2E、截图与性能基准均须使用无头或静默后台模式（如 `--headless=new`、`--no-activate`、`CREATE_NO_WINDOW`），严禁在前台弹出或激活可见窗口抢焦点。
3. **严格回环与隔离目录（零 Windows 防火墙弹窗）**：
   - 开发服、测试引擎、模拟外设与自动化验证一律绑定 **`127.0.0.1` 回环 + 随机端口 `0`（或隔离临时端口）**，严禁监听 `0.0.0.0` 或对外广播，确保全程零 Windows 防火墙弹窗。
   - 所有临时配置、日志与截图写入 `tmp/<task>/`，绝不污染用户既有 `settings.json` 与身份私钥。
4. **本地预跑 CI 门禁**：推送或合流大改动前，优先通过 `.\SimMaster.ps1 ci` / `./SimMaster.sh ci`（按需加 `--with-render`）在本地复跑与 GitHub Actions 一致的校验流水线。

---

## 三、原版 1:1 对齐、需求边界与「举一反三」协作纪律

1. **先 1:1 抄明白原版，再留优去冗**：
   - 凡原仓 `SimMaster\src\` 已实现的功能，动手前先通读原版精确源码与参数 1:1 复刻，严禁拍脑袋自由发挥。
   - 对照原版定期三分类：补齐原版领先缺口、保留实测超越原版的亮点、果断砍除未请求的自由发挥与空壳控件。
2. **理解边界歧义先确认**：
   - 用户说“可发挥 / 可微调”时默认仅限轻微配色与样式微调；凡涉及改动按钮位置、控件形态、登录流程或官方交互逻辑，必须先确认再动手。
   - 逆向官方裁判客户端（REA）发现原版与官方存在偏差时，列出具体差异供用户拍板，未拍板前严格沿用原版。
3. **防打断遗漏与语音容错**：
   - 用户日常使用语音输入，可能含同音错别字或断句偏差，须结合语境主动理解（仅在真实业务歧义时确认）。
   - 被随时打断插入新需求时，先简短确认收到并核对前序未完事项与新要求全部落盘至 `agents/TODO.md` 或对应领域 `notes/conventions.md`，绝不丢失前序交代。
4. **用户反馈「举一反三」全仓清雷**：
   - 凡用户指出任意一处问题（交互、状态、同步、材质、性能、文案、原生桥接），严禁“头疼医头”，必须立即提炼为通用缺陷模式写入 [LIVE-BUG-DOSSIER.md](../review/LIVE-BUG-DOSSIER.md)，派独立审查官横扫全仓同类隐患并一并根治。
5. **强并发编排、可控粒度与空闲代码卫生**：
   - 优先多派零冲突并行子智能体（多工作树隔离，单子智能体控制在 ~5–10 分钟可交付粒度，攻坚除外；对长跑子代理主动巡检防原地打转），按轻重缓急分档推进，高频滚动产出可验成品。
   - 按改动面构造高价值精准测试：首次完成与新改动必须实机真测，已稳固模块避免无效重复测试。
   - 主线空档或修完缺陷后，主动清理死代码、拆分超大文件（单文件宜 `<= 500` 行）并规整目录结构，杜绝“打补丁叠屎山”。

---

## 四、命名、打包、产物布局与发版权限红线

1. **统一命名规范**：
   - 项目品牌与可见标识全站严格统一混合大小写 **`SimMaster`**（不再使用 `SimMaster-Web`，严禁对品牌名施加 CSS `uppercase` 变为 `SIMMASTER`）。
   - 原生 C++17 光追渲染器的目录、可执行文件、CMake 目标、协议槽位与内部标识默认全小写 **`render` / `render.exe`**（如 `backend/render/`、`build/render/<rid>/`、`render-shm`、`scripts/build-render.mjs`）；仅在按语言命名规范必须首字母大写处使用 PascalCase **`Render`**（如 `RenderProcessManager`、`RenderShmBackend`）。面向用户界面统一称「光追渲染器」，不暴露内部代号。
2. **打包三大不可妥协红线**：
   - **完整保留未裁剪便携 Renode**：桌面离线包必须随包内置完整未裁剪的 Portable Renode 1.17.1（含 `SimMaster.RenodePlugins.dll` 与 `.repl`），严禁做裁剪瘦身。
   - **严禁压缩 `assets/audio/`**：音频文件按既有 EBU R128 归一化原样打包，严禁再次有损压缩或降码率。
   - **全平台统一 `ZIP_DEFLATED level 6`**：所有 `.zip` 产物必须使用标准 `ZIP_DEFLATED`（`compresslevel=6`）并强校验开头魔数 `50 4B 03 04`（`PK\x03\x04`）；Linux ZIP 显式写入 POSIX `0o100755` 可执行位；不维护 `.tar` / `.tar.gz`。
3. **产物目录与桌面包内部布局**：
   - 编译中间产物全部归根目录 `build/{web,backend/<rid>,render/<rid>,desktop}`；普通 `clean` 仅删 `build/`，`clean --all` 才连 `release/` 与 `tmp/` 一起清。
   - 发布区 `release/` 严格对称两目录：`release/dist/`（100% 纯净当次最新 `*.zip` + `SHA256SUMS.txt`）与 `release/unpacked/`（`SimMaster-<ver>-web/` 与 `SimMaster-<ver>-<rid>/`，不自动删除历史版本，遇文件锁自动顺延 `-2`）。
   - 桌面包内部规范布局：图标在 `resources/app/icons/`、前端与共享资产在 `resources/app/web/`、单份外设挂载脚本在 `resources/runtime/scripts/usbip_attach.py`、运行时分置于 `resources/runtime/{engine,mujoco,renode,render}/`（零重复拷贝）；包根目录统一放置 `LICENSE` + `THIRD-PARTY-LICENSES.md`（Electron 原 MIT 许可归档于 `licenses/electron-LICENSE.txt`）。
   - `scripts/` 仅存仓库工程、构建与验证脚本，**严禁打入发布包或被运行时调用**。
4. **版本号与发版权限红线**：
   - 非 Tag 开发构建命名带本地编译时间与短哈希：`SimMaster-YYYYMMDD-HHmm-<sha>-{web,<rid>}`；正式 `v*` Tag 直用标签：`SimMaster-<tag>-{web,<rid>}`。
   - **最高发版安全红线**：常规分支仅跑 CI，**除非用户明确下达指令，AI 严禁执行 `git tag`、推送任何 Tag、`git push` 或触发 GitHub Release / Cloudflare Pages 生产部署**。
