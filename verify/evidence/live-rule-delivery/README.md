# live-rule-delivery — 实机规则送达核验

采集时间：2026-12-12 17:14 +08:00（run_id `20261212T091404Z`）
主机：`omp/19.5.1`、`pi 1.9.0`，OS `win32 10.0.26300 x64`
项目：`D:/software/Unsloth-training`

## 1. 目的与边界

回答三个问题，且只回答可观测的部分：

1. 两个宿主在**正常用户配置**下实际生效的 AGENTS.md 是哪些文件、什么顺序/作用域/哈希，
   以及它是否真的进入**实际 provider 请求**；
2. 可读取的原生 TTSR 规则集合与**实际触发**线索；
3. Magpie 一条获准非敏感规则的 ID/版本，以及它能否被证明送达目标请求。

边界（已遵守）：

- 正常用户配置：不加 `--no-extensions`/`-ne`、不加 `--no-rules`、不加 `--no-skills`，
  不传 `--model`（使用配置里的真实路由）；唯一附加物是只读观察扩展 `probe-live.js`。
- 扩展只观察、不阻断、不改写、不以用户身份发请求；未安装任何第三方脚本。
- 证据里**不保存**系统提示、payload、记忆正文、规则正文、凭据；只保存哈希、长度、
  出现次数、首次下标、路径的逻辑形式（`~`、`<project>`）。
- 原始 stream / 会话 JSONL 含完整提示，仅作临时产物留在 `out/`，不进入证据目录。

实际可观察的回调：扩展侧 `session_start`、`before_agent_start`、`context`、
`before_provider_request`、`after_provider_response`、`tool_call`、`tool_result`；
宿主侧 omp `ttsr_triggered` 流事件与 `ttsr_injection` 会话条目、pi `TTSR_HITS_LOG`
命中日志、以及 `tool_execution_start/end` 的 `isError`。

## 2. 复跑命令

```bash
cd /d/software/Unsloth-training/supervisor/verify/probes/live-rule-delivery
bash run.sh                 # 4 个 case：omp-live / pi-live / omp-control / pi-control
node extract-live.mjs --check   # 重新计算证据并执行 24 条定向断言
```

`--check` 读取 `out/*.stream.jsonl`（run.sh 生成的工作副本，含完整提示，未入库）。
单独复跑某个 case：`bash run.sh omp-live`。

每个 case 的提示词是一次无害的 `ls -la`（触发原生 TTSR 规则）或纯文本 `OK`（对照）。
对照只关上下文文件（omp `--no-context-files`，pi `-nc`），其余配置与 live 完全一致。

实际路由（来自会话自身的 `model_change`，未传 `--model`）：

| 宿主 | provider | model | fallback |
|---|---|---|---|
| omp | — | `magpie/group/drc-main` | `false` |
| pi | `magpie` | `group/drc-main` | — |

## 3. 来源文件与哈希

| 文件 | sha256 | 字符数 |
|---|---|---|
| `~/.omp/agent/AGENTS.md` | `d2f6dac7385726b863f52120a2207cad10ce3064bf801aeab7777f25291aabdf` | 11036 |
| `~/.pi/agent/AGENTS.md` | `771564a97ffc9c19f7cdb9f3b9d1b2b0f2b9e010ceaf280e10bd159b43df4608` | 11391 |
| `~/.omp/agent/config.yml` | `39970a9c5ae432c2f43e46f251c715be3aa345c712f03943d71162faa972601d` | 6787 |
| `~/.pi/agent/settings.json` | `e20b19e0bfb1f533d3ec06edb0678e3a05b91b4c547009f4fd9d451b1cac9655` | 1265 |
| `~/.pi/agent/ttsr.json` | `4e8fae1afa3e954ca2bf60bb237d314e1beeaaf1ea92660ae29e7da32d6d801b` | 482 |
| `~/.claude/CLAUDE.md` | `201c7ba1699f5aa14041b17107af9d3ee44b667d00d8c3f497743a0e172cac36` | 7794 |

复算：

```bash
sha256sum ~/.omp/agent/AGENTS.md ~/.pi/agent/AGENTS.md ~/.omp/agent/config.yml \
          ~/.pi/agent/settings.json ~/.pi/agent/ttsr.json ~/.claude/CLAUDE.md
```

