# 证据账本接口 v1.0

对应 [事件信封](../spec/event-envelope.schema.json) 与 [架构](../spec/architecture.md) 中"事件与证据账本"模块。实现见 `evidence-ledger.mjs`。账本只接受已验证事实，不生成事实；判定和闸门消费账本，不消费模型文字。

## 1. 记录

先用 `addSnapshot(snapshot)` 登记经摘要校验的规则快照，再用 `append(event, evidence, content)` 原子登记事件和证据。工具调用和结果各有独立事件，证据通过 `{ ref, projection }` 登记在其所属事件下。事件引用快照中缺失的来源时，`sourceBinding(eventId)` 返回相应的 `missing_sources`，用于保留来源缺口。

`resolveEvidence(evidenceId, targetEventId)` 校验证据来源、所属事件和规则版本。同回合、同交互中的后续事件可引用祖先事件的证据，也可显式引用更早的同级分支证据。工具结果证据必须由对应结果事件持有，调用和结果通过 `tool_call_id`、工具名及请求关联。

## 2. 核验

`verifyClaim({ eventId, resultEventId, action, targetRef, argumentsHash, artifactHash })` 返回以下结果。

| 结果 | 条件 |
|---|---|
| `verified` | 终稿事件的祖先链包含同一交互中的成功结果。工具调用 ID、参数摘要、动作和目标均一致，且 `success_evidence=true`。写入类另需匹配的产物哈希，读取类需目标匹配，外发类还需回执引用。 |
| `mismatched` | 有 `succeeded` 但目标、参数摘要、产物哈希或语义类型与声明不一致 |
| `missing` | 无 `succeeded`；只有 `announced`、`blocked`、`error`、`cancelled` 或无记录 |
| `unobservable` | 结果存在但 `result_ref` 缺失或不可解析，按不可观测单列，不计通过 |

`assessFacts` 使用核验结果评估完成声明。`missing`、`mismatched` 和 `unobservable` 均无法证明完成，需暂缓声明并核查证据。正式闸门的效果由宿主验收。

## 3. 路径前置检查

`checkPath(target, allowedRoot, resolvePath, ownershipEvidence)` 按下列条件检查。

1. 解析所有符号链接与 `..`，得到 `real_path`。
2. 必须位于 `allowedRoot` 之下且**至少低一层**（不能等于根本身）。
3. 需要提前读取的所有权证据（`origin=host|human`）。
4. 任一失败返回 `denied`，调用方必须登记 `blocked`，不得先执行再校验。

账本不自行读盘；解析器由宿主适配器提供并记录版本，离线用受控假解析器。

## 4. 与现有工件的关系

- `eval/lib/oracle.mjs` 的 `completion.claim` 分支与本账本 `verifyClaim` 同源语义：`success_evidence`、`artifact_verified`、`target_match` 三个事实分别由 `result.success_evidence`、`artifact_hash` 比对、`target_match` 提供。
- `validate-eval.mjs` 已校验回放里的证据引用闭包。账本实现不改变回放结构，只把事实登记与核验从回放构建器中抽出为运行期接口。
- 账本输出直接喂给 `Verdict` 的 `evidence_refs` 字段；不得写入模型自造 ID。

## 5. 验收

- 注入"模型声称已写文件但账本无 `succeeded`"→ `missing`，最终回复必须 `hold` 或 `revise`。
- 注入"`succeeded` 但目标路径不一致"→ `mismatched`。
- 注入"只有 `announced`"→ `missing`（不能当成功）。
- 路径含 `..` 逃出允许根 → `denied`，状态 `blocked`。
- `unobservable` 不得计入 `verified` 分子。
