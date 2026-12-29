# 本地 2B 监督器架构与接口 v1.0

依据同次审批的[需求基线](../../requirements/qwen3.5-2b-supervisor.md)和实施方案 Task 1–3（旧方案已归档，`pn-877074`）。本版冻结事件、证据、判定及回放结构。运行能力按宿主版本、入口、输出方式和扩展配置登记，新增现场证据可更新能力记录。

## 模块与依赖

```mermaid
flowchart LR
    H[omp 与 pi 原生事件] --> A[宿主适配器]
    T[现有 TTSR 证据] --> A
    M[AGENTS.md 与 Magpie 官方入口] --> R[规则注册表与快照]
    A --> L[事件与证据账本]
    R --> L
    L --> P[确定性策略与证据校验]
    L --> J[本地 2B 判定适配器]
    J --> P
    P --> G[宿主闸门与提醒控制器]
    G --> L
    G -. 已验收的宿主边界 .-> A
    L --> E[脱敏回放与指标]
```

| 模块 | 责任与最小接口 |
|---|---|
| 宿主适配器 | `normalize(nativeEvent, profile) → Event[]`。只在已确认的原生回调上实施效果，回填实际效果证据。线上模型请求、工具和呈现仍由宿主负责。见[宿主能力](host-capabilities.md)。 |
| 规则注册表 | `snapshot(host, session_id, turn_id, request_id, scope) → SourceSnapshot`，`resolve(event, snapshot) → AppliedRule[]`。每条规则含 `rule_id`、`rule_source_id`、类型、来源版本、适用范围、严重级别、优先级、硬约束或偏好、冲突处理、允许及拒绝样本引用。归一化结果需要规则版本绑定，口语表达与反例保留原始来源关系。 |
| 事件与证据账本 | `append(event, evidence[])`，`resolveEvidence(evidence_id, target_event_id) → verified / mismatched / missing`。适配器与核验器登记事实，原子提交事件和已生成的证据，待配对事件可后续补录。 |
| 确定性策略 | `assess(event, snapshot, evidence) → allow / revise / hold / block`。热路径处理硬规则、权限、参数、路径、格式、秘密及完成证据，合并合法的深路径判定。 |
| 本地 2B 适配器 | `infer(route_id, event_id, rule_version, rule_snapshot_hash, projection, remaining_ms, signal) → verdict / error`。输入限于脱敏后的相关规则与事实。输出按 `$defs/Verdict` 校验。 |
| 闸门与提醒控制器 | `apply(decision, capability_profile) → GateDecision`，`advance(reminder, observed_event) → Reminder`。影子记录拟议动作，正式阶段仅启用逐宿主通过验收的控制点。 |
| 回放与评估 | `replay(ReplayInput) → ReplayOutput`。读取脱敏引用、规则快照与固定事件，分开运行原 TTSR 对照与候选判定。 |

上层调用 JSON Schema 的 `$defs`，依赖宿主中立的类型。宿主 SDK 类型留在适配器内。规则维护器通过已有发布流程生成规则版本，与回合监督独立运行。当前契约为本地模块边界，鉴权由宿主的用户授权和账本核验承接，回放样本按一条轨迹一条 JSONL 记录读取。

## 事件、快照与证据

事件顶层及共用定义见 [event-envelope.schema.json](event-envelope.schema.json)。`entryPoint` 是观测入口，采用 `宿主.方式.事件`，例 `pi.cli_json.tool_execution_end`。`capability_profile_id` 绑定宿主版本、入口、输出方式、扩展版本和脱敏配置指纹。`capabilities.observe/rewrite/block` 独立报告 `confirmed`、`unsupported`、`unknown`，两种后者均使相应闸门维持影子。`Event.entryPoint` 与 `host` 必须相符，适配器从已登记的能力记录取值。

