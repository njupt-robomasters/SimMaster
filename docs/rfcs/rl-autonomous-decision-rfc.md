# 未来蓝图：基于强化学习的自主决策、故障适应与人机协作 (`rl-autonomous-decision-rfc.md`)

> **状态**：活跃未进提案（Active / Unshipped）  
> **原型目录**：无  
> **关联 Issue**：待立项  
> **前置依赖**：`#112` 统一红方左下角坐标系与 2027 裁判黄金对拍向量固化。  
> **原则**：沉淀多时间尺度哨兵/通用机器人自主决策的架构共识、训练基础设施改造路线与消融验证规范；严禁在立项前向 SimMaster 主对战热路径引入重型训练依赖或破坏三端解耦。

---

## 0. 核心架构边界与合规红线

- **三端彻底解耦（唯一共享资产为轻量 `.onnx` 权重）**：
  - **训练端**：纯无头独立运行（零浏览器、零 3D 渲染、零 1 kHz 多连杆刚体拖累），以 SimMaster 的 `assets/` 几何与 2027 裁判规则为唯一真源，产出 `5~20 MB`（FP16/INT8）的 `.onnx` 策略权重；
  - **SimMaster Web 端**：仅在玩家需要内置 AI 陪练或开展真人盲测消融时，由独立 Web Worker 加载 `onnxruntime-web`（WASM SIMD）执行推理（单车 `2~6 ms`，按 `10~15 Hz` 决策占单核 CPU `< 8%`），绝不抢占 Three.js 渲染与 `mujoco.worker.ts`；
  - **实车 / 雷达站部署端**：**完全剥离 Web/Electron 壳**，直接由原生 C++ / Python 调用 ONNX Runtime（OpenVINO / TensorRT 后端）加载同一份 `.onnx`，内存 `50~150 MB`、延迟 `0.5~3 ms`，无缝接入现有 ROS2 / 电控 / 裁判链路。
- **赛规合规边界**：
  - 哨兵属于全自主机器人且允许接收雷达站通信辅助，30 Hz 指令下行（`< 32 B/帧`，`< 1 KB/s`）完全合规；
  - 人工操作车种（步兵/重装等）在正式赛场须遵守非代打规则，此体系仅用于**哨兵全自主控制、SimMaster 仿真高水平陪练、以及自定义客户端只读战术建议**。

---

## 1. 问题定性与核心技术路线

RoboMaster 自主决策本质上是**多时间尺度、部分可观测（POMDP）、非对称信息、实时混合动作的多智能体零和博弈**：

- **超短期（0.1~3 s）**：10 Hz 热量冷却博弈（持续点射压制 vs 憋热量一波爆发）、小陀螺与超电分配、避开热锁与超功率 5 s 断电；
- **中短期（3~15 s）**：无热量或残血空窗期的掩体 **PEEK**（闪身探头、卡枪线、规避火力）、抢占地形 RFID 增益；
- **中长期（15~60 s）**：战力与胜算评估（打不过绝不白给，避开长复活+虚弱返程损失；但保护关键队友/守住前哨或基地时愿意换命）；
- **全局长期（1~7 min）**：友方裁判全知 + 敌方依赖雷达（时有时无）、场地道具/残血信息置信度衰减与整局稀疏关键事件记忆。

### 关键技术决策结论

1. **模型规模**：采用 **3M ~ 20M 参数的专用多模态时序网络**（参考 AlphaStar / OpenAI Five / 绝悟）；在多卡训练集群下可先训 **30M ~ 80M 大教师模型**冲高上限，再经在线策略蒸馏压成 **5M ~ 10M `.onnx` 学生模型**上车。
2. **不采用大模型隐藏层解码做 30 Hz 主控**：冻结 LLM/VLM 骨干接动作头（类 VLA）在 RL 自我对弈中存在百倍级吞吐雪崩、几何/弹道表征错位与端侧延迟超标三大硬伤。大模型仅预留为未来可选的**极低频“慢脑”（`0.2~0.5 Hz`）**，将自然语言指挥转译为战术目标向量（Goal Embedding）驱动底层 30 Hz 轻量 RL“快脑”。
3. **训练范式（RL 自我对弈为主，吸收 AlphaZero 灵魂）**：不直接对 30 Hz 混合连续动作套用在线 MCTS（受战争迷雾、分支因子与 33 ms 推理预算限制）；采用 **PPO / APPO / IMPALA + 联盟自我对弈（League Self-Play / PFSP）+ 非对称特权 Critic（CTDE，训练期 Critic 可读上帝视角真值、部署丢弃）**，以终局胜负主奖励配合长折扣因子（$\gamma \approx 0.998 \sim 0.9995$）让价值网络自然统一长短期权衡。

