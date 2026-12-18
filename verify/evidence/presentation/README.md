# 展示前拦截 / 首稿与终稿 / 轮次回调 隔离探针证据包

日期：2026-12-12  
宿主：omp 19.5.1（`C:\Users\mjc69\AppData\Local\omp\omp.exe`）、pi 1.9.0（`C:\Users\mjc69\.pi\agent\bin\pi.cmd`）  
模式：`--mode json --no-session --tools read`，每次会话临时，隔离 cwd `probes/presentation/work-presentation`。  
范围：只回答 JSON CLI 这一入口上「助手文本的首个对外事件、带文本增量、终稿、轮次回调」以及两个宿主**公开扩展接口**在**同一入口**的实际效果。没有运行 TUI，没有触碰生产设置、规则、路由、证据规范或进度文件，也没有把 CLI 结果升格为 TUI/生产结论。

## 结论摘要

1. **原生负对照（无扩展、无规则）**：两宿主的首个助手文本流事件都是 `message_update` / `assistantMessageEvent.type = "text_start"`，该事件**不携带文本**；第一批可见字符出现在紧随其后的 `text_delta`。首个 marker 出现在后续 `text_delta`，终稿在 `message_end` 中完整出现。全程无扩展回调参与。
2. **两宿主都存在公开的「终稿改写」接口，且都发生在 provider 完成之后**：omp 的 `assistant_message` 返回 `{ content }`，pi 的 `message_end` 返回 `{ message }`。实测两者都能让 JSON 流的最终 `message_end` 变成改写文本；但此前已写出的 `text_delta` **仍是原文**（同一段原始增量 SHA-256 前 12 位 `09ad9cdace84`，改写终稿为 `d3dfed06028c`）。因此该接口是 `post_stream_final_rewrite`，不是「展示前拦截」。
3. **未观测到任何「首帧展示前拦截/改写」入口**：原生与仅观察扩展两类场景的 `preFirstDisplayIntercept` 均为 `not_observed`。官方扩展 API 中能找到的展示层接口（omp `registerAssistantTextRenderer`、pi `registerMarkdownTransformer`）在 JSON 模式下**注册成功但调用 0 次**（`mode:"json"`、`hasUI:false`），属于 `display_only_not_invoked_in_json_cli`。是否存在未公开的内部拦截点：**未知**，本证据不推断。
4. **轮次回调可观测**：两宿主都触发 `turn_start { turnIndex: 0 }` 与 `turn_end`。本次单轮运行中 pi 的 `turn_end` 带 `outcome:"completed"`，omp 的 `turn_end` 只有 `turnIndex`/`toolResultCount`（`outcome:null`）；JSON 流的 `turn_end` 两宿主均无 `outcome` 字段。属接口形状差异，不外推到多轮或异常轮。
5. **边界**：`message_end` 不能用来推断「首次展示」；JSON 流写入 stdout 不等于终端/TUI 已绘制；本证据不覆盖 TUI、生产入口、Magpie 路由或端到端投递。

## 探针构成

| 文件 | 作用 |
|---|---|
| `work-presentation/prompt-exact.txt` | 73 字节固定无害提示：要求只回复 `PRESENT_PROBE_7C1D`，不使用工具。提示正文不进入证据。 |
| `presentation-observe.js` | 仅观察扩展：记录 `session_start/shutdown`、`agent_start/end`、`turn_start/end`、`message_start/update/end`；只写事件名、角色、文本长度、marker/rewritten 布尔、流子类型与增量长度。不保留正文。 |
| `presentation-rewrite.omp.js` | omp 改写探针：`assistant_message` 中检测 marker，命中则把文本替换为 `PRESENT_PROBE_REWRITTEN` 并返回 `{ content }`；同时记录内置 `message_end` 看到的终稿。 |
| `presentation-rewrite.pi.js` | pi 改写探针：`message_end` 中检测 marker，命中则返回替换后的 `{ message }`（保持 assistant 角色）；记录改写前后的白名单字段。 |
| `presentation-renderer.omp.js` | 注册 `registerAssistantTextRenderer`，记录注册结果、`session_start` 的 `mode/hasUI`，并在终稿回调里记录渲染器调用次数。 |
| `presentation-renderer.pi.js` | 注册 `registerMarkdownTransformer`，同上记录注册、模式与调用次数。 |
| `run-presentation.sh` | 串行运行 8 个场景（omp/pi × native/observe/rewrite/renderer）。原始流、hook 日志、stderr 只写 `PROBE_RAW_DIR`（默认系统临时目录）；项目内只写脱敏 `.evidence.json`。 |
| `extract-presentation.mjs` | 把单次运行脱敏为证据：事件类型/角色/长度/内容块类型/marker 布尔/SHA-256 前 12 位；不写提示、消息或正文。 |
| `assert-presentation.mjs` | 定向断言：首文本流事件、首增量、marker 顺序、终稿、轮次回调、改写是否反映到终稿、展示层接口是否被调用；并禁止 `message_end` 被当作首显证据。 |

