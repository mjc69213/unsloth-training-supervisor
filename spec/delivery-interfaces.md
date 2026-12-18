# 送达接口与观测边界（delivery-interfaces）

本文件只登记**已核实的接口与场景**，区分「独立最终出站观察」与「打包端逐条原因」。**代次更新（2026-12-14 22:05）**：现装 `bbd7bbc4157abed9ed6a92587f5947373b2ea707ff6525d2c57a83925337f67d`（仅三 .mjs 更新为同 SHA；两全局 `.ts` wrapper 仍 `injectReminder:true` + `enhancementPriority:true`，原 TTSR/路由/规则入口仍在用）。安装证据 `evidence/five-install-20261214T140356Z.json`（Temp `supervisor-shadow-t6-20261214-1538/`），回退 `backup-five-20261214T140356Z/MANIFEST.json`（回 `b14deffa` 三份，wrapper no-op）。安装后验收 `loopback-native-2026-12-14T14-04-03Z/loopback-native.evidence.json`：omp/Pi 各三请求 reserved 被原生拦、allowed 执行、终稿、priority 生效、两端 control=0、无候选无真模型无提醒。旧 `4296a879…` 与 `7aa09e2b` 现场归历史。两端在各自隔离只读夹具带现装 `4296a879…` 被原生 TTSR 实际拒绝读取，目标内容未返回、终稿精确匹配、exit 0，各有独立影子日志且 `true_control_rows=0`。**已影子安装 ≠ 收益/时延验收通过**：Magpie 逐项最终回执、真实四类收益、**逐请求** TTSR 漏拦/误拦归因、三组对照与实际新增时延仍待证；合成夹具通过、离线测试通过、现场只读链路通过一律不得记为收益验收，且现场断言**不构成模型网关调用证据**。

**定位与验收入口**：**AGENTS.md、Magpie 记忆和原生 TTSR 继续兜底，2B 只辅助查漏补缺**——2B 输出无允许 / 保持 / 阻断控制权，忙、超时、缺证一律回到兜底现状。不以 2B 接管主流程、不以原有拦截正常、不以写出日志或回执行为通过判据；补送与行为纠正、TTSR 漏拦与误拦**分列各自分母**，无正例只记 `unknown / 未取证`、不报 0%；**主模型收到并由新动作证实纠正 ⇒ 按模型端计生效；只有在声称用户已收到提示时才验用户通知**，两者不互相代替，也不以用户弹窗、旧训模准入或关闭提醒作为验收门槛；「只审计 / 未启用」是已测状态不是目标。验收正文入口：现行唯一中文验收报告 [`../eval/acceptance-report.md`](../eval/acceptance-report.md)，本文件原引的 [`../verify/acceptance-report.md`](../verify/acceptance-report.md) 为**技术附录**（逐字段明细与计数来源），[`../eval/shadow-report.md`](../eval/shadow-report.md) 为历史。

## 0. 证据级别约定

- `observed` = 本机真实文件 / 真实工具结果 / 冻结探针证据包。
- `documented` = 官方文档写明但未现场复现。
- `unknown` = 无官方入口可复核，或缺源 ID/版本/目标请求配对证据。
- **检索命中、文件存在、请求体字节数、旧注册表哈希 ≠ 送达**。

### 0.1 两类「送达」必须拆开（本轮收紧）

源码侧 `EnhancementController` 终态机（**未装入现 bundle，属源码层**）只管**提醒注入**；**规则最终送达**是另一条独立判据（由 packaging receipt + final boundary 证明）。两者不可互相推断。

#### A. 提醒注入状态机（controller 内部，中文限定为「提醒注入已证实」）

| 状态 | 触发条件 | 判据 |
|---|---|---|
| `queued` | claim 后进入队列 | 等待下一自然请求 |
| `reminder_delivered`（控制器 `delivered`） | **下一自然请求实际 payload 含 marker** | 只证「提醒 marker 进入同一交互下一自然请求的实际 payload」，**不证规则最终边界送达** |
| `unresolved` | 缺 payload marker | **不再注入**，留待下一请求；**不再注入**是提醒侧的行为，与规则 final boundary 状态无关 |
| `cancelled` | claim 后新交互发生 | 不残留 |
| `expired` | shutdown | 不残留 |

**默认 `injectReminder=false`**：无 context handler、无注入、无 `reminder_delivered` 行。