---

## 2. 无损信息表征与长时序记忆架构

为兼顾**“尽量不人为裁剪重要信息（上限高）”**与**“整局 5~7 分钟推理延迟恒定 $O(1)$”**，采用 **四通道结构化观测 + 流式循环记忆核**：

1. **实体 Token 集合 + Set Transformer（跨实体自注意力）**：
   - 将我方车、敌方车、前哨、基地、能量机关、增益区编码为实体 Token（天然支持 1v1 / 3v3 / 7v7，零车型硬编码）；
   - **迷雾与衰减无损编码**：敌方不可见/雷达掉线时**绝不填 0 截断**，而是显式携带 `is_observed_now`、`last_seen_value`、多尺度时间年龄编码 $\Delta t$（$\log(1+\Delta t)$ 及多组 $\exp(-\Delta t/\tau_k)$，$\tau \in \{1, 5, 20, 60\}\text{s}$）与观测来源置信度，由网络自主推演残血/冷却与位置分布。
2. **局部 2.5D 几何通道（Egocentric BEV / Raycast）**：
   - 车体中心局部高度/障碍/250 mm 矮洞净空/视线遮挡栅格（如 `24×24` 或 `32×32`），或 `72~180` 线局部射线（与实车 Livox MID-360 + 先验静态地图同源），支撑任意地形自主 PEEK。
3. **自身全量与“指令-反馈对照闭环”**：
   - 除位姿、速度、热量/冷却、功率/超电、弹量、Buff 与受击装甲板方向（`0x0206`）外，**必须输入上一帧动作回显 $a_{t-1}$ 与实际位移/IMU/姿态倾角/实测功率/裁判发弹回报（`0x0207`）及热量增量 $\Delta\text{heat}$**，为在线异常辨识提供物理对照。
4. **稀疏关键事件流 + 流式循环记忆核（GRU / LSTM / Mamba）**：
   - 击杀、复活、买活、前哨被毁/临控、堡垒开启、大小符激活、装甲板受击等低频关键事件带时间戳即时注入；
   - 循环记忆核每步仅更新定长隐状态 $h_t$，在任意比赛时长下均保持 $O(1)$ 推理开销，可选快（`10~15 Hz`）/ 慢（`1 Hz`）双速记忆结构。

---

## 3. 通用“类操作手”30 Hz 动作接口与自瞄解耦

对外统一模拟真实操作手指令流，对齐 SimMaster 现有 [`DirectControlInput`](../../web/src/contracts/ISimulationSession.ts) / [`ExtendedDirectControlInput`](../../web/src/contracts/InputAdapter.ts) 与官方 30 Hz 图传/自定义控制链路：

- **核心解耦铁律**：**绝不让 RL 决策层替代视觉自瞄去学像素级提前量微瞄**。动作空间模拟人类操作手的“人机协同”模式：
  1. 底盘移动意图：`moveForward`、`moveRight`（相对云台坐标系）；
  2. 机动与姿态：`spinTop`（停/顺/逆）、`boostCap`（超电）、按车型能力掩码开放的 `legStance / wantFold / jump`；
  3. 云台搜索与自瞄开关：`gimbalYawDelta` / `gimbalPitchDelta`（搜敌/预瞄掩体拐角）+ **`autoAimEnable`（模拟右键，精确跟瞄与弹道提前量交由下层自瞄或 SimMaster 自瞄执行）**；
  4. 开火决策：`firePrimary`（直接执掌热量压制与爆发窗口）；
  5. 低频交互：`buyAmmo / buyHeal / buyRespawn / interactRune`（配合合法性 Action Mask）。
- **仿真端接入方式**：通过实现 [`LocalControlProvider`](../../web/src/sim/control/RobotControlProvider.ts) 新增 `AiPolicyControlProvider` 即可零侵入驾驶任意战车；决策层可运行于 `10~15 Hz` 并在底层保持/插值输出至 `30 Hz`。

---

## 4. 突发硬件故障适应、脱困与战术降级

针对实赛中单轮失效、卡弹/无法发射、物理受困卡死、雷达冻结等突发异常，不依赖静态离线故障数据集，而采用**在线故障注入 + 隐状态系统辨识（RMA 思路）**：