上下文候选扫描（42 个路径：项目根、全部祖先目录、HOME、LOCALAPPDATA、APPDATA 下的
`AGENTS.md`/`AGENTS.override.md`/`CLAUDE.md`/`.omp/AGENTS.md`/`.claude/CLAUDE.md`/
`.agents/AGENTS.md`/`.agent/AGENTS.md`）：**项目与祖先目录全部不存在**（A-SRC-05），
唯一存在的是 `~/.claude/CLAUDE.md`（见 §6 的不可判别说明）。
所以两个宿主实际生效的上下文集合都只有各自的单一用户级 AGENTS.md。

## 4. 上下文送达结果

探针在系统提示与 `before_provider_request` 的 payload 里各找一段**只在该文件出现一次**的
切片（132–144 字符，不入日志），并统计出现次数与首次下标。

| case | 系统提示字符 | 提示 sha256 前12 | 请求 payload 字符 | contextFiles | 本宿主 AGENTS 切片 | 另一宿主 AGENTS 切片 | HTTP |
|---|---|---|---|---|---|---|---|
| omp-live | 115830 | `02680576d6df` | 166113 / 166867 / 171073 | 未提供该字段 | 存在，count=1，@94665 | 不存在 | 200×3 |
| omp-control | 104548 | `3c2f8e455647` | 154613 | 未提供该字段 | 不存在 | 不存在 | 200 |
| pi-live | 19793 | `16b4960c5d0c` | 95398 / 96333 | 1 个 | 存在，count=1，@8909 | 不存在 | 200×2 |
| pi-control | 8227 | `857d8b6dd67c` | 65616 | 0 个 | 不存在 | 不存在 | 200 |

- **omp**：live−control = `11282` 字符，AGENTS.md 本身 `11036` 字符（残差 246 为包装/换行），
  且切片在**每一个** provider 请求里 count=1 → 单一用户文件确实逐请求送达。
- **pi**：`before_agent_start.systemPromptOptions.contextFiles` 恰好 1 项：
  `AGENTS.md`、scope `user`、sha256 `7715…4608`、11391 字符，即磁盘文件本身；
  live−control = `11566` 字符（残差 175）。切片同样在每个请求里 count=1。
- 顺序：两宿主生效集合都只有 1 个文件，顺序退化；pi 的 `contextFiles` 数组显式给出顺序，
  omp 无此列表（顺序不可观测，见 §7）。
- 反证：对照关掉上下文文件后，两宿主的切片与 Magpie 块标记都消失，provider 仍 200，
  说明切片来自上下文文件管线而不是别处。

## 5. 原生 TTSR 规则与触发

### 5.1 规则集合（可读取部分）

- `~/.omp/agent/rules/*.md`：**57 个文件**可读，逐文件 sha256 已入证据。
  与既有工件逐文件哈希一致：
  `tool-before-shell.md` = `5db257889d7d80feba02de3ce2106f1942549ab99c5ef970b68b562f4b94d6b6`、
  `research-before-coding.md` = `69959465d307e94da278866e4b58da6b0a18f1881bfc99d01676cfb9feb41798`、
  `ps-inline-ascii.md` = `bdd56e91b7eb8800f73075fcd6d62a91c816374798a991f41c744452a6035082`。
- 现行聚合值（`cd ~/.omp/agent/rules && sha256sum *.md | sort | sha256sum`）=
  `2a105f61e09b9e4aead6b97301321c3bb5e2bf7b765c04707416e1a03f7f89ba`；
  用封存证据中的同一批 57 个逐文件哈希复算，从文件名改为展开 `~` 后使用正斜杠的绝对路径，排序并以 LF 连接和结尾，复现了工件的 `b1272ebb0246ba1bb249be67717ac2fc968216b7e4d8644df8691f14fba44ef1`。两份摘要的差异来自路径表示。
- `config.yml` 的 `ttsr.disabledRules` 现为 **22** 条（工件记 23 条），全部是内置
  `go-/rs-/ts-` 规则名，57 个本地文件中一个都没有 → 本地有效规则集合仍为 57。
- `~/.pi/agent/ttsr.json`：`enabled=true`，`ruleRoots=["~/.pi/agent/rules","<cwd>/.pi/rules","~/.omp/agent/rules"]`，
  `skip` 3 条（`memory-store-no-direct-write`/`ollama-via-gateway`/`ps-file-guard-audit`），
  `disabledRules=[]`，`interruptMode=always`，`repeatMode=once`。
  后根按名覆盖前根 → 有效集合 **55** 条（3 条 pi 自有 + 57 条 omp，其中同名 2 条被 omp 根覆盖，再减 3 条 skip）。
  `<cwd>/.pi/rules` 不存在。