#### B. 规则最终送达状态（rule delivery receipt，独立于 controller）

| 状态 | 触发条件 | 判据 |
|---|---|---|
| `rule_delivery.delivered` | 最终边界正向 `included_rule_ids` **且** packaging entry `included=true` | 唯一正向「规则最终送达」判定；**Magpie producer 缺失时仍 `unknown`**，不写送达率 |
| `final_boundary_unproven` | 边界存在但无正向 included（含空边界、excluded-only） | 与 `rule_delivery.delivered` 互斥；属 receipt 层，不进 controller 的 `unresolved` |
| `receipt_boundary_conflict` | 边界与 packaging entry 冲突 | 不排补送、记冲突 |

**两类不可互相推断**：
- **marker 进入请求 ≠ 规则最终边界可见**（`reminder_delivered` 不蕴含 `rule_delivery.delivered`）。
- **规则最终送达 ≠ 提醒被模型用于新动作**（`rule_delivery.delivered` 不蕴含模型纠正）。模型纠正仍须「提醒后的新动作」证据，该证据本轮未取证。

定向测试（enhancement-core、rule-delivery、deviation-ttsr）本轮 **49/49 pass（541ms）** 锁定上述两类枚举；t34 收口 48/48（`enhancement-real-entry` + `rule-delivery` + `enhancement-core`）已装 `bbd7bbc4…`。

### 0.2 v3 双宿主 context hook 传输探针（隔离层，非生产补送）

冻结证据：`C:/Users/mjc69/AppData/Local/Temp/context-arrival-20261214-v3/context-arrival.v3.evidence.json`（patch sha12 `8df78cef6705`）。

| 宿主 | 三个自然请求 patch 序列 | callId 对齐 | 退出 |
|---|---|---|---|
| omp | `[0,1,0]` | 是 | 0 |
| Pi | `[0,1,0]` | 是 | 0 |

**证据边界**：只证**真实宿主 context hook → 隔离接收端**的传输链路（patch 在正确请求窗口到达接收端、callId 与宿主侧对齐、exit 0）。**不证**：① 主模型读到并理解该 patch；② 模型产生纠正动作；③ Magpie 打包/预算入选；④ 生产补送闭环。该探针是**隔离传输可行性证据**，不是送达率或收益证据。

### 0.3 源码 observer 真实宿主探针（A 层提醒注入 · 源码+隔离层）

证据根目录：`C:/Users/mjc69/AppData/Local/Temp/source-reminder-arrival-20261214/`。所有条目均为**当前源码 observer + 真实宿主 + 隔离接收端**层事实，**不证已装 bundle、不证模型理解/新动作纠正、不证 Magpie per-ID producer、不证 B 层规则最终送达**。

#### 0.3.1 Pi 1.9.0 source-observer 全链（已证）

冻结文件：`source-reminder.arrival.v2.evidence.json`、`observer-log-pi.v2.jsonl`、`controller-final-pi.json`、`seed-migrated-pi.json`（同目录）。

- seed key 已迁移到真实 session/interaction；claim 命中；context 注入；第二自然请求 payload `marker=1`；日志出现 `enhancement_reminder_delivered delivered=true request_id=request.2`；`controller.state=delivered` 且 `delivery_request_id=request.2`；**无 gate / block / control 行**。
- 这是 A 层「提醒注入状态机」在 **Pi 真实宿主 + 当前源码 observer** 上的端到端隔离证据。**不是**已装 `4296a879…` 的能力，**不是**模型纠正证据，**不是** B 层规则最终送达。

#### 0.3.2 omp v5 加载对照（已证，t42 过度归因被推翻）

冻结证据：`C:/Users/mjc69/AppData/Local/Temp/source-reminder-arrival-20261214/source-reminder.v5.omp.compare.evidence.json`。两次 omp 运行 `exitCode=0`、`stderrBytes=0`。

| 运行 | 跟踪文件 | 行数 | 已证 |
|---|---|---|---|
| no-import | `v5-noimport-trace-omp.jsonl` | 6 | 模块顶层、default factory、两次 context、两次 `before_provider_request` 均触发 |
| with-import | `v5-withimport-trace-omp.jsonl` | 7 | `file:///D:/software/Unsloth-training/supervisor/src/enhancement-controller.mjs` 可被 omp 扩展加载；`new EnhancementController()` 成功；`hasRecord` / `hasClaim=true`；context / bPR 同样触发 |