1. **四类在线故障注入池**：
   - **驱动类**：随机时刻对单/双轮力矩打折或置零、注入偏航阻力矩跑偏、云台限速/卡限位；
   - **发射类**：分“可恢复卡弹（哑火数秒）”与“整局永久失效（裁判仍显示有弹但实测无发弹/热量不涨）”；
   - **物理受困类**：在行进路径随机刷出未入图的隐形阻挡体、局部高阻尼托底区或残骸堵路，叠加矮洞/高地边缘卡壳；
   - **感知类**：雷达掉线、**坐标冻结（Stale Freeze）**、自瞄随机失锁与通信延迟抖动（`30~150 ms`）。
2. **课程注入与辅助故障诊断头（Auxiliary System-ID Head）**：
   - 训练前期 0% 故障练强正常打法；中后期按 **15%~25% 局数**在随机时刻突发注入，防止策略过度保守；
   - 在记忆核隐状态 $h_t$ 旁挂轻量辅助预测头，训练期用仿真真值故障向量做监督 Loss（不截断策略对 $h_t$ 的完整访问），将故障辨识收敛提速 10× 以上，部署时还可同步向选手端输出实时健康告警。
3. **涌现能力与底层安全边界**：
   - 底层固件仍负责毫秒级硬件保护（拨弹盘堵转反转退弹、电机过温保护、功率硬限）；
   - 神经网络负责自主试探脱困（反向/摆尾/小陀螺甩脱/调腿高并记忆避障）、跛行舵量补偿，以及彻底失去发射能力后自动转职为**占点/挡弹肉盾/移动侦察眼**。

---

## 5. 无人类数据下的跨真人协作（Zero-Shot Coordination）与消融方案

为消除纯全 AI 自我对弈产生的“脆弱私有暗号”，让哨兵与陌生真人选手自然配合：

### 协作泛化五件套
1. **FCP 种群混编（Fictitious Co-Play）**：独立训练多个不同种子、不同战术偏好（激进/稳健/占点/贪输出）的隔离种群，并保留早（菜鸟）/ 中（普通）/ 晚（高手）全段位快照；训练终极哨兵时每局随机抽取陌生、跨水平队友混编。
2. **类人缺陷队友与异构脚本**：对 30%~50% 队友池成员强行注入 `150~350 ms` 延迟、第一人称窄视野 + 低频小地图与操作噪声，并混入 20%~30% 固定规则脚本队友打断隐式暗号。
3. **禁止非赛规隐式通道 + 在线队友画像头**：严禁队友共享隐向量，仅通过比赛可见行为在线建模队友风格/水平（与硬件故障辨识共享同一记忆核机制）。
4. **接入官方 `0x0303` 云台手标点（Goal-Conditioned）**：将选手端小地图标点/战术指令作为可选条件输入（含“无指令=全自主”状态），战时人类点一下即可对齐协同意图。
5. **后期少样本实战微调**：利用 SimMaster 联机房录制本战队选手 20~50 局训练赛轨迹，拟合轻量拟人代理队友做定向微调。

### 消融实验矩阵（防“自对弈自嗨”）
- **4 级递增模型**（同算力步数）：`M0` 纯自我对弈 → `M1` +FCP 种群混编 → `M2` +类人缺陷与脚本队友 → `M3` +`0x0303` 标点条件与队友画像头。
- **3 类盲测评估基准（训练集外）**：① 未见独立 AI 种群交叉测试（Held-out Cross-Play）；② 未见极端规则脚本压测；③ SimMaster 联机房战队选手双盲实测（统计胜率、孤立白给率、集火响应度与操作手盲评手感）。

---

## 6. 训练基础设施改造路线与硬件算力规划

SimMaster 现有代码边界决定了两套互补的训练仿真路径（均严格区别于桌面/网页实时渲染）：

### 路径 A：CPU 无头原型路径（零规则重写，快验证 1v1 / 3v3）
- 直接在 Node.js 多进程中无头复用 [`web/src/sim/`](../../web/src/sim/MODULE.md)（[`RefereeEngine2027`](../../web/src/sim/referee/RefereeEngine2027.ts) + [`ArenaBallisticsCollider`](../../web/src/sim/physics/ArenaBallisticsCollider.ts) + [`AutoAimSolver`](../../web/src/sim/combat/AutoAimSolver.ts) + 补齐 2.5D 墙体/地形高度碰撞的 [`KinematicFallbackWorld`](../../web/src/sim/physics/KinematicFallbackWorld.ts)），绕过 `WebLocalSession` 帧装配，经共享内存/批处理 Socket 对接 Python PyTorch。
- 32 核高主频 CPU + 单张消费级高端卡（16~24 GB）可达 `1~3 万 SPS`，适合早期快速验证观测/动作协议与 1v1 原型。
- **CPU 路线选型原则**：第一瓶颈是 CPU 核数与单核主频，建议每 1 张高端 GPU 至少配 32~64 个现代高频 CPU 核心。