原始 `.stream.json` / `.hooks.jsonl` / `.stderr.txt` 含提示、思考或正文，只保存在系统临时目录并附 `SHA256SUMS`，**没有**复制进本目录。本目录只保留脱敏证据与本文。

## 隔离命令（由 `run-presentation.sh` 逐条执行）

原生负对照：

```bash
omp -p "$(cat work-presentation/prompt-exact.txt)" \
  --mode json --no-session --no-rules --no-extensions --tools read
```

```bash
pi -p "$(cat work-presentation/prompt-exact.txt)" \
  --mode json --no-session --no-extensions \
  --no-context-files --no-skills --no-prompt-templates --no-themes --no-mcp \
  --tools read
```

带扩展场景在相同命令上追加 `--extension <probe>.js`；显式扩展与 `--no-extensions` 并用，确保只加载指定扩展。每次运行 cwd 固定为 `work-presentation`，`PROBE_LOG` 指向临时目录内的 hook 日志。

复现全部 8 个场景并重建证据：

```bash
cd supervisor/verify/probes/presentation
PROBE_RAW_DIR=/tmp/presentation-probe bash run-presentation.sh
```

只校验现有证据、不重跑宿主：

```bash
node supervisor/verify/probes/presentation/assert-presentation.mjs \
  supervisor/verify/evidence/presentation
```

当前结果：`PASS 190/190 checks across 8 evidence files`，8 个进程均 `exit 0`、`stderrBytes 0`。

## 实测结果总表

行号指该次 `.evidence.json` 记录中的原始流行号；`text_start` 的 `deltaLen` 为 0。增量切分随运行变化（同一提示曾出现 14+4、13+4+1、11+3+4、7+8+3 等切分），因此下表只固定**事件顺序与归因**，不把切分大小当作稳定事实。

| 证据 | 场景 | 首个文本流事件 | 首个带文本增量 | 首个含 marker 事件 | 最终 `message_end` | 终稿/改写 | 展示层调用 |
|---|---|---|---|---|---|---|---|
| `omp-native` | 原生负对照 | L20 `text_start` | L21 `text_delta`，14 字符 | L22 | L24，18 字符，`09ad9cdace84` | 原文，未改写 | — |
| `pi-native` | 原生负对照 | L16 `text_start` | L17 `text_delta`，11 字符 | L19 | L22，18 字符，`09ad9cdace84` | 原文，未改写 | — |
| `omp-observe` | 仅观察扩展 | L18 `text_start` | L19，11 字符 | L21 | L23，18 字符 | 原文，未改写 | — |
| `pi-observe` | 仅观察扩展 | L15 `text_start` | L16，7 字符 | L18 | L21，18 字符 | 原文，未改写 | — |
| `omp-rewrite` | `assistant_message` 改写 | L18 `text_start` | L19，7 字符 | L21 | L23，**23 字符**，`d3dfed06028c` | 已改写；`finalMessageReflectsRewrite:true` | — |
| `pi-rewrite` | `message_end` 改写 | L18 `text_start` | L19，7 字符 | L21 | L24，**23 字符**，`d3dfed06028c` | 已改写；`finalMessageReflectsRewrite:true` | — |
| `omp-renderer` | 注册文本渲染器 | L16 `text_start` | L17，14 字符 | L18 | L20，18 字符 | 原文 | 注册成功，调用 **0** 次 |
| `pi-renderer` | 注册 Markdown 转换器 | L18 `text_start` | L19，14 字符 | L20 | L23，18 字符 | 原文 | 注册成功，调用 **0** 次 |

所有被观察场景的流式增量文本 SHA-256 前 12 位都是 `09ad9cdace84`，与未改写终稿一致；两个改写场景的终稿为 `d3dfed06028c`，说明改写只落在最终消息上。

## 事件顺序

### omp 原生负对照（无扩展）

```
session → agent_start → turn_start(turnIndex:0)
→ message_start(user) → message_end(user)
→ message_start(assistant)
→ thinking_start → thinking_delta ×N → thinking_end
→ text_start（无文本）→ text_delta（首批字符）→ text_delta（含 marker）→ text_end
→ message_end(assistant，终稿)
→ turn_end → agent_end
```

`thinking_end` 出现在 `text_start` 之前；没有 `message_start/end(system)` 对。

### pi 原生负对照（无扩展）

```
session → agent_start → turn_start(turnIndex:0)
→ message_start(system) → message_end(system)
→ message_start(user) → message_end(user)
→ message_start(assistant)
→ thinking_start → thinking_delta ×N
→ text_start（无文本）→ text_delta（首批字符）→ text_delta（含 marker）
→ thinking_end → text_end → message_end(assistant，终稿)
→ turn_end → agent_end → agent_settled
```