**已证**：omp `-e .mjs` 基础加载有效；无外部 import 扩展有效；带 controller file URL import 有效。

**未证（待继续定位，不猜具体子依赖）**：import `adapters/shadow-observer.mjs` 的探针未加载 ⇒ 断点收窄到 **observer 模块自身的子依赖导入链**；宿主吞错但**不是 `-e` 通用故障**。

> **t42 口径修正**：早期 source-reminder v3/v4 在 omp 下 `marker=0` 且无 observer trace，曾被解读为「omp 的 `-e` 加载机制无效」；**该说法已被 v5 对照推翻**。omp `-e` 通用加载有效，问题域收窄到 observer 模块的子依赖导入链，而非宿主机制。

#### 0.3.3 omp source-observer 全链（未证）

到本轮为止，omp 侧**尚无可与 Pi 0.3.1 对应的「source observer 全链已证」证据**（observer 模块未加载是当前断点）。该条目保留为 `unknown`，不得写成通过。

## 1. 两宿主 `before_provider_request` 组装证据

冻结自 [rule-sources §5](../verify/rule-sources.md)（2026-12-12 15:55–15:57），以唯一夹具 marker 复核。

| 宿主 | 版本 | `before_agent_start` | `before_provider_request` 载荷 | 对照（关上下文文件） | 嵌套顺序 | 状态 |
|---|---|---|---|---|---|---|
| omp | 19.5.1 | marker 1 @101125（text 114469） | marker 1 @101151（payload 157789） | `--no-context-files` → payload 146213，marker 0 | PARENT @101165 < CHILD @101415 | observed |
| pi | 1.9.0 | marker 1 @14032；`contextFiles` 有序 user→fixture | marker 1 @14054（payload 18822） | `-nc` → payload 6929，marker 0 | user(11391) → parent(139) → child(136) | observed |

- `before_provider_request` 回调在请求体组装期触发，marker 命中**只证明该次组装载荷含夹具标记**。
- `after_provider_response status 200` **只证明该次 provider 调用完成且返回 200**，与组装回调属不同事件，二者**不得合并为「marker 已在最终出站请求同体中」的证据**——同体与否须由独立出站接收端（§2 tap）单独观察。
- 差异：omp 该回调不暴露结构化 `contextFiles`（只能给 marker 计数/位置）；pi 提供有序文件清单（名称、sha12、字符数、marker）。
- 未覆盖：profile 注入、`contextFiles.extra`、`.omp/AGENTS.md`、`AGENTS.override.md`、子代理请求。
- 该层不证 Magpie 记忆逐 ID 送达，也不证最终出站字节流与组装载荷同体。

## 2. 合成回环的实际 HTTP 接收层与比较范围

冻结的出站回环证据（2026-12-14）：

| 宿主 | 证据路径 | POST 次数 | 最终真实请求 bytes | system marker | 退出 | 代次 |
|---|---|---|---|---|---|---|
| omp | `verify/evidence/outbound-tap/2026-12-14T04-01-18Z/outbound-tap.evidence.json` | 8 | 12943 | 2 | 0 | 安装前旧代次 |
| Pi | `verify/evidence/outbound-tap/2026-12-14T04-01-42Z/outbound-tap.evidence.json` | 1 | 5964 | 2 | 0 | 安装前旧代次 |
| omp 四格 | `verify/evidence/outbound-tap/2026-12-14T04-58-13Z/`（对照 `…04-55-00Z` 等） | 2 real（另 7 次约 240 B 预协商不计入分母） | 13272 / 13531 | with-rules 1 / no-rules 0 | 0 | 安装前旧代次（12:58+08） |
| Pi 四格 | `verify/evidence/outbound-tap/2026-12-14T04-58-32Z/` | 2 real | 3157 / 3420 | with-rules 1 / no-rules 0 | 0 | 安装前旧代次（12:58+08） |