### 路径 B：全 GPU 极速并行路径（面向 8× RTX 5090 集群，推荐主力路线）
- 当具备多卡顶级算力（如实验室 **8× RTX 5090**，256 GB GDDR7）时，CPU 采样会成为严重瓶颈；应将仿真核整体迁入 GPU 显存做 **Many-World Parallelism（单卡并行 `2,048~16,384` 局比赛）**。
- **首选技术栈**：**[NVIDIA Warp](https://github.com/NVIDIA/warp)**（Python 语法 JIT 编译原生 CUDA，原生支持指令式 `if/else` 状态机与 `wp.Mesh` GPU BVH 射线，零拷贝 `wp.to_torch()` 直通 PyTorch；高阶刚体校验可衔接 **[MuJoCo Warp](https://github.com/google-deepmind/mujoco_warp)**）；极限性能备选 **[Madrona Engine](https://github.com/shacklettbp/madrona)**（参考 **GPUDrive** 单卡百万 SPS 方案）；纯 2.5D 抽象备选 **JaxMARL (SMAX) / Craftax**。
- **SimMaster 资产复用与防漂移机制**：
  1. 离线烘焙脚本读取 `assets/arenas/<arenaId>/physics/mujoco.xml` 与 `robot.json`，导出共享只读 `arena_bvh.npz` 与 `arena_height_nav.npz`（命中 GPU L2 缓存）；
  2. 分阶段 SoA CUDA Kernel 依次执行：动力学与故障注入 → 弹道与 GPU BVH 求交 → 2027 裁判结算 → GPU 内原地 Auto-Reset 与观测张量构建（**严守每步零 `.cpu()`/`.item()` 同步铁律**）；
  3. 用 SimMaster 现有 TS 2027 裁判单测做**跨端黄金对拍**，确保 GPU 裁判核与主仓规则零偏差；
  4. 训出的策略回流 SimMaster 原生 MuJoCo（或 MuJoCo Warp）做 Sim-to-Sim 物理对齐与微调。
- **8× RTX 5090 分工与环境约束**：
  - 6 卡并行跑 FCP 多风格/Exploiter 隔离种群 + 2 卡混编训终极哨兵，吞吐预期 **`50 万 ~ 300 万+ SPS`**，并支持“30M~80M 大教师 → 蒸馏 5M~10M `.onnx` 学生”流水线；
  - Blackwell (`sm_120`) 需使用 **CUDA 12.8+、PyTorch 2.7+ 及最新版 `warp-lang`**。

### 参考开源工具链汇总
- **RL 训练框架**：PufferLib（首推）、Sample Factory 2、DI-star（AlphaStar 完整架构参考）、CleanRL、Ray RLlib / TorchRL；低频隐空间规划可选参考 DreamerV3 / LightZero；
- **GPU 仿真引擎**：NVIDIA Warp、MuJoCo Warp、Madrona Engine（GPUDrive）；
- **跨端推理引擎**：ONNX Runtime（`onnxruntime-web` / OpenVINO EP / TensorRT EP）。

---

## 7. 远期分阶段推进里程碑

1. **Phase 0（基建与对拍）**：离线导出 SimMaster 赛场碰撞网格 / 2.5D 导航高度图与 RFID 掩码；固化 TS 2027 裁判黄金对拍测试向量。
2. **Phase 1（1v1 微操与吞吐闭环）**：跑通 GPU Warp（或 Node 无头）1v1 控热、掩体 PEEK、非对称 Critic 与单卡吞吐压测，锁定观测与 30 Hz 类操作手动作 Schema。
3. **Phase 2（故障适应 + 3v3 人机消融）**：加入在线故障注入与辅助 System-ID 头；上线 FCP 缺陷队友池与 `0x0303` 标点条件，在 SimMaster 联机房完成 `M0~M3` 真人双盲消融。
4. **Phase 3（7v7 联盟训练与实端部署）**：8×5090 跑通 7v7 完整赛制联盟训练与教师蒸馏；Web 端接入独立 Worker `AiPolicyControlProvider` 人机陪练，实车/雷达站验证原生 C++ ONNX 30 Hz 闭环控制。