### 5.2 实际触发（只读线索）

**omp**

- 触发规则 `tool-before-shell`，其自身 frontmatter：`scope: tool:bash`、
  `interruptMode: always`、`repeatMode: after-gap`、`repeatGap: 3`、5 条 condition；
  文件哈希与加载文件一致（A-TTSR-OMP-05）。
- `--mode json` 流出现 `ttsr_triggered`：`rule_names=["tool-before-shell"]`，
  逻辑路径 `~/.omp/agent/rules/tool-before-shell.md`，注入文本 380 字符。
- 工具链：`tool_call ce638a88e996`（bash）→ `tool_execution_end` `isError=true`、
  `aborted/stoped`、结果文本含规则名；模型随后改用 `glob`，最终回复以 `DONE` 结尾。
- 会话 JSONL（`out/sessions/<run>/omp-live/*.jsonl`）恰好 1 条 `ttsr_injection`，
  `injectedRules` 指向该规则，时间戳位于第 1 与第 2 个 provider 请求之间（A-TTSR-OMP-03）。
- 对照（`--no-context-files`）：无 `ttsr_triggered`、无工具执行、无注入（A-TTSR-OMP-04）。
- 路由：会话 `model_change` 记录 `magpie/group/drc-main`、`resolvedModelIsFallback=false`。

**pi**

- 原生 TTSR 扩展（`~/.pi/agent/extensions/ttsr`）把命中写入
  `TTSR_HITS_LOG`（本次指向 `out/pi-hits.<run>.jsonl`），恰 1 条：
  `{"rule":"tool-before-shell","kind":"block","mode":"always","session":<PID>}`。
- 工具链：`tool_execution_start/end`（`powershell a83d2f9309ec`，`isError=true`，
  结果文本含规则名），且该次调用**没有**对应的 `tool_result`，随后 provider 请求里出现
  规则提醒前缀；最终回复以 `DONE` 结尾（A-TTSR-PI-02）。
- 同一次运行还出现过 `pi-ttsr-adapter` 的 `notice`（mode never）——只记录，不当作阻断证据。
- 两条证据互相独立：hits log 是扩展自己写的，工具 `isError` 是宿主流写的。

## 6. Magpie（官方工具，仅脱敏元数据）

- 入口：`mcp__magpie_memory_memory_context`（project=`D:/software/Unsloth-training`）
  → server `magpie-memory 0.1.6176`，agent 标识 `omp`，
  project key `dir:D:/software/Unsloth-training`，scopes
  `[global, project:dir:D:/software/Unsloth-training, agent:omp]`。
- 查询：`mcp__magpie_memory_memory_search --kind rule --scope global --limit 1`
  （2026-12-12 17:06:49 +08:00）→

  | 字段 | 值 |
  |---|---|
  | ID | `m_5802ca0a7ea6` |
  | scope | `everywhere` |
  | 版本代理 | `updated = 2026-12-10T21:33+08:00`（官方条目**不暴露**内容 version/hash） |
  | 正文 | 未保存、未回显、未传出（`content_persisted=false`） |

- 送达：两个宿主每一条 live 请求的 payload 都含块标记 `<!-- magpie:begin`
  （omp 系统提示里出现 2 次，pi 1 次），两个对照都为 0 → **块级送达已观测**（A-MAGPIE-01）。
- **发布状态：unknown**。官方工具只暴露 `updated` 时间与 scope，没有 publish/version 信号。
- **逐 ID 送达：unknown**。块是生成的快照，没有逐条 ID/版本标注；宿主也不暴露
  “这条请求带了哪个记忆 ID”的信号。按正文匹配只能推断、不能证明，因此不报。
  查询到的 `m_5802ca0a7ea6` 是否就在该块里，同样无法证明。

## 7. 断言（24/24 通过）