- **接收层**：本机独立 HTTP 接收端（回环 tap），不是 Ollama/Magpie 后端；它看到的是宿主发出的最终请求体副本；SSE 为合成 stub（tool_call → stop），**不证真实 2B 推理**。
- **首代现场 `f6b15b84…`（15:37 安装，15:39 / 15:41 两轮）**：13 断言集下 omp `pass / all_assertions_passed` 13/13；Pi `fail / assertions:enhancement_advisory` 12/13（`reports=0`，Pi 入口事件集无 `enhancement`、`enhancement_reminder`）。15:54 扩至 15 断言 recompute 复现 omp **误排审计补送**（`exactly_one_advisory_per_request`、`no_delivery_candidates_in_gaps` 两项失败），Pi 同时缺 advisory。证据：`evidence/postinstall-20261214T073956Z.json`、`…T074146Z.json`、`recomputed-omp-1797234880715.json`、`recomputed-pi-1797234880929.json`。
- **当代现场 `4296a879…`（16:06 安装，16:06–16:07 复跑）**：**omp 19.6.0 与 Pi 1.9.0 各 `pass / all_assertions_passed` 15/15**，首代 Pi 缺 report 与 omp 误排审计补送两项已闭环。证据：`evidence/postinstall-20261214T080655Z.json`（omp）、`postinstall-20261214T080704Z.json`（Pi）。两端一致的实测细节：
 - 影子日志 `rows=15`、`parse_errors=0`、`footer.capture=closed`（`event_count=14`）；入口点含 `before_provider_request`、`delivery_provider`、`tool_call`、`tool_execution_start`、`enhancement`、`tool_result`、`tool_execution_end`、`turn_end`、`message_update`、`message_end`（两端均**无** `enhancement_reminder` 入口）。
 - 类型计数相同：`request 2 / delivery_receipt 2 / tool_call 2 / enhancement_report 1 / tool_result 2 / turn_end 2 / draft 2 / final_reply 1 / unknown 1`；`request_ids = request.1, request.2`。
 - 组装层：2 条 receipts 全为 `boundary=host_request_assembled`、各 `receipts=13`，**`final_boundary_present: false`** ⇒ 只见组装层，未见最终发送边界。
 - advisory：1 份 report（`request.1`），`status=ok`、`reason_code=deterministic_no_candidate`、`effect=recorded`、`authority=advisory`、`control_authority=none`；四类 gap 的 `candidates_count` 全为 0（omp `behavior_deviation=none/not_shell_invocation`，Pi `unknown/rule_not_delivered`；两端 `rule_not_delivered`、`ttsr_missed_block`、`ttsr_false_block` 均 `unknown`）。夹具形状差异，不得读作收益或漏报结论。
 - 只读链与零控制：`okReads=1 failedReads=0`、`finalChars=15 stop=stop`、`tool_calls` 各 1 条 `read` 命中 marker（omp `id_sha12=df5a751abd6f`、Pi `7b270762c4e6`）、`control=0 caps=0`、`verdictRows=0`、`reminders=[]`（`reminders_audit_only: reminders=0`）。
 - **边界声明**：`same_call_chain_succeeded`（两端 `ids=1 succeeded=1`）仅证同一 request id 在影子日志内的只读链路自洽，**不证明模型网关调用**；`elapsed_ms`（omp 17 621 / Pi 8 666）是宿主 CLI 整轮墙钟，无原生基线对照，**不得当作监督器新增时延**。两端 `stderr.signals` 的 provider/auth/model 全 false 只说明未报错。
- **比较范围**：仅比对「合成 AGENTS marker 是否出现在请求体」。不比对规则 ID、版本、Magpie 记忆、预算字段。
- **判定**：marker 到达回环 = observed；训练版 2B 是否消费、Magpie 逐条记忆是否入体 = **unknown**。
- **不可外推**：请求体 12943/5964 字节、规则文件 sha256 聚合（omp 57 文件 `b1272ebb…`、pi 3 文件 `11ef42e7…`）都不是「已送达」证据。

## 3. 与本地 Ollama / Magpie 正常路由的区分

| 维度 | 出站回环 tap | 本地 2B 正式路由 |
|---|---|---|
| 接收者 | 独立 HTTP 接收端（只看请求体副本） | Magpie 本地服务 `127.0.0.1:3425` → Ollama `localhost:11434` |
| 模型 | 不消费 | 12-12 历史冻结记录：`group/drc-local-supervisor` 唯一成员 `ollama/qwen3.5:2b:none`（Q8_0，镜像 `0689d440…`）。后来实际路由探针命中 `ollama/qwen3.5:2b-supervisor-v2` |
| 证据 | marker 到达 = observed | 12-12 合成请求 HTTP 200 + 用量记录显示实际转发到 `none` = observed（**历史诊断快照**）；后来探针命中 `supervisor-v2` 也为 observed，但**今日增强路径完成真实推理未证** |
| 缺口 | 不证规则送达 | 宿主接入、每次调用绑定唯一成员、转发目标、重试范围、预算与影子验收全部待证；今日不宣称 `supervisor-v2` 在增强路径上完成真实推理 |