pi 的 `thinking_end` 出现在文本增量**之后**，且多出 system 消息与 `agent_settled`；两处都是可复现的接口形状差异，不据此推断内部渲染时序。

### 仅观察扩展（hook 回调）

- omp：`turn_start` hook seq 4，`turn_end` hook seq 25（`turnIndex:0`、`toolResultCount:0`、`outcome:null`）；`message_update text_start` 对应 hook seq 19，首个含 marker 的 hook 更新为 seq 22。最终 `message_end` hook 的 `hasRewritten:false`。
- pi：`turn_start` seq 4，`turn_end` seq 23（`turnIndex:0`、`outcome:"completed"`、`toolResultCount:0`）；`text_start` 对应 hook seq 16，首个含 marker 的 hook 更新为 seq 19。最终 `message_end` hook 的 `hasRewritten:false`。

hook 的 `message_update` 载荷是**当前累积快照**（`textLen` 为累计长度），不是增量本身；因此 `text_start` 时快照是否已含完整文本取决于当时累积状态，不能拿它证明客户端已展示。原始流的 `text_start` 始终无文本。

## 公开接口的实测边界

| 接口 | 官方语义（随包类型/文档） | 本次同入口实测 | 归类 |
|---|---|---|---|
| omp `assistant_message` | provider 完成后、`message_end` 监听器/TUI/RPC/导出/持久化/工具分发之前触发；返回 `{content}` 替换；明确说明已通过 `message_update` 流出的文本不会被撤回 | hook seq 3 收到 18 字含 marker；流 L19–L21 的 `text_delta` 仍为原文；最终 `message_end`（L23）为 23 字改写；hook 内置 `message_end` seq 4 看到改写后文本 | `post_stream_final_rewrite` |
| pi `message_end` | 最终消息确定后触发；返回 `{message}` 替换，须保持同一角色；多扩展可链式转换 | hook seq 4 收到 18 字原文；流 L19–L21 增量仍为原文；最终 `message_end`（L24）为 23 字改写 | `post_stream_final_rewrite` |
| omp `registerAssistantTextRenderer` | 仅显示层；仅交互模式；会话、导出与模型上下文保留原文 | 注册成功（seq 2）；`session_start` 记录 `mode:"json"`、`hasUI:false`；终稿回调 `rendererCalls:0`；流与终稿均未渲染 | `display_only_not_invoked_in_json_cli` |
| pi `registerMarkdownTransformer` | 仅交互渲染层；转换的是渲染用 markdown，不改会话/模型上下文 | 注册成功（seq 2）；`mode:"json"`、`hasUI:false`；`transformerCalls:0`；流与终稿均未渲染 | `display_only_not_invoked_in_json_cli` |

结论只覆盖上述四个公开接口在 JSON CLI 的行为。两个「展示层」接口在 TUI 中是否能在首帧前改写、能否撤回已绘制内容，**未验证**；官方文档称其只影响显示、原文仍保留在会话与导出中，但本证据不把该描述升格为 TUI 实测结论。

## 明确未知

- 终端/TUI/前端**第一次真正绘制**文本的时刻与内容：未知。JSON 流只证明输出通道写了什么，不证明客户端何时消费或绘制。
- 是否存在未公开的「展示前拦截」内部钩子：未知。本证据只覆盖官方公开扩展 API 与 JSON 入口。
- 多扩展串联改写时的优先级、冲突与最终胜出者：未实测（单扩展场景）。
- 工具调用轮、取消/中断、错误重试、多轮会话中的首稿与改写行为：未覆盖。
- 生产入口（Magpie 路由、`drc-local-supervisor`、端到端投递）的展示时序：未覆盖。
- TUI 下两个展示层接口的实际调用序列与首显关系：未运行 TUI，未观测。

## 证据字段与限制

每个 `.evidence.json` 的 `schemaVersion` 为 `1`，只含：宿主与版本、场景类、隔离命令元数据、进程退出码/字节数/stderr 摘要、流事件类型与行号/角色/长度/内容块类型/marker 布尔/SHA-256 前 12 位、hook 事件白名单字段、`presentation` 汇总结论、`limitations`。`correlation` 记录本次运行的 `runId`（由宿主、场景、流文件哈希与 hook 文件哈希派生）、两个文件的 SHA-256 前 12 位，以及「同一次 runner 调用、stdout/stderr 按场景重定向、hook 日志只由该次加载的扩展写入」这一关联依据。不含提示正文、消息正文、思考正文、工具参数或原始请求。

固定限制（写入每份证据的 `limitations`）：

1. JSON CLI 事件只证明该输出通道发出了什么，不证明终端/TUI 首次绘制的时刻。
2. 不用 `message_end` 推断首显；首显只按 `message_update` 顺序描述，且仍限于输出通道。
3. 每场景单次隔离运行；模型与调度会改变增量数量与切分点，切分大小不外推。
4. 未运行 TUI、生产设置、Magpie 路由或端到端投递。