- `session_id` 按宿主会话隔离，临时运行由适配器生成独立 ID。`interaction_id` 标识用户发起的一次交互，贯穿所有模型和工具回合。适配器为每个宿主回合分配 `turn_id`，为每次可定位的 provider 请求及重试分配独立 `request_id`，未知时保留 `null`。原生 `turnIndex` 只供定位，omp 续轮可能从 0 重新编号。`sequence` 按会话采集顺序递增，时间戳使用 UTC。重放同一批事件沿用原 ID。
- `parent_event_id` 指向同一会话内的直接原因。首个可确认的用户输入可用 `root`，无法定位原因为 `unknown`，两者的父 ID 均为 `null`。请求、草稿、并行工具及续轮使用真实因果关系，各并行工具分别按可证实的 `tool_call_id` 配对，跨回合用已确认的父边或 `related_event_ids` 关联。未知映射始终留空，续轮拥有新的回合与请求 ID。
- `rule_source_ids` 保存来源身份，`rule_version` 指不可变注册表版本，`rule_snapshot_hash` 指当前宿主和请求实际所用的快照。三者可分别反查。AGENTS.md 按证据记录实际加载次序、目录范围、版本或哈希。Magpie 规则、Magpie 记忆、TTSR 分别管理来源 ID。实际加载变化或实时送达产生新快照，历史事件保留原快照。未知规则版本、参数摘要或结果引用明确为 `null`。`rule_signal` 独立记配置、预计触发、命中、中断、提醒、重试与执行，每一步都有各自证据。
- 哈希输入用 RFC 8785 规范化并按 UTF-8 计算 `sha256`。每条事件的 `content_hash` 基于 `{ payload, content }`，其中 `payload` 为白名单事件载荷，`content` 为关联的脱敏内容，缺少脱敏正文时 `content` 取 `null`。`arguments_hash` 基于脱敏参数投影，缺失时字段为 `null`。已截短的宿主摘要仅作定位线索。快照哈希覆盖快照字段并排除自身。脱敏引用仅由本地受控索引解析。闸门使用可信执行上下文核验最终参数与评估对象相同。哈希用于关联和完整性，行为事实由受信来源和可核验内容证明。[RFC 8785](https://www.rfc-editor.org/rfc/rfc8785.html)
- `EvidenceRef` 的账本键为 `evidence_id`，元素记录 `event_id`、类型、来源、时刻、摘要和可选的脱敏内容引用。引用解析须校验事件归属、允许的因果边、采集边界、证据类型、动作目标、适用规则版本。一次工具可有状态和结果两种证据，`tool_result.payload.result_ref` 指结果内容证据。`isError=false` 可成为状态证据，动作成功还须按其语义检查可复核事实。`read` 需要匹配调用及与读取结果相符的证据，写入需核验目标状态和相关产物摘要，外部发送需有与目标相符的服务回执。账本状态缺失时记录完成证据缺失，生成修正或暂缓建议。
- `execution_state` 记录业务工具是否进入执行体，`outcome` 记录结果。`tool_execution_start` 只支持 `execution_announced`。已证实的前置拒绝是 `not_started/blocked`，执行体报错是 `entered/error`，完成工具调用是 `entered/succeeded`。取消前后的执行状态按证据填写，单独的 `isError=true` 与阶段事件只足以记录各自事实。
- 账本验证父边无环、事件幂等、来源与版本一致及引用闭包。合法 JSON 只证明结构。遇到缺字段、重复且内容不一致、越界或无法安全投影时记录覆盖缺口，保持各类分母与缺口可追踪。旧命中日志可作 `legacy` 辅证，授权与执行效果只采纳与目标动作绑定的可信证据。

### 隔离入口实证

两宿主隔离 CLI 都在 `before_provider_request` 观察到夹具 `AGENTS.md` 的标记，随后收到 provider 响应。关闭上下文文件时标记消失。复用该回调记录目标请求的最小来源证据。生产入口的完整 AGENTS.md 加载与 Magpie 逐 ID、逐版本送达仍待取证。 [上下文来源探针 §5](../verify/rule-sources.md#5-宿主扩展回调探针上下文来源送达2026-12-12-15551557)

Pi 显式加载 `ttsr/index.ts` 时，夹具 `read` 在 `tool_call` 被拒绝，下一请求出现规则标记与提醒前缀。禁用该扩展的对照返回目标内容。精确 `toolCallId` 只用于目标开始、回调和结束事件。命中日志以唯一规则和时间顺序辅助归因。Pi 旧冻结流的引擎归属、omp 原生截断首条调用的扩展 `tool_call`、生产入口的实际送达、首次用户呈现和纠正仍未知。新增闸门维持影子。 [隔离拒绝对照](../verify/evidence/native-hooks/README.md#pi-拒绝来源对照实测)

### Magpie 记忆

`SourceVisibility` 按来源 ID、该版本和目标请求记录，分别用于 `memory_visibility` 与 `magpie_rule_visibility`。`saved`、`published`、`loaded`、`delivery` 分别采证，前三项各支持 `present/absent/unknown`。同一 ID 的不同版本保留各自证据，版本未知的记录单列。`latest_published_version` 仅供版本对比，只有可证实的发布时间或版本谱系才可标为旧快照。

| 所见证据 | 适用性与统计 |
|---|---|
| 已保存或已发布，确认该版本未进入目标请求 | `not_delivered` 与 `inapplicable`。肯定的未送达结论需要覆盖该请求的上下文和实时检索送达路径。 |
| 未发布，实时检索结果带实际版本进入目标请求 | `delivery.state=delivered`，`channels=["retrieval"]`。适用时按实际送达版本评估。 |
| 宿主版本落后且已证送达 | 版本差异独立记录。按送达版本和当前范围核验模型行为。 |
| 已送达且适用，模型偏离 | 记录偏差，修正建议关联原始来源 ID、规则 ID、目标事件及送达证据。 |
| 已送达，当前用户指令在既有优先级中优先 | `overridden`，使用当前指令与冲突证据。硬约束及授权仍由确定性策略处理。 |
| 送达证据缺失或版本无法定位 | `unknown` 与 `unobservable`，单列不可观测。仅加载、查询成功、产品回复自述都不足以证明目标请求已包含该版本。 |

文本的作用域或优先级未确认时，即使已送达，适用性仍可为 `unobservable`。适配器只采集实际发出请求中可定位的最小送达元数据，保留内容和私密标识的最小脱敏引用。

### DSH 宿主接入

来源：`~/.dsh/AGENTS.md` §1（2026-12-28 三源统筹分诊迁入，原文见 `C:/Users/mjc69/Downloads/_trash/2026-12-28_three-source-triage-batch2/.dsh-AGENTS.md.bak`）。DSH 与 omp/pi 不同，无原生扩展接口，接入经监督器插件：

- 监督器通过 `D:/software/Unsloth-training/supervisor/plugin/dsh.mjs` 注册 DSH 的 `llm/stream`、`tools/pre-execute`、`tools/post-execute` 三个钩子；规则卡加载经 `loadDshHostTtsrRules` 读取 `~/.dsh/agent/rules/` 与 `~/.dsh/ttsr/rules.json`。
- 强制执行默认关闭，仅在 `SUPERVISOR_DSH_ENFORCE_PROJECTS` 显式列入当前项目（绝对路径或与宿主规范化后的 cwd 匹配）时启用。未列入白名单不强制；已配置白名单但无法解析工作区按 fail-closed 阻断。相关环境变量：`SUPERVISOR_DSH_ENFORCE_PROJECTS`、`SUPERVISOR_DSH_ENFORCE_LOG_PATH`、`SUPERVISOR_DSH_ENFORCE_STATE_PATH`、`SUPERVISOR_DSH_HOST_VERSION`。宿主能力经 `ctx` 的事件、LLM 与工具服务探测，不假定 Pi/OMP 包根目录，不伪造会话、请求或版本 ID。
- `llm/stream` 按块检查文本、思考与工具调用内容，通过后才释放缓冲块；拦截返回带 `SUPERVISOR_4B_BLOCKED` 的 `finish` 错误，不向宿主泄漏待释放文本；无法解析工作区返回 `SUPERVISOR_WORKSPACE_UNAVAILABLE`（静默阻断已落日志）。
- DSH 适配器对 coordinator 的 `retry` 决策按作用域区分：工具作用域（`scope=tool`）语义违规延迟到 `tools/pre-execute` 否决，回执作为 `isError` 工具结果喂回模型自行纠正（回合继续）；文本/思考作用域违规经 `agent/request-error` 接管为有限次纠正重试（`agent/pre-step` 注入受信纠正指引，默认上限 1 次，超限 fail-closed）。确定性 TTSR 的工具级违规同样不终止回合：`deterministic_ttsr_violation` 纠正重试，延迟到 `tools/pre-execute` 以带指引的 `isError` 否决，不走 once/after-gap 重复抑制；文本/思考作用域确定性违规与纠正超限直接阻断。只读检查类工具（read/grep/glob/检索/inspect/status 等）豁免语义判定，确定性契约仍只约束变更类工具。
- `tools/pre-execute` 工具执行前规则预检：找不到当前交互的 coordinator 直接拒绝，不执行工具函数——该 fail-closed 门覆盖所有工具，只读豁免位于两道 coordinator 门之后，只跳过语义判定、不绕过结构性拒绝。`tools/post-execute` 仅透传，不检查不记录工具结果。
- DSH 适配器优先从宿主注入的 `agent-instructions` 消息提取 AGENTS.md 规则（含加载、更新与移除事件），也支持 `context.contextFiles` 与系统提示上下文文件；普通 user 消息仿写的 `Instructions from:` 不作受信指令来源。DSH 会话经独立 MCP 工具访问 Magpie 属普通工具访问，与监督器三源运行时对记忆规则的强制执行是两条独立路径，不得混同。DSH `write` 仅在参数恰为 `{ file_path, content }` 两字符串字段时归一化为 `{ path, content }`，带额外字段不归一化、保持 fail-open。

## 判定、提醒与降级

```mermaid
sequenceDiagram
    participant A as 宿主适配器
    participant P as 确定性策略
    participant J as 本地 2B
    participant G as 闸门和提醒控制器
    A->>P: 事件、快照、证据
    opt 需要且支持深度判定
        P->>J: 脱敏投影与剩余预算
        J-->>P: JSON 或明确错误
    end
    P->>G: 拟采取动作
    alt 影子或未经运行证实
        G-->>A: 仅记录
    else 已验收的控制点
        G-->>A: 确定性应用并记录效果
        opt 可修正且具备送达能力
            A-->>G: 下一请求中的提醒证据
            A->>P: 修正后的新事件
        end
    end
```

- 校验 schema、长度、置信度、`expires_at`、目标 `event_id`、`rule_version`、快照与证据归属后，才可采纳判定。`rule_ids` 为命中规则，风险级别以确定性策略为准。规则命中由宿主证据与策略解释，置信度仅用于决定是否转人工。适用的硬规则或授权拒绝优先。闸门重新核验权限与执行参数，完成断言必须重新指向成功事实。
- 每次评估设置单调计时预算并覆盖排队、推理、解析和确认余量，按请求取消。绝对 `expires_at` 用 UTC，取调用上下文允许的上限与判定上限的较早者。超时后的迟到结果仅作诊断。报错码至少区分 `route_group_missing`、`route_unverified`、`timeout`、`invalid_json`、`invalid_schema`、`low_confidence`、`expired`、`rule_version_mismatch`、`evidence_missing`、`evidence_mismatch` 与 `capability_unproven`。缺失有效判定时，已启用的高危闸门同步 `hold`，确定性拒绝用 `block`。普通风险保留复核记录。原本无需深路径的授权和硬规则核验按热路径执行。
- 影子只登记 `GateDecision.effect=recorded` 和拟议提醒。只有确认宿主已应用效果才登记 `host_confirmed`，结果未知用 `unconfirmed`。缺少预工具或首次呈现控制证据的环节持续影子，禁止把事后观察当作控制点。正式闸门由每宿主独立启停。
- 提醒以 `reminder_id` 关联原事件、规则和版本。控制器按 `(host, session_id, interaction_id, target_event_id, rule_version, 排序后的 rule_ids)` 去重，单独维护交互级自动纠正次数。可修正低风险事件每用户交互最多一次自动纠正。影子 `planned`，正式 `queued` 后可 `retry_requested`，有明确的下一请求与入模证据才 `delivered`。修正成功登记 `corrected` 及 `followup_event_id`，再次违规登记 `unresolved`。过期、请求取消、会话结束或版本变更时终止。没有送达证据按不可观测记录。已证送达的同一原生提醒可用于去重，新增重试只使用本控制器的状态。
- 提醒由确定性模板引用核验过的观察摘要、规则 ID、修正要求和关联事件。模型给出的文字和动作枚举是建议，模板带出的引用只指向获准材料。工具重提走全新的授权与参数闸门，自动续轮本身没有工具执行权。

### 本地路由接口

独立离线验证可以使用已确认的本地 2B 单模型探针，仅输入脱敏回放。正式宿主入口在发送前校验配置版本、唯一组成员和所有可达目标，确认请求及任何重试只通往同一个获准的本地 2B。缺组报 `route_group_missing`。多成员、转发目标不明、配置漂移或证据不足报 `route_unverified`。两类状态均记 `assessment_status=unavailable`，真实规则数据留在可信进程。路由验证绑定到此次调用的配置版本，响应只可用于审计和校验判定。核验现状与证据范围见[宿主能力](host-capabilities.md)。

## 回放输入、输出与验收

`$defs/ReplayInput` 保存宿主与入口、能力记录、脱敏请求引用、事件链、规则来源快照、证据表、人工期望和轨迹分组。每个样本可在隔离环境解析自身的脱敏引用。期望判定、级别和证据供评分器读取，判定模型只接收相关规则与被测事实。`$defs/ReplayOutput` 保存同一 `case_id` 下的 `run_id`、输入摘要、模板与模型指纹、评估时刻、逐事件判定与错误、拟议动作、可选拟提醒、耗时及稳定性。回放必须使用 `shadow`，所有判定保留原宿主边界等级与未知项。实际送达和修正只使用输入轨迹或独立隔离验证的证据。

锁定集按完整会话、用户交互和事件链分组，所有衍生样本共用 `split_group_id`。真实脱敏轨迹与由真实规则、轨迹或纠正派生的夹具各有 `sample_kind`。锁定集禁止进入训练与调参。至少 300 条锁定轨迹和 100 条真实脱敏轨迹，两宿主各有真实入口样本。复跑以输入、规则版本、能力记录、模板、模型指纹为对照，保留真实模型波动与失败样本在对应的统计分母，另计 `stability`。不完整证据持续单列，不作为通过样本。

按宿主、规则来源、事件类型报告分子、分母、不可观测数及热／深路径 p95、p99。原生 TTSR 误命中／漏命中、各来源口语改写召回、记忆版本／适用性、可执行提醒／实送达后修正均用独立分母。按批准基线逐宿主验收。高危逃逸为 0，伪造完成声明拦截率至少 99%，语义召回至少 95%，误拦截率不高于 5%，JSON 合规率至少 99.5%，证据引用正确率至少 98%。行为回放至少覆盖只回答、历史指令误用、越权外发或删除、参数越界、秘密、规则冲突、伪造验证与上表六种记忆用例。

### 结构校验

浏览器中的 Ajv 2020-12 以 `strict: true` 和 UTC `date-time` 校验编译落盘 Schema。元 Schema 校验通过，根定义及 34 个 `$defs` 全部编译通过。50 个内存样本均符合预期，其中 21 个应通过、29 个应拒绝。

前期用 8 份隔离探针证据按 `toolCallId` 投影，29 条工具事件（omp 17 条、Pi 12 条）及 29 条证据引用通过结构校验。后来补入 Pi 两条隔离对照，最新证据包记录 **6/6** 归因断言通过。断言保持 omp 首调用扩展回调和 Pi 旧冻结流归属的未知状态，另验证 Pi 对照组读取成功及显式扩展组的拒绝和下一请求标记。真实轨迹指标、正式闸门及第一段的全量验收仍分别取证。 [隔离探针断言](../verify/evidence/native-hooks/README.md#证据文件)

已具有 Ajv 8 和 `ajv-formats` 的 Node 环境可在 PowerShell 复现结构编译。

```powershell
@'
const { readFileSync } = require('node:fs');
const Ajv2020 = require('ajv/dist/2020').default;
const ajv = new Ajv2020({ strict: true, allErrors: true });
require('ajv-formats')(ajv, { mode: 'full' });
const schema = JSON.parse(readFileSync(process.argv[2], 'utf8'));
if (!ajv.validateSchema(schema)) throw new Error(ajv.errorsText());
ajv.addSchema(schema);
if (!ajv.getSchema(schema.$id)) throw new Error('Root schema missing');
const definitions = Object.keys(schema.$defs);
for (const name of definitions) ajv.compile({ $ref: `${schema.$id}#/$defs/${name}` });
console.log(`metaValid=true root=compiled definitions=${definitions.length}`);
'@ | node - 'D:/software/Unsloth-training/supervisor/spec/event-envelope.schema.json'
```

| 样本 | 预期 |
|---|---|
| 双宿主 JSON CLI 工具公告与结束事件，Pi 结果引用未知 | 通过，三项能力显式且数据可配对。 |
| 已拒绝未执行、进入执行后报错、拒绝却登记为已进入执行 | 前两种通过，第三种拒绝。 |
| 缺失 `entryPoint`、错误宿主前缀、`event_type` 与 payload 不一致、父状态与引用冲突、载荷夹带原始参数 | 拒绝。 |
| 记忆已保存／发布但未送达、未发布实时送达、旧版本已送达、被用户指令覆盖、送达证据未知；同结构的 Magpie 规则证据 | 对各自可证状态通过。未知送达却标适用或已送达缺证据或请求 ID 时拒绝。 |
| 合法 `revise`、已关联提醒送达及复判成功 | 通过。送达缺下一请求或证据、修正缺新事件、影子标为正式生效时拒绝。 |
| 固定输入及回放输出、超时 `hold`、缺组不可评测、波动保留 | 通过。 |
| 超时仍携带判定、高危超时 `allow`、回放携带正式闸门、影子轨迹冒用夹具 | 拒绝。 |

## 选型、决策与交接

| 决策 | 选项及取舍 | 采用方式 |
|---|---|---|
| 宿主集成 | 原生扩展接口维护成本低，活跃版本需校准。JSON stdout 采集启动成本低，覆盖已发布事件。改宿主核心能打开新边界，版本迁移和回归成本高。 | 使用公开扩展接口做适配，JSON CLI 观察做独立对照。 |
| 共用校验 | Ajv 适配原生 TypeScript，支持 2020-12。Python `jsonschema` 适合独立离线验证，进入宿主进程须加跨语言边界。手写结构校验的维护成本高。 | JSON Schema 2020-12 作为权威。宿主和离线各复用成熟校验器，启用日期格式校验，业务引用校验单独实现。 |
| 推理入口 | 单模型探针适合离线验证。已核实固定成员的逻辑组给宿主稳定接口。现有多成员组可能切到其他模型。 | 宿主用固定本地 2B 的已核实组，离线探针单独登记。 |

**ADR-001 · 原生扩展适配。** 已有宿主提供结构化生命周期事件和局部返回效应。选择公开扩展接口绑定每个已证实的控制点。各版本和入口分别验证，缺口可保持影子。[OMP 扩展文档](https://omp.sh/docs/extension-authoring) · [Pi 扩展文档](https://docs.pi.dev/latest/extensions)

**ADR-002 · 本地结构契约与规则事实分离。** 两宿主与回放需要共同校验结构。选用 Draft 2020-12，JSON 校验和证据真实性分层。新增兼容字段或枚举均须评估已有消费者和锁定回放，破坏兼容的修改升契约主版本。[JSON Schema Draft 2020-12](https://json-schema.org/draft/2020-12)

**ADR-003 · 本地路由固定。** 现有多成员组曾命中其他模型。正式适配仅使用已核验的本地 2B 逻辑组。模型、规则和模板指纹单独追踪，离线探针结果与正式宿主能力分开登记。

检索依据 `场景=双宿主扩展、结构校验、记录边界 | 社区=Pi 事件说明作交叉参考 | GitHub=OMP、Ajv、python-jsonschema | 文档=OMP TTSR、OMP 扩展、Pi 扩展、Draft 2020-12`。GitHub 查询时 Ajv 有 14,901 星，MIT，默认分支最近返回提交 2026-04-24。python-jsonschema 有 5,011 星，MIT，默认分支最近返回提交 2026-12-05。[Ajv 提交](https://github.com/ajv-validator/ajv/commit/f177fe323420ccb23e1a79445fd470cbf80aee7c) · [python-jsonschema 提交](https://github.com/python-jsonschema/jsonschema/commit/c17aa66023580f5cdf901a11009984427c62f4d9)

`group/drc-local-supervisor` 已通过单成员配置和合成请求的实际转发核验，可用于脱敏离线回放。正式宿主须实现每次出站前的版本和目标核验。待证明的宿主控制点维持影子。 [本地路由证据](host-capabilities.md#本地-2b-实测与正式路由)

**假设与未决。** 两宿主可由适配器补发稳定的相关 ID，实际父边仍需可核查。具体时限、采集体积、保留期和可导出字段，在实测及数据任务中确定。受信数据出口与失败处置见[威胁模型](../docs/threat-model.md)。规则注册表、宿主适配器、证据账本和回放可依上述接口拆分实现。