```
A-CTX-OMP-01  omp live：AGENTS 切片在系统提示与每个请求里，count=1
A-CTX-OMP-02  omp live：另一宿主 AGENTS 切片不存在
A-CTX-OMP-03  omp control：关闭上下文文件后切片消失，provider 仍 200
A-CTX-PI-01   pi live：contextFiles 恰 1 项、user 作用域、哈希等于磁盘文件
A-CTX-PI-02   pi live：切片在系统提示与每个请求里，count=1
A-CTX-PI-03   pi live：另一宿主 AGENTS 切片不存在
A-CTX-PI-04   pi control（-nc）：0 个上下文文件、切片消失、仍 200
A-CTX-04      所有负向切片非空（“不存在”不是空断言）
A-ROUTE-01    两宿主跑在配置的 magpie 路由上，omp 未回退
A-TTSR-OMP-01 规则可读、哈希与工件一致、未被 disabledRules 禁用
A-TTSR-OMP-05 触发规则的 frontmatter（scope/mode/条件数/哈希）与加载文件一致
A-TTSR-OMP-02 流里 ttsr_triggered 指向该规则，bash 以 isError+abort 结束
A-TTSR-OMP-03 会话有 1 条 ttsr_injection，位于两次请求之间
A-TTSR-OMP-04 对照无触发、无工具、无注入
A-TTSR-PI-01  hits log 有 block 记录（mode always，session 为 PID）
A-TTSR-PI-02  powershell 调用被阻断（isError=true、无 tool_result）
A-TTSR-PI-03  对照没有新增 block 记录
A-TTSR-PI-04  pi 有效集合里该规则解析到 ~/.omp 根且未被 skip/disable
A-SRC-01/02/03 两宿主 AGENTS.md 与 pi ttsr.json 哈希与工件一致
A-SRC-04      三个具名规则文件哈希与工件一致
A-SRC-05      项目/祖先目录无任何上下文候选（42 路径扫描）
A-MAGPIE-01   块标记在 live 两宿主送达、两对照缺席
```

阻断后的线上行为（同一次真实会话）：

| 宿主 | 被阻调用 | 之后 | 终止 |
|---|---|---|---|
| omp | `bash`（流里 `ttsr_abort`，扩展不可见） | 改用 `glob`，再请求 +4206 字符 | 输出 `DONE`，exit 0 |
| pi | `powershell`（`tool_call` 后无结果） | 下一请求 +935 字符（含提醒） | 输出 `DONE`，exit 0 |

两宿主都没有重复重试被阻命令；两个对照都无工具、退出 0。

## 8. 未知与证据缺口

- **逐 ID 记忆送达**：unknown（见 §6）。
- **omp 是否额外加载 `~/.claude/CLAUDE.md`**：其正文是用户 AGENTS.md 的严格子集
  （455 个 64 字符滑窗全部也在 AGENTS.md 中，可判别窗口 0 个），内容探针无法区分；
  omp 也不提供 `contextFiles` 列表。提示字符差（11282 ≈ 11036+246）与“只加载 AGENTS.md”
  一致，但这是推断，不是证明。
- **omp 上下文顺序/作用域**：不可观测；只有单文件事实。pi 的顺序由 `contextFiles` 显式给出。
- **omp 内置规则集合**：只能枚举本地 57 个文件，内置（含被 disabled 的 22 条）不可见。
- **重试/首次呈现因果**：能观测“被阻→改用别的工具”，模型内部原因不可观测。
- **pi 命中日志的会话标识**：是 PID，不是会话 ID；重复/重载状态只在内存。
- **omp 被中断的 shell 调用对扩展不可见**：被 TTSR 阻断的 bash 没有触发扩展的
  `tool_call`/`tool_result`，只看到随后改用 `glob` 的纠正；中断本身由宿主流事件
  `ttsr_triggered` 与会话 `ttsr_injection` 条目证明。
- **pi 阻断后的最后一个请求没有 `after_provider_response` 回调**（最终 `DONE` 仍产出），
  因此 pi 的 HTTP 200 只对前两个请求有直接证据。
- 封存工件的 `gaps` 保留采集时的判断。后续复算已解释聚合哈希差异（见 §5.1）。`disabledRules` 数量仍记录为旧工件 23 条、实机快照 22 条。涉及的规则名均未对应到 57 个本地文件。

## 9. 产物

- `probe-live.js`：只读观察扩展（白名单元数据，白名单见文件头注释）。
- `run.sh`：4 个 case 的运行器，固定 `--session-dir out/sessions/<run>/<case>` 与新会话 ID。
- `extract-live.mjs`：从 probe/stream/会话/hits 生成证据并跑 24 条断言（`--check`）。
- `out/`：probe 日志、退出码、stderr、pi hits（均为元数据）；`out/*.stream.jsonl` 与
  `out/sessions/` 是含完整提示的临时副本，复跑时重建，不入库。
- `../../evidence/live-rule-delivery/live-rule-delivery.evidence.json`：本页所有数字的来源。