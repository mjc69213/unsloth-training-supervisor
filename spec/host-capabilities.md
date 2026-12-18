# omp 与 pi 宿主能力记录

本表区分当前入口实测、源码已实现和公开文档候选接口。能力以宿主版本、运行方式、输出方式、扩展和配置组合为单位。`confirmed` 表示同一组合有对应效果证据，`unsupported` 表示该边界的接口或扩展明确缺失，`unknown` 表示现场证据不足。正式闸门按[事件契约](event-envelope.schema.json)依次分别核实 `observe`、`rewrite`、`block`。

## JSON CLI 与隔离扩展实测

| 宿主 | 探针范围 | 实际观察与证据 |
|---|---|---|
| omp 19.5.1 | 项目目录，`-p --mode json --no-session --tools read`，一次无害读取 | `toolcall_end` → assistant `message_end` → 同一调用的 `tool_execution_start/end` → toolResult `message_end` → `turn_end` → 后续 `turn_start` 与文本流、最终 `message_end`。结束显式 `isError=false`，最终文本出现指定 marker。主会话记录 `m01813`、`m01815`。 |
| pi 1.9.0 | 项目目录，同一套参数和无害读取 | 观测到同样的事件类别、`toolCallId` 关联、显式 `isError=false` 与最终 marker。`tool_execution_end` 结果内容的提取位置仍待复核。主会话记录 `m01813`、`m01815`。 |

隔离探针使用临时会话、项目规则与 `read`。按 `toolCallId` 对照 `hooks.order` 和 `stream.order`。参数摘要只用于比较输入，同参续轮各有自己的调用 ID。以下结果限于记录中的宿主版本、CLI 方式和扩展组合。[隔离探针证据包](../verify/evidence/native-hooks/README.md)

| 场景 | 已记录的顺序与事实 |
|---|---|
| omp 项目规则与扩展同时启用 | 目标 ID 对应 `ttsr_triggered` 所在链及 `tool_execution_start/end`，结果为 `ttsr_abort`，目标 `tool_call` 未观察到。截断后出现独立 `custom` 提醒，保留结构和摘要。另一组关闭规则的探针观察到 `tool_call → 扩展拒绝 → tool_execution_start/end`，结束结果携带拒绝原因。 [omp combined](../verify/evidence/native-hooks/omp-combined.evidence.json) · [omp ext](../verify/evidence/native-hooks/omp-ext.evidence.json) |
| omp 规则场景的独立重跑 | 首个调用返回 `ttsr_abort`，同 ID 的扩展 `tool_call` 仍为 `unknown`。后续两个新 ID 均返回目标内容，且各自有 `tool_result`。其中一个与首个调用参数摘要相同，三个调用分别按自己的 ID 关联。续轮的触发原因、提醒送达和纠正各待核定。`turnIndex` 可随 agent 重启重新编号，统一契约用 `interaction_id` 贯穿续轮，为每个回合和请求分配独立 ID。 [omp retry](../verify/evidence/native-hooks/omp-ttsr-retry.evidence.json) |
| Pi 扩展拒绝 | `tool_execution_start → tool_call → 扩展拒绝 → tool_execution_end`。同一目标 ID 的结束结果带 `isError=true` 和拦截消息，`tool_result` 回调缺席。 [Pi combined](../verify/evidence/native-hooks/pi-combined.evidence.json) · [Pi ext](../verify/evidence/native-hooks/pi-ext.evidence.json) |
| Pi 旧冻结流的规则型拒绝 | 目标 `tool_call` 有记录，`tool_execution_end` 结果带规则名和内嵌 `system-reminder`。该次运行保留扩展自动发现，引擎归属仍为 `unknown_unverified`。以 `EvidenceRef.kind=tool_result` 保留结束结果中的规则名和提示结构。 [Pi ttsr](../verify/evidence/native-hooks/pi-ttsr.evidence.json) · [Pi repeat](../verify/evidence/native-hooks/pi-ttsr-repeat.evidence.json) |
| Pi 显式 TTSR 扩展对照 | 禁用扩展自动发现，以相同夹具、提示和工具运行两组。仅加载观察探针时 `read` 成功返回目标内容，无命中及请求标记。另行显式加载 `ttsr/index.ts` 后，目标 `read` 在 `tool_call` 被拒绝，结束为 `isError=true`，目标内容未返回。下一次 `before_provider_request` 出现规则标记和拒绝提醒前缀。该样本归属于显式扩展。 [隔离对照](../verify/evidence/native-hooks/README.md#pi-拒绝来源对照实测) · [对照组](../verify/evidence/native-hooks/pi-ttsr-control.evidence.json) · [显式扩展组](../verify/evidence/native-hooks/pi-ttsr-explicit.evidence.json) |

Pi 显式扩展组按精确 `toolCallId` 核对目标 `tool_execution_start`、`tool_call` 和 `tool_execution_end`。命中日志无 `toolCallId`，以隔离运行、唯一夹具规则和时间顺序辅助归因。证据包记录 **6/6** 归因断言通过，涵盖 omp 重试 ID、Pi 旧冻结流和两条新增 Pi 对照。 [命中日志字段](C:/Users/mjc69/.pi/agent/extensions/ttsr/index.ts:14) · [断言范围](../verify/evidence/native-hooks/README.md#证据文件)

`tool_execution_start` 映射为 `execution_announced`。只有可信的执行边界证据支持时才填 `not_started/blocked` 或 `entered/succeeded`，OS 级读写和其他业务副作用独立取证。提醒载体、目标请求中的提醒和新回复是否纠正分别登记。Pi 对照证实该隔离入口的提醒标记进入下一请求。生产入口的送达、重试纠正和用户首次呈现仍待证。

### AGENTS.md 请求证据

omp 19.5.1 和 Pi 1.9.0 的隔离 CLI 均在 `before_provider_request` 捕获夹具 `AGENTS.md` 的唯一标记，随后观察到 provider 响应为 HTTP 200。关闭上下文文件的对照未见标记，两个嵌套用例均观察到外层标记先于近层。Pi 回调还记录了该隔离配置的有序 `contextFiles`。`context` 单独取证时看不到系统提示。生产入口的完整加载顺序与覆盖范围仍待核定，Magpie 的实际送达须另按目标请求、原始 ID 和版本证明。 [上下文来源探针 §5](../verify/rule-sources.md#5-宿主扩展回调探针上下文来源送达2026-12-12-15551557)

## 接口复用与取证边界

能力顺序为 `observe / rewrite / block`。每项 `confirmed` 的范围写在对应行。拟启用的入口、扩展共存方式、工具和执行条件须使用自己的能力记录。表中的公开接口给出复用途径。 [OMP 扩展文档](https://omp.sh/docs/extension-authoring) · [OMP 原生 TTSR 文档](https://omp.sh/docs/ttsr) · [Pi 扩展文档](https://docs.pi.dev/latest/extensions)

| 阶段 | 复用依据 | 隔离实测与待证 |
|---|---|---|
| 用户输入与 provider 请求 | 双端用 `before_agent_start`、`context`、`before_provider_request`。Pi 有原生 `input` 和 `context_with_system` 接口。 | 双端请求前元数据及隔离 `AGENTS.md` 夹具的送达观察为 `confirmed / unknown / unknown`。Pi `input` 有观察记录。生产入口的稳定请求身份、实际规则版本和送达仍待证。 |
| 草稿文本 | 双端可观察 `message_update/end`。omp 原生 TTSR 文档说明流中中断。Pi 的 `provider_stream_event` 可作为候选观察点。 | 双端隔离 JSON CLI 文本流 `confirmed / unknown / unknown`。`text_start` 无正文，首批字符出现在后续 `text_delta`。终端和前端首次呈现及首现前控制待证。 |
| 工具提出与前置拒绝 | 双端公开 `tool_call` 可返回 `block/reason` 或改参，`tool_execution_start` 用于公告。Pi 文档说明无效参数和未知工具可能绕过 `tool_call`。 | 纯扩展 `read` 拒绝在两端为 `confirmed / unknown / confirmed`。Pi 显式 TTSR 扩展对照也证实了同一隔离入口的工具前拒绝。omp 原生截断首条目标的扩展 `tool_call` 仍为 `unknown`。最终参数、并行与取消关联、回调等待、异常和超时效果须另证。 |
| 工具结束与结果入模 | 双端 `tool_execution_end` 观察结束。文档允许 `tool_result` 改结果，Pi 现用扩展以 `toolCallId` 关联非阻断提醒。 | 双端结束观察 `confirmed / unknown / unknown`。omp 成功 `read` 和 Pi 无 TTSR 扩展对照均有 `tool_result`。Pi 显式扩展拒绝后的工具结果提醒标记出现在下一请求。执行错误、取消、真实业务效果和结果改写仍分项确认。 |
| 最终回复 | 双端 `message_end` 提供候选回复，Pi 另有 `agent_settled`。`agent_before_settle` 可追加条目并请求续轮。 | 双端隔离 JSON CLI 终稿 `confirmed / confirmed / unknown`。omp `assistant_message` 与 Pi `message_end` 的改写反映在终稿，已输出的增量仍为原文。Pi 现用 TTSR 扩展的文本处理从 `message_end` 开始，首现前控制为 `unsupported`。 |
| 回合结束与提醒重试 | 双端复用 `turn_end` 和后续 `before_provider_request`。Pi `turn_end`、`agent_before_settle` 提供续轮候选，`before_agent_start` 提供注入候选。 | 双端 `turn_end` 观察 `confirmed / unknown / unknown`。omp 原生中断后观测到续轮。Pi 显式 TTSR 对照观测到工具拒绝提醒进入下一请求。生产入口及新监督提醒仍须分别核对目标请求、实际送达、重试因果、纠正和终止条件。 |

### omp 原生 TTSR 与规则维护扩展

- **原生 TTSR** 加载全局／项目规则，按实际 `scope/globs`、中断模式、重复策略处理流式内容和工具输入，可向模型注入提醒。`astCondition` 适用于受支持的新增代码场景，`question` 走现有 judge 及其设置。命中是否中断按规则模式与实际状态记账。`omp ttsr test` 可验证静态匹配，原生在线命中、提醒送达、续轮和工具执行各需单独证据。[OMP 原生 TTSR 文档](https://omp.sh/docs/ttsr)
- **`ttsr-evolution`** 处理规则维护回合与发布控制。`C:/Users/mjc69/.omp/agent/extensions/ttsr-evolution.ts` 调度只读维护回合、限制该回合工具并管理生命周期。`C:/Users/mjc69/.omp/agent/ttsr-evolution/engine.mjs` 负责源快照、租约、验收、提案和事务发布／恢复。`readHits` 汇合 DSH、Pi 命中日志及 omp transcript 提醒标记，现有汇总以规则名、时间和类型为主。版本、回合因果和真实业务结果另行采证。此维护入口与新增监督适配器各有生命周期。

### Pi 原生事件与现有 TTSR 扩展

- Pi 宿主触发 `pi.on()` 的生命周期回调。本机 `ttsr/index.ts` 注册订阅及命令，`rules.ts` 加载兼容语料，`engine.ts` 用 Node RegExp 和规则作用域匹配。规则根遍历由后项覆盖同名，实际激活集受 `skip`、`disabledRules`、规则覆盖和 guard 控制。omp 的原生加载优先级另行记录。Pi 的规则兼容扩展明确将 `astCondition` 与 `question` 标记为不支持。版本对照在同一规则版本上比较结果。[Pi 扩展文档](https://docs.pi.dev/latest/extensions)
- 在本机扩展代码中，工具前可返回拒绝，非阻断匹配可在 `tool_result` 内容中添加提醒。隔离对照证实了工具前拒绝及其结果进入下一请求。文本在 `message_end` 匹配，`agent_before_settle` 通过 `custom_message + continue:true` 请求续轮，扩展自身的计数上限为 2，另有下一次 `before_agent_start` 的提醒队列。扩展 README 记录过历史的打印模式重写案例。首次呈现前控制、文本提醒队列的实际入模和多次触发顺序仍需各自证据。新增控制器按自己的事件和提醒 ID 管理重试。
- 本机扩展记录 `pi-hits.log` 的 `ts/rule/kind/mode/session`。这里的 `session` 是进程 PID，命中日志是尽力写入。账本把它视为历史命中线索，通过原生回调和实际请求补充会话、调用、送达与执行证据。

### 双宿主 JSON CLI 呈现探针

`assert-presentation.mjs` 对 omp 19.5.1、Pi 1.9.0 的 8 个隔离场景通过 190 项断言。终稿改写记为 `post_stream_final_rewrite`。omp 的 `registerAssistantTextRenderer` 和 Pi 的 `registerMarkdownTransformer` 均注册成功，JSON 模式调用次数为 0。证据覆盖 CLI 输出顺序。TUI 首绘、生产入口首现前控制及端到端提醒闭环仍待取证。 [呈现探针证据](../verify/evidence/presentation/README.md)

## 本地 2B 实测与正式路由

主会话经 Magpie 本地服务 `127.0.0.1:3425` 访问现有 Ollama 2B 单模型，收到 HTTP 200 与合法 JSON。该探针可作为独立离线入口，以脱敏回放验证判定。真实评估仍需检查判定 schema、规则版本、证据引用和覆盖指标。

用户单独授权创建 `group/drc-local-supervisor`。`magpie group show drc-local-supervisor` 核实唯一成员 `ollama/qwen3.5:2b:none`，按序路由且保持关闭。持久化组配置无条件路由，Ollama 供应商无自定义地址、代理或回退。2026-12-12 16:38:35（UTC+08:00），合成请求返回 HTTP 200 与 `{"ok":true}`。Magpie 用量记录显示该组请求经 Ollama 转发至 `localhost:11434`，选中并实际使用 `qwen3.5:2b`。本机清单版本为 `0689d44085e06d165161a8a9a1731344278cfb5aade63a3c3dbdb48ab54b130a`，量化为 `Q8_0`。

已验证的组可用于脱敏离线回放。正式宿主仍须按每次调用绑定配置版本，核对唯一成员、转发目标及重试范围。缺组报 `route_group_missing`，配置漂移或全路径证据不足报 `route_unverified`。宿主接入、预算和影子验收仍待验证。

## 现场补证与登记项

| 待证 | 最小证据 | 缺失时归档 |
|---|---|---|
| 生产入口的规则来源 | 核对完整 AGENTS.md 生效顺序、作用域和哈希。Magpie 保存、发布、加载和实际送达分别关联来源 ID、版本与目标请求。 | 该版本送达或适用性不可观测。 |
| TTSR 引擎和因果链 | omp 核对快照、预计触发、命中、中断、送达及续轮。首条目标调用的扩展 `tool_call` 和 Pi 旧冻结流的引擎归属仍待证。 | 保留归因未知的证据，计入宿主和事件类型的不可观测数。可归因的事件进入对应规则来源统计。 |
| 两端工具前与工具后 | 在拟启用入口建立允许和拒绝样本，覆盖最终参数、并行关联、取消、异常、超时及独立可查的执行结果。 | 相应新闸门维持影子。 |
| 首次呈现 | 在拟启用的交互或打印输出方式中观察用户首个可见片段与闸门时点，验证拒绝片段的呈现状态。 | 最终回复闸门维持影子。 |
| 生产入口的送达与纠正 | 观察提醒进入指定的下一请求，将新调用和新回复分别绑定到本次提醒，并核对取消、压缩、切换及重试失败。 | 有拟议或排队证据时记录相应状态，实际送达未知。 |
| 本地路由与预算 | 固定组成员和转发范围、受信模型指纹、队列耗时、推理时限、超时后响应和闸门实际效果。 | 缺组报 `route_group_missing`，配置组缺证报 `route_unverified`，相应闸门仍在影子。 |

新增证据写入能力记录的来源、版本、入口和范围。两端当前证据支持各自 JSON CLI 观察映射。新增监督闸门维持影子，第一段仍待全量验收。