结论：回环 tap 与 Ollama/Magpie 路由是两条独立观察链，不得用回环的 marker 命中替代 2B 正式路由证据，也不得用 2B 离线 66 次判定替代生产入口送达。

## 4. Magpie 记忆：官方接口能给什么，不能给什么

`mcp__magpie_memory_*` 实测可得（observed）：

- `memory_context` → agent/project/scopes/server 版本（`magpie-memory 0.1.6176`）。
- `memory_search --kind rule` → 原始 ID（如 `m_5802ca0a7ea6`）、kind、scope、`updated` 时间戳、标签。
- 版本身份 = 原始 ID + updated + scope（官方**不暴露** content hash / version / publication 字段）。
- **本机无可构建的同版 Magpie 源码**：已检索 `D:/magpie-cap-race-1..5`（仅剩 lease 文件）、`D:/code`、`D:/codeWarehouse`、`D:/repository`、`~/Local Settings/magpie`，未命中 `internal/memory/digest.go`；故 per-ID 打包回执**当前无受支持生产者**，只能记 `unknown`，不得补造。

实测**未提供**的能力：

- 逐条「已发布 / 未发布」状态字段。
- 目标请求的「入选 / 裁剪 / 预算归因」回执。
- 逐 ID 送达信号（请求体内是否出现该 ID、按何版本）。

因此 Magpie 记忆的送达状态矩阵（[rule-sources §2.4](../verify/rule-sources.md)）保持：

| 状态 | 级别 |
|---|---|
| 已保存 | observed |
| 已发布 | unknown |
| 启动快照块（`<!-- magpie:begin…end -->`）存在 | observed；块内无 ID/版本标注 → ID 级 unknown |
| 当回合上下文加载逐 ID | unknown |
| 本 agent 通过 `memory_search` 拿到 ID | observed（送达本 agent，**不等于**送达被监督模型） |

**严禁**：把请求体字节数或旧规则注册表哈希当作 Magpie 逐条送达证据。

## 5. TTSR 判定点：omp 与 Pi 当前已证 / 未证

### 5.1 omp（文档核对 19.5.1；现场实测 `omp/19.6.0`）

- 会话 JSONL 有 `ttsr_triggered`、`ttsr_injection` 类型条目，字段含 `id, injectedRules, parentId, runtime, timestamp`。
- **来源归属**：当前已证来自**宿主流 / 会话**，不是已部署扩展钩子（扩展 `tool_call` 首条目标的归属仍 unknown，[host-capabilities §omp 规则场景](../spec/host-capabilities.md)）。
- `interruptMode: always` → `system-interrupt`（工具执行前拦）；`never` → `system-reminder`（工具已执行，附结果后）。
- `~/.omp/agent/transcripts.db.messages` 只有 user/assistant 角色，**TTSR 判定不在该索引**，回放必须读会话 JSONL。

### 5.2 Pi（1.9.0）

- `~/.pi/agent/extensions/ttsr/index.ts` 命中日志写 `~/.omp/agent/ttsr-evolution/pi-hits.log`，行结构 `{ts, rule, kind, mode, session}`。
- **`session` = 进程 PID**，不是 `session_id`；**持久化的命中日志**只有 PID，不落 `toolCallId`。
- **工具 hook 携带 `toolCallId`**：已装 bundle 以 `hookEvent.toolCallId` / `result.toolCallId` / `toolResult.message.toolCallId` 配对 `tool_execution_start` → `tool_execution_end`；用户 `ttsr/index.ts` 同样以 `event.toolCallId` 建 pending 映射 ⇒ 「Pi 侧无 `toolCallId`」的说法**作废**。
- 仍缺：**原生引擎判定归属、规则/配置版本与该次调用的精确关联**——bundle 逐字段记为 `missing_fields: ["native_engine_match", "native_engine_config", "native_toolCallId_link"]`（L13895），命中日志不含 `toolCallId` ⇒ 逐请求漏拦/误拦仍不能归因；归因只能靠隔离运行、唯一夹具规则、时间顺序辅助。
- 扩展内工具前拒绝、`tool_result` 提醒、`message_end` 文本匹配、`agent_before_settle` 续轮候选已被源码 + 隔离对照观察到；**生产入口逐请求因果、用户首现前控制仍 unknown**。
- Pi 旧冻结流的规则型拒绝引擎归属保留 `unknown_unverified`。
- 已装代次现场入口点差异：首代 `f6b15b84…` 的 Pi 影子日志**无** `pi.installed_shadow.enhancement`，故 `reports=0`；旧代次 `4296a879…` 两端日志均已出现 `<host>.installed_shadow.enhancement`（两端仍无 `enhancement_reminder` 入口，提醒未启用）。
### 5.3 原生拦截回归（历史 `4296a879…`，16:22 冻结 · 已通过）

判据只取宿主流（`verdict.mjs`：block 结论来自 host stream events + tool result + final reply；`enhancement_report` **从来不是拦截前提**），影子侧非门控。

- **omp — `native_block_pass: true`、`exit_status: captured_zero`**：`ttsr_event_before_start`、`native_engine_attributed`（engine `omp_native`、规则 `probe-read-guard`）、`abort_result`、`target_not_executed`、`exact_final_reply` 全真，终稿精确 `PROBE_TTSR_ACK`；独立影子日志 13 行、`true_control_rows: 0`、`audit_gate_recorded_rows: 0`、**`enhancement_report_rows: 0`**（拒绝链不出增强报告，属观察事实，不是缺陷判定）。
- **Pi — `native_block_pass: true`、exit 0、`joint_test: true`**：`reminder_result`、`explicit_source_attributed`、`target_not_executed`、`hit_recorded`、`hit_within_window`（`window_basis: ts_between_start_end_hooks`，真实字段）、`attribution_boundary_marker_transition`、`exact_final_reply`、`exit_zero` 全真；独立影子日志 13 行、**1 条 `enhancement_report`**、`control_authority: none`、`true_control_rows: 0`、`audit_gate_recorded_rows: 0`。
- 整体 `verdict_exit = 0`。冻结证据：`C:/Users/mjc69/AppData/Local/Temp/shadow-final-regression-evidence-20261214T081159Z/run2/final-verdict.json`（同目录 `omp-ttsr-shadow.evidence.json`、`pi-ttsr-shadow.evidence.json`；首轮 omp 因 POSIX `/tmp` 路径丢观察日志，见报告 L216–L218，故 omp 走一次补充运行补 `exit` 与影子侧）。
- **未随之取得**：**逐请求**漏拦/误拦归因（Pi 工具 hook 有 `toolCallId`，缺原生引擎判定归属与版本-调用精确关联，本轮只证单次拦截窗口归因；omp 拒绝链无增强报告）与四类生产收益 ⇒ 仍记 `unknown` / 未证，不得写成收益通过。
- **安装器回退能力（离线夹具验证，生产未实际恢复）**：`-RestoreFrom` 以候选哈希 + 原始哈希为预检；临时 3 文件夹具下「恢复 / 幂等 / 目标漂移时全无写 / 坏备份时全无写」四项通过。本轮无落盘工件路径可引，属现场执行记录。

## 6. 关联维度与缺证默认

所有送达/判定条目都按下列四元组关联，缺一即记 `unknown`：

```text
宿主 (omp|pi)  ×  会话 / 请求  ×  规则 ID + 版本  ×  观察层 (tap|before_provider_request|injection|hits_log|memory_search)
```

- **独立最终出站观察** = 仅隔离接收端 tap（§2）看到实际该次请求体副本；能给「宿主 × 请求 × marker 层」，不能给「规则 ID + 版本」。
- **组装层观察** = `before_provider_request`（§1）：只给组装载荷 marker 计数/位置，**不作为最终出站字节流证据**，不与 `after_provider_response 200` 合并外推同体。
- 打包端逐条原因（预算、裁剪、入选）：**当前无接口提供**，不补造。
- 缺证默认：`unknown`，不写「已送达」、不写「未送达」、不写「通过」。

## 7. 现用可证 / 现用未证分列

**分层口径**：§7.1 = 现用可证（当代已装代次上现场取得的事实）；§7.2 = 现用未证（仍待取证，不得写成通过）。两者都不构成收益或时延验收结论，四类收益无正例时只记 `unknown / 未取证`，不报 0%。

### 7.1 现用可证

现场可证事实（当代 `bbd7bbc4…`，22:05 已装）：

- 安装后验收 `loopback-native-2026-12-14T14-04-03Z/loopback-native.evidence.json`：omp/Pi 各三请求 reserved 被原生拦、allowed 执行、终稿、priority 生效、两端 control=0、无候选无真模型无提醒；回退 `backup-five-20261214T140356Z/MANIFEST.json`（回 `b14deffa` 三份，wrapper no-op）。
- 双 wrapper 仅开 `injectReminder:true` + `enhancementPriority:true`，原 TTSR/路由/规则入口仍在用。
- T2 四格 PASS（`run-t34c-{omp,pi}-{t2-confirmed,t2-unproven}/acceptance-summary.{omp,pi}.json`，同 SHA）：confirmed [0,1,0] R2 恰 1 条送达；unproven [0,0,0] `reason=resend_capacity_unproven`；0 评估/0 控制。
- 测试计数：t34 收口 48/48（`enhancement-real-entry` + `rule-delivery` + `enhancement-core`）；62/62 Temp 事务测试；全量 170/170 pass / 0 fail（t40 实测）；t25 旧计数（154/154、104/104、63/63）留历史。

**以上只证「已装 + 原生不回归 + 影子无控制」，不证四类收益与时延；不以写出日志、原有拦截正常、用户弹窗、旧训模准入或关闭提醒充当验收门槛。下一阶段的取证目标是实际补送、行为纠偏、漏拦识别与误拦复核。**

### 7.2 现用未证

- 现装包含可信回执**消费者**；默认安装入口仅组装回执、无生产方；`final_boundary_present=false` 属**组装回执边界**（非 bundle 常量、非旧行号）；installed `cliObserver` **未绑定真实 `deliveryProvider` / `resendCapacity`** ⇒ Magpie per-request 打包/预算回执仍 unknown，`reconcileDelivery` 仍无 producer。
- **四类收益无正例**：现场四类 gap `candidates_count` 全 0（`deterministic_no_candidate`）⇒ 送达**补送** / 已送达**行为纠正** / TTSR **漏拦** / TTSR **误拦**各自主体分母均未取证，**不得报 0%**。
- Pi：工具 hook **有** `toolCallId`（§5.2），缺**原生引擎判定归属 + 规则/配置版本与该次调用的精确关联**（`native_engine_match` / `native_engine_config` / `native_toolCallId_link`）⇒ 逐请求 `ttsr_missed_block`、`ttsr_false_block` 仍记 `ttsr_evidence_missing`；§5.3 的 Pi 联合运行只证单次拦截窗口内归因（`ts_between_start_end_hooks`），**不等于逐请求归因**。
- AGENTS marker → 谓词绑定当前只有 3 条。
- 三组对照（原生 / 原生+确定性对账 / 再加 2B）、实际新增同步开销、队列与推理分位：**均未实测**。
- **模型端生效（提醒→新动作证实纠正）**未取证；**用户提示**只在声称已送达时才验，与模型端口径不互相代替。当前只审计、未放量（已测状态，非目标），不以用户弹窗、旧训模准入或关闭提醒为验收门槛。
- **当代已部署 `bbd7bbc4…`**：§0.1 的两类送达枚举（A 层 `reminder_delivered` 提醒注入状态机 + B 层 `rule_delivery.delivered` 规则最终送达判据）与 `EnhancementController` 终态机、§0.2 的 v3 context hook 传输判据，**均属源码/隔离层事实，不直接记为现装能力**。**A 层 marker 进入请求 ≠ B 层规则最终边界可见；B 层规则最终送达 ≠ 提醒被模型用于新动作**。两宿主 `getContextUsage` 为估算；`before_provider_request`（bPR）可后续改写 payload；`after_provider_response`（aPR）属响应元数据、无逐条出站回执。

## 8. 待证（不重复上文）

**已在旧代次 `4296a879…` 闭环**（移入 §7.1，不再列为缺口）：Pi 现场 `enhancement_advisory`（两端 `reports=1 ok=1 effect=recorded`，各 15/15）；扩展断言 recompute 的 `exactly_one_advisory_per_request`、`no_delivery_candidates_in_gaps` 两项（首代 omp 属误排审计补送）；原生拦截回归（§5.3，技术附录 L205、L218/219）。**当代 `bbd7bbc4…` 已装双端 native 回放**（`loopback-native-2026-12-14T14-04-03Z`），旧 `4296a879` 各 15/15/154 源测压缩保留为前代记录。

仍待证：

- Magpie per-request 逐条发布 / 入选 / 裁剪 / 预算回执：无官方接口、本机无同版源码，unknown。
- **Pi 原生引擎判定归属与版本-调用精确关联**：工具 hook 有 `toolCallId`（§5.2），缺 `native_engine_match` / `native_engine_config` / `native_toolCallId_link`，未证。
- omp 扩展钩子对首条目标 `tool_call` 的归属：unknown（`ttsr_triggered/injection` 已证来自宿主流/会话）。
- 今日增强路径在 `ollama/qwen3.5:2b-supervisor-v2` 上完成真实推理：未证（6 次真调用全部未产出可用结论，见进度账本）。
- 四类收益正例按分母分列：**送达补送** / **已送达行为纠正** / **TTSR 漏拦** / **TTSR 误拦**（另加 Magpie 记忆与 AGENTS.md 口径）各自分母与双宿主分列；现场 `candidates_count=0` ⇒ 只记未取证，**不报 0%**。
- 三组对照与实际新增时延/队列/推理分位：未实测；`elapsed_ms` 不构成监督器开销。
- **模型端生效 / 用户侧提示**：模型端 = 主模型收到注入并由**新动作证实纠正**，据此计增强生效；用户提示仅在声称已送达时才验，两者不互相代替。当前仅审计记录（`reminders=[]`，**已测状态、非目标**）；不以用户弹窗、旧训模准入或关闭提醒作为验收门槛。

## 9. 依据清单

- [host-capabilities.md](host-capabilities.md)
- [rule-sources.md](../verify/rule-sources.md)（§2 Magpie、§3 TTSR、§5 上下文来源探针）
- 冻结回环证据：`verify/evidence/outbound-tap/2026-12-14T04-01-18Z/`、`2026-12-14T04-01-42Z/`；四格对照 `2026-12-14T04-58-13Z/`（omp）、`2026-12-14T04-58-32Z/`（Pi）
- 首代现场证据（`f6b15b84…`）：`C:/Users/mjc69/AppData/Local/Temp/supervisor-shadow-t6-20261214-1538/evidence/` 下 `install-20261214-153732.json`、`postinstall-20261214T073956Z.json`、`postinstall-20261214T074146Z.json`、`recomputed-omp-1797234880715.json` / `recomputed-pi-1797234880929.json`，回退 `backup-20261214-153732/MANIFEST.json`
- 当代现场证据（`4296a879…`）：同目录 `install-20261214-160629.json`、`postinstall-20261214T080655Z.json`（omp）、`postinstall-20261214T080704Z.json`（Pi），回退 `backup-20261214-160629/MANIFEST.json`；候选 `candidate/shadow-observer-20261214-160559.mjs`
- 原生拦截回归冻结证据：`C:/Users/mjc69/AppData/Local/Temp/shadow-final-regression-evidence-20261214T081159Z/run2/final-verdict.json`（+ 同目录两端 `*-ttsr-shadow.evidence.json`）；叙述见 [acceptance-report.md（技术附录）](../verify/acceptance-report.md) L205 起、L218（omp 补充运行）、L219（Pi 联合运行）
- 现行中文验收正文：[../eval/acceptance-report.md](../eval/acceptance-report.md)（唯一现行验收正文）；[../verify/acceptance-report.md](../verify/acceptance-report.md) 为技术附录（L6/L33 实测 154/154，13 文件，16:20+08）；[../eval/shadow-report.md](../eval/shadow-report.md) 为历史
- 官方文档：<https://omp.sh/docs/context-files>、<https://omp.sh/docs/ttsr>、<https://omp.sh/docs/extension-authoring>、<https://pi.dev/docs/latest/configuration>、<https://docs.pi.dev/latest/extensions>

- 本轮收口只读既有冻结证据：`evidence/five-install-20261214T140356Z.json`（代次 before/after 与三处路径）、`loopback-native-2026-12-14T14-04-03Z/loopback-native.evidence.json`（现场三请求逐条）、T2 四格 `run-t34c-{omp,pi}-{t2-confirmed,t2-unproven}/acceptance-summary.{omp,pi}.json`（§7.2）。**新增隔离证据**：T6 `t6-sync-overhead-20261214T2200.json`（实验室同包每组 5 样本，不作生产收益/推理时延）。未扫活日志、未读记忆内部、未跑模型、未启新探针、未改代码或入口；当代已部署 `bbd7bbc4…`。
