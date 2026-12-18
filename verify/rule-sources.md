# 三类规则源现况证据（omp / pi）

- 采集时间: 2026-12-12 14:53–15:00 (+08:00)
- 采集宿主: omp 19.5.1（本会话）、pi 1.9.0（本机安装态）
- 采集方式: 本机真实文件、官方入口（`read`/`glob`/`grep`、`mcp__magpie_memory_*`）与官方文档；哈希用 `sha256sum`；未改任何规则/配置/宿主源码
- 用途: 规则注册表、固定回放（Task 1）
- 脱敏口径: 不记录 AGENTS.md 正文、Magpie 记忆正文、系统提示词、凭据与个人信息

## 0. 路径与证据 ID 约定

| 记号 | 含义 |
|---|---|
| `~` | 当前用户主目录（`$HOME`），omp/pi 用户级目录的基准 |
| `$CWD` | 本会话工作目录（系统临时目录下的 omp 启动目录，非项目目录） |
| `D:/software/Unsloth-training` | 任务指定的项目路径（非个人目录） |
| `S-SRC-01` | 本回合 omp 子会话 JSONL 证据 ID，真实路径按 §0.1 模式定位 |
| `E-RULE-omp-01` 等 | 规则文件证据 ID，取值见 §3 |

### 0.1 证据文件定位模式

```text
omp 会话:   ~/.omp/agent/sessions/<project-slug>/<timestamp>_<session-id>/<agent-id>.jsonl
           （`<agent-id>.jsonl` 即本子会话名；父会话目录内另有同批兄弟 agent 的 JSONL）
pi 判定日志: ~/.omp/agent/ttsr-evolution/pi-hits.log
```

`S-SRC-01` 即上模式中 `<agent-id>` 为 `RuleSourceEvidence` 的那一份；复核命令见 §6。原始会话 ID、父会话 ID 与用户名均不入档。

> 证据分级：`observed` = 本机真实文件或本回合真实工具结果；`documented` = 官方文档写明但未直接观测；`unknown` = 无官方入口可复核。检索结果或文件存在都不算"送达"。

## 0.2 基线版本

| 项 | 值 | 来源 |
|---|---|---|
| omp | `omp/19.5.1` | `omp --version` |
| pi | `1.9.0` | `pi --version` |
| magpie-memory server | `0.1.6176` | `mcp__magpie_memory_memory_context` 返回 |
| OS | win32 10.0.26300, x64 | 会话环境 |

## 1. AGENTS.md

### 1.1 实际文件与内容哈希（observed）

| 宿主 | 路径 | 字节 | mtime (+08:00) | sha256 |
|---|---|---|---|---|
| omp | `~/.omp/agent/AGENTS.md` | 21341 | 2026-12-12 11:59:10 | `d2f6dac7385726b863f52120a2207cad10ce3064bf801aeab7777f25291aabdf` |
| pi | `~/.pi/agent/AGENTS.md` | 21906 | 2026-12-12 11:59:10 | `771564a97ffc9c19f7cdb9f3b9d1b2b0f2b9e010ceaf280e10bd159b43df4608` |

两份文件末尾均含 `<!-- magpie:begin … magpie:end -->` 自动生成块（observed，见 §2.4）。

### 1.2 项目/上层候选文件：仅"已查位置"无结果

已查且**不存在**（observed，逐条 glob）：

- `D:/software/Unsloth-training/**/AGENTS.md`（项目内递归）
- `$CWD/AGENTS.md`
- `$LOCALAPPDATA/AGENTS.md`、`$APPDATA/AGENTS.md`、`$HOME/AGENTS.md`

**未查**（不得据此推断缺失）：

- `D:/software/Unsloth-training/.omp/AGENTS.md`、`.claude/CLAUDE.md`、`AGENTS.override.md`、`CLAUDE.md`
- omp profile 目录（`~/.omp/profiles/*/agent/AGENTS.md`）
- `contextFiles.extra` 或插件注入的额外上下文
- pi 的 `AGENTS.override.md` 与 agent 目录内其他候选文件名

结论限定：**上述已查位置无项目级 AGENTS.md**；本会话实际加载的上下文文件集合与逐请求载荷均记 `unknown`，不作"仅用户级生效"的断言。

### 1.3 适用顺序（documented）

omp（<https://omp.sh/docs/context-files>）：

1. 用户文件 `~/.omp/agent/AGENTS.md`（有 profile 时为 `~/.omp/profiles/<name>/agent/`）
2. 项目文件：最外层 → 逐级靠近启动目录；最近的最优先
3. 同目录多候选只取第一个：`.omp/AGENTS.md` > `.claude/CLAUDE.md` > `.agents/AGENTS.md`/`.agent/AGENTS.md` > `AGENTS.md` > `CLAUDE.md`
4. `@path` 导入最多 5 层；额外文件走 `contextFiles.extra`

pi（<https://pi.dev/docs/latest/configuration>）：

1. `<agent-dir>/AGENTS.override.md` / `AGENTS.md` / `AGENTS.MD` / `CLAUDE.md` / `CLAUDE.MD`
2. 工作目录及其父目录（运行时目录及其下均适用）
3. `AGENTS.override.md` 只替换同目录的 `AGENTS.md`/`CLAUDE.md`，不压制 agent 目录或其他目录；上下文文件发现不需要 project trust

### 1.4 生效证据（observed / documented）

- observed：本回合 agent 指令引用 `AGENTS.md §1/§2/§5/§7` 的红线与纪律；TTSR 提醒的 `src:` 字段同样写 `AGENTS.md §2/§5/§7`（见 §3.5）。
- documented：官方文档写明上下文文件随每次请求发送；omp 明确"文件在启动时找到，此后与每个请求一起发给模型"。
- unknown：**逐请求实际载荷/系统提示词未导出**（按脱敏口径不导出），"文本确已进入本会话请求"只能记 documented。

## 2. Magpie 规则与记忆

### 2.1 官方入口身份（observed）

`mcp__magpie_memory_memory_context -j '{"project":"D:/software/Unsloth-training"}'` → 返回：

```json
{
  "agent": { "id": "omp", "from": "the client the MCP router names" },
  "project": { "key": "dir:D:/software/Unsloth-training", "name": "Unsloth-training" },
  "scopes": ["global", "project:dir:D:/software/Unsloth-training", "agent:omp"],
  "server": { "name": "magpie-memory", "version": "0.1.6176" }
}
```

### 2.2 规则类记忆样例（observed，正文不导出）

`mcp__magpie_memory_memory_search --kind rule --scope global --limit 5` 返回的原始 ID 与更新时间：

| 原始 ID | kind / scope | updated | 标签（元数据） |
|---|---|---|---|
| `m_5802ca0a7ea6` | rule / everywhere | 2026-12-10T21:33+08:00 | 计划 思考档位 effort 五档路由 |
| `m_63e6da7b82d8` | rule / everywhere | 2026-12-10T12:03+08:00 | 记忆变更 安全性评估 规则缺失 方案审核 |
| `m_ef16c080c1b0` | rule / everywhere | 2026-12-10T11:55+08:00 | 排查 文档 架构 |
| `m_e4e6963dd390` | rule / everywhere | 2026-12-10T11:55+08:00 | 验收 证据 交付 |
| `m_c2e760ca4ce6` | rule / everywhere | 2026-12-10T11:55+08:00 | 记忆入口 magpie 预算 |

- 版本识别方式：官方入口不暴露 `version`/`hash` 字段，**可用身份 = 原始 ID + updated 时间戳 + scope**；内容哈希未记录（避免把正文带进证据链）。
- 该列表是"已保存且可检索"的证据，不是"已送达本回合"的证据。

### 2.3 规则正文中的 `mem:` 引用

- `tool-before-shell` 引用 `mem:0688ae9711c4`。官方 `memory_search` 按 ID 及文件检索规则关键词查询，均未返回 `m_0688ae9711c4`，存在性仍记为 `unknown`。
- `ps-inline-ascii` 引用 `mem:46c99e736858`。官方 `memory_search` 以 `PowerShell 5.1 BOM ParserError` 检索，返回同后缀的 `m_46c99e736858`，类型 `rule`，范围 `everywhere`，更新时间 `2026-11-25T00:43+08:00`。本次查询证实该条目可检索。发布状态及目标请求送达仍为 `unknown`。

### 2.4 送达状态矩阵

| 状态 | 证据 | 级别 |
|---|---|---|
| 已保存 | `memory_search` 返回 ID+时间 | observed |
| 已发布 | 官方 `memory_search`/`memory_context` 无 publication 字段 | unknown |
| 启动快照 | 两份 AGENTS.md 末尾的 `<!-- magpie:begin…end -->` 块存在；块内无 ID/版本标注 | observed（块存在）/ unknown（ID 级） |
| 当回合上下文加载 | 无逐 ID 证据；系统提示词不导出 | unknown |
| 实时检索送达 | 本回合 `memory_search` 结果进入本 agent 上下文（ID+时间） | observed（送达本 agent，不等于送达被监督模型） |

## 3. TTSR

### 3.1 omp 规则根与生效集（observed + documented）

documented（<https://omp.sh/docs/ttsr>）：`~/.omp/agent/rules/*.md`、项目 `.omp/rules/*.md`、`.agents/rules`、`.agent/rules`、插件可带规则；`.md`/`.mdc`；同名时项目规则胜；会话启动、`/new`、`/clear` 时读取。

observed 本机：

- `~/.omp/agent/rules/*.md` 共 **57** 个文件，聚合哈希 `b1272ebb0246ba1bb249be67717ac2fc968216b7e4d8644df8691f14fba44ef1`（`sha256sum … | sort | sha256sum`）
- 已查且不存在的规则根：`$CWD/.omp/rules`、`$CWD/.pi/rules`、`~/.agents/rules`、`~/.agent/rules`
- `~/.omp/agent/rules/tool-before-shell.md`（`E-RULE-omp-01`）= `5db257889d7d80feba02de3ce2106f1942549ab99c5ef970b68b562f4b94d6b6`
- `~/.omp/agent/rules/research-before-coding.md`（`E-RULE-omp-02`）= `69959465d307e94da278866e4b58da6b0a18f1881bfc99d01676cfb9feb41798`
- 配置 `~/.omp/agent/config.yml` 第 176 行 `ttsr:` 仅含 `disabledRules`（23 条 `go-/rs-/ts-` 内置规则）；未覆盖 `interruptMode`/`repeatMode`/`contextMode`/`builtinRules` → 取文档默认 `always`/`once`/`discard`/`true`

### 3.2 pi 规则根与生效集（observed）

- 配置 `~/.pi/agent/ttsr.json`，482 字节，mtime 2026-12-06 13:19:41，sha256 `4e8fae1afa3e954ca2bf60bb237d314e1beeaaf1ea92660ae29e7da32d6d801b`
- 内容要点（元数据）：`enabled=true`；`guards` 5 项全 true；`ruleRoots=["~/.pi/agent/rules","<cwd>/.pi/rules","~/.omp/agent/rules"]`；`disabledRules=[]`；`skip=[memory-store-no-direct-write, ollama-via-gateway, ps-file-guard-audit]`；`overrides={}`；`interruptMode="always"`；`repeatMode="once"`；`repeatGap=10`
- pi 自有规则 3 个（`~/.pi/agent/rules/`）：`pi-ttsr-adapter.md` 3201B、`research-discipline.md` 2886B、`skill-routing.md` 3025B；聚合哈希 `11ef42e7e6f1881bb98cbb929aa4cae690bd5a48c0421a195c088115504a5119`
- 加载语义（observed 源码 `~/.pi/agent/extensions/ttsr/rules.ts` `loadRules`）：逐根读取顶层 `.md`，`byName.set(rule.name, rule)`，注释 `// Later roots intentionally override earlier roots.` → **后根覆盖前根**，omp 语料在最后因而生效；`disabledRules`/`skip`/`overrides` 在 `readRule` 中生效

### 3.3 规则版本识别方式（observed）

- 规则文件无 `version` 字段（frontmatter 只有 `description/condition/astCondition/question/scope/globs/interruptMode/repeatMode/agents`）。
- **可复核版本键 = 规则名（文件名）+ 内容 sha256 + 所在根 + 生效集聚合哈希**；配置变更用 `ttsr.json`/`config.yml` 哈希区分。
- 生效集计算：omp = 用户根 ∪ 项目根（同名项目胜）− `ttsr.disabledRules`；pi = 三根按序合并（后胜）− `disabledRules` − `skip`，再套 `overrides`。
- 重新加载语义：omp `/new`、`/clear`、会话启动；pi `/ttsr reload`（仅规则与配置）或 `/reload`（含扩展代码）。

### 3.4 判定存储证据

omp（observed）：

- 会话 JSONL 条目类型含 `ttsr_injection`，键为 `id, injectedRules, parentId, runtime, timestamp, type`——在 `S-SRC-01` 上以 `select(.type=="ttsr_injection")|keys` 复核到多行。
- 同文件 `select(tostring|test("tool-before-shell"))|.type` → 依次出现 `"message"`、`"custom_message"`、`"ttsr_injection"`。
- 投递面：`interruptMode: always` 表现为 `system-interrupt`（工具调用在执行前被拦）；`never` 表现为 `system-reminder`（工具已执行，提醒附在结果后）。官方文档对应"transcript 显示 Injecting rule:"与 `ttsr.contextMode: discard`。
- `~/.omp/agent/transcripts.db` 的 `messages` 表 role 只有 `user`/`assistant`（3565/867）——**TTSR 判定不在该索引里**，回放必须读会话 JSONL。

pi（observed）：

- 判定写入 `~/.omp/agent/ttsr-evolution/pi-hits.log`（JSONL）；写入口在 `~/.pi/agent/extensions/ttsr/index.ts`：`const HITS_LOG = process.env.TTSR_HITS_LOG || join(homedir(), ".omp", "agent", "ttsr-evolution", "pi-hits.log")`，`appendFileSync(HITS_LOG, …)`。
- 行结构：`{"ts":<epoch-ms>,"rule":"<name>","kind":"block|notice","mode":"<interruptMode>","session":"<pid>"}`；实测末行示例 `{"ts":1797058368873,"rule":"probe-read-guard","kind":"block","mode":"always","session":"43568"}`。
- 缺口：`session` 是进程 pid 而非 `session_id`；同规则的重复/重载状态只在内存。
- pi 的提醒正文是否落进 pi 会话 JSONL 未核对 → unknown。

### 3.5 本回合真实触发（observed，omp）

| 证据 ID | 规则 | 模式 | 观测结果 |
|---|---|---|---|
| E-RULE-omp-01 | `tool-before-shell` | always | 我的 `ls` bash 调用被 `system-interrupt` 拦截，命令未执行；改用 `glob`/`read` 后继续 |
| E-RULE-omp-02 | `research-before-coding` | never | 工具已执行，`system-reminder` 附在结果后 |
| E-RULE-omp-03 | `ps-inline-ascii`（同规则根，未单独取哈希） | never | 含中文与管道的内联命令触发，工具已执行，提醒附后 |

三条提醒均带 `src:` 指向 AGENTS.md 章节，其中两条另带 `mem:` 引用（见 §2.3）。

探针期间另观测到 `interruptMode: never` 的三次提醒（工具均已执行，提醒附在结果后）：`inline-script-length`（长内联命令）、`config-guard-write`（JSON 元数据编辑）、`runtime-log-classify-once`（JSONL 日志处理）。均未取单独哈希，仅作规则生效的旁证。

## 4. 证据矩阵总表

| 来源 | 已保存/存在 | 已发布 | 上下文加载 | 实时检索送达 | 判定存储 |
|---|---|---|---|---|---|
| AGENTS.md (omp) | observed（哈希） | n/a | observed（探针：夹具+用户文件同请求） | n/a | n/a |
| AGENTS.md (pi) | observed（哈希） | n/a | observed（探针：有序 contextFiles） | n/a | n/a |
| Magpie 记忆/规则 | observed（ID+updated） | unknown | unknown（仅块级快照） | observed（本 agent） | n/a |
| TTSR omp | observed（57 文件+聚合哈希） | n/a | observed（本回合 3 次） | observed（interrupt/reminder） | observed（`ttsr_injection`） |
| TTSR pi | observed（3 文件+配置哈希） | n/a | not observed | not observed | observed（`pi-hits.log`，session=pid） |

## 5. 宿主扩展回调探针（上下文来源送达，2026-12-12 15:55–15:57）

目的：从两宿主公开扩展回调验证"上下文文件是否加载并绑定到目标 provider 请求"。夹具为自建、唯一无害标记；探针只记录白名单字段，payload/提示词/正文一律不落盘。

### 5.1 探针构成

| 证据 ID | 路径（`supervisor/verify/probes/context-source/`） | sha256 | 说明 |
|---|---|---|---|
| `P-CTX-01` | `fixture/AGENTS.md` | `2e0bd1cc603be3327d324748c431bf4db257f5f43e895e6ce915d38a67824efb` | 184 B，标记 `CTXPROBE-7f3a91c4` |
| `P-CTX-02` | `nested/AGENTS.md` | `30a0b9b73ce4a7ff9f79977c432da813c9534ed32a40e776319550739120beb6` | 139 B，标记 `CTXPROBE-PARENT-9c41e2b7`（外层） |
| `P-CTX-03` | `nested/cwd/AGENTS.md` | `fa72f78e71182a48e0d344bffe2f38a79e8b277a629cc69a98d09cdaff191b8e` | 136 B，标记 `CTXPROBE-CHILD-9c41e2b7`（近层） |
| `P-CTX-04` | `probe-ctx.js` | `f2901ebe05c13d1084156f902388ebd089aea55929eaf55cea0365f5d02a9b63` | 扩展：`session_start`/`before_agent_start`/`context`/`before_provider_request`/`after_provider_response` |
| `P-CTX-05` | `run.sh` | `a082c7a54a1f6b4b2e2063980437a80a43c2ac2e84e1a5dd4c2c427cb103d1d9` | 6 用例：两宿主 × {on, control} + 两宿主嵌套顺序 |

调用方式：`bash run.sh all`；每例 `--no-session`，以 `-e <probe>` 显式加载并 `--no-extensions`/`-ne` 关闭其他扩展；控制组追加 `--no-context-files`（omp）/ `-nc`（pi）。omp 另加 `--no-rules --no-skills --no-lsp`，pi 保持默认规则扩展。输出：`out/<case>.jsonl`（含 15:55 手工基线与 15:56 脚本复跑两次会话，结论一致）；日志为追加写，复跑会新增行而不覆盖，固定回放按 `case + ts` 取行。

### 5.2 记录字段白名单（一行一事件）

`seq, ts, host, host_version, control_no_context, event, reason, session_token(sha256 前 12), request_seq, payload_call, text_chars, markers[{marker,count,first_index}], message_count, context_file_count, context_files[{name,scope,sha12,chars,markers}], event_keys, status`

不含 payload 文本、提示词、记忆正文、路径原文；`session_token` 为会话 ID 哈希，`first_index` 只是遍历序号。

### 5.3 结果（observed）

| 用例 | 宿主 | 关键事件 | 标记计数 / 位置 | 判定 |
|---|---|---|---|---|
| omp-on | 19.5.1 | `before_agent_start` | 1 / 101125（text 114469） | 夹具进入系统提示 |
| omp-on | 19.5.1 | `before_provider_request` | 1 / 101151（payload 157789） | 进入发送前请求载荷 |
| omp-on | 19.5.1 | `context` | 0 / –（messages 仅 1 条） | 该事件不含系统提示，不能单用 |
| omp-control | 19.5.1 | `before_provider_request` | 0（payload 146213） | `--no-context-files` 关闭后夹具消失 |
| omp-nested | 19.5.1 | `before_provider_request` | PARENT 1 @101165，CHILD 1 @101415 | 外层先于近层 |
| pi-on | 1.9.0 | `before_agent_start` | 1 / 14032；`contextFiles` 2 项：user(`771564a97ffc`,11391 字符, 无标记) → probe_fixture(`2e0bd1cc603b`,184, 含标记) | 顺序：用户级 → cwd |
| pi-on | 1.9.0 | `before_provider_request` | 1 / 14054（payload 18822） | 进入发送前载荷 |
| pi-control | 1.9.0 | `before_agent_start` | 0；`contextFiles` 0（payload 6929） | 关闭后全无 |
| pi-nested | 1.9.0 | `contextFiles` | user → parent(139) → child(136)；payload PARENT@14068 < CHILD@14351 | 外层先于近层 |

### 5.4 交叉校验

- omp：提示长度差 114469 − 102893 = 11576 ≈ 夹具 184 + 用户 AGENTS.md 11391 字符（+1 分隔符）。
- pi：系统提示差 16995 − 5102 = 11893，payload 差 18822 − 6929 = 11893，与两份上下文文件字符数之和一致（差值为分隔/包装）。
- 两宿主每例 `before_provider_request` 后均有 `after_provider_response status 200` → 夹具确实进入已发出的请求，而非仅在本机内存出现。

### 5.5 能力缺口（不升格）

- omp 的 `before_agent_start` 不暴露结构化 `systemPromptOptions.contextFiles`（恒 `null`），只能给出标记计数与相对位置，无法列文件名清单；pi 提供有序列表。
- 两宿主的 `context`（每请求）事件只带消息数组、不含系统提示 → 单独使用会漏判；本探针以 `before_provider_request` 为准。
- 未覆盖 profile 注入、`contextFiles.extra`、`.omp/AGENTS.md`、`AGENTS.override.md` 与子代理请求。
- 探针只读上下文来源，不改配置、不写用户目录；未测试延迟。

### 5.6 与启动快照、真实记忆的边界

- 本探针只证明"夹具 AGENTS.md 进入该次 provider 请求"；**不**证明 Magpie 记忆逐 ID 送达。
- 启动快照仍按 §2.4 单独记：块级存在 observed，ID 级 unknown。
- 真实已发布记忆的逐 ID/版本送达：本次未取得请求信号 → 仍 unknown，未扩大读取范围。

## 6. 不可复核项（unknown）

1. 探针未覆盖的请求组成（子代理、profile 注入、`contextFiles.extra`、`.omp/AGENTS.md`、`AGENTS.override.md`）；完整 payload 按脱敏口径不落盘。
2. Magpie 记忆的发布状态；块内 ID 级送达（§5 探针只覆盖夹具，不覆盖记忆）。
3. `mem:0688ae9711c4`：官方查询未命中，存在性未定。`m_46c99e736858` 已查到，发布状态和逐请求送达仍未验证。
4. omp 除会话 JSONL 外是否有独立命中日志（`ttsr-evolution/` 下只见到 `pi-hits.log`）。
5. pi 提醒正文在 pi 会话 JSONL 的持久化。
6. pi 对 `astCondition` / `question` 的评估（README 明示不评估，只保留 regex `condition`）。
7. pi 的 `session` 字段非 session_id，跨回合归因需另配。

## 7. 可复核命令与结果

```text
# 版本
omp --version            → omp/19.5.1
pi  --version            → 1.9.0

# AGENTS.md 哈希
sha256sum ~/.omp/agent/AGENTS.md ~/.pi/agent/AGENTS.md
→ d2f6dac7…aabdf  omp
→ 771564a9…4608   pi

# 项目/上层候选（应无输出）
glob "D:/software/Unsloth-training/**/AGENTS.md"
glob "$CWD/AGENTS.md; $LOCALAPPDATA/AGENTS.md; $APPDATA/AGENTS.md; $HOME/AGENTS.md"

# TTSR 规则集
ls ~/.omp/agent/rules/*.md | wc -l                       → 57
sha256sum ~/.omp/agent/rules/*.md | sort | sha256sum      → b1272ebb…4ef1
sha256sum ~/.pi/agent/rules/*.md | sort | sha256sum       → 11ef42e7…5119
sha256sum ~/.pi/agent/ttsr.json                            → 4e8fae1a…801b

# 证据文件定位
glob "$HOME/.omp/agent/sessions/**/RuleSourceEvidence.jsonl"   → S-SRC-01

# 判定存储（omp 会话 JSONL）
read "S-SRC-01?q=select(.type==\"ttsr_injection\")|keys&limit=3"
→ id, injectedRules, parentId, runtime, timestamp, type

# 判定存储（pi）
read "~/.omp/agent/ttsr-evolution/pi-hits.log:-6"
→ {"ts":…,"rule":"tool-before-shell","kind":"block","mode":"always","session":"18232"} …

# 上下文来源探针（夹具送达 + 对照 + 顺序）
bash supervisor/verify/probes/context-source/run.sh all
sha256sum supervisor/verify/probes/context-source/fixture/AGENTS.md \
          supervisor/verify/probes/context-source/nested/AGENTS.md \
          supervisor/verify/probes/context-source/nested/cwd/AGENTS.md \
          supervisor/verify/probes/context-source/probe-ctx.js \
          supervisor/verify/probes/context-source/run.sh
read "supervisor/verify/probes/context-source/out/omp-on.jsonl"
read "supervisor/verify/probes/context-source/out/omp-control.jsonl"
read "supervisor/verify/probes/context-source/out/pi-nested.jsonl"

# Magpie 官方入口
mcp__magpie_memory_memory_context -j '{"project":"D:/software/Unsloth-training"}'
mcp__magpie_memory_memory_search --kind rule --scope global --limit 5
mcp__magpie_memory_memory_search --query 0688ae9711c4 --scope all --limit 5   → 无匹配（仅本次查询）
```

## 8. 脱敏与引用自查

- 未写入：AGENTS.md 正文、规则正文、Magpie 记忆正文、系统提示词、凭据、个人身份信息、无关会话内容、用户名主目录原文、临时目录原文、会话文件名/ID。
- 路径统一用 `~`、`$CWD`、`$LOCALAPPDATA`、`$APPDATA`、项目路径与证据 ID；会话只留 `<timestamp>_<session-id>/<agent-id>.jsonl` 模式。
- 规则只保留名称/路径/哈希/frontmatter 事实；记忆只保留 ID/时间/scope/标签。
- 引用来自本机真实路径、本回合工具结果或官方文档：<https://omp.sh/docs/context-files>、<https://omp.sh/docs/ttsr>、<https://omp.sh/docs/session-format>、<https://pi.dev/docs/latest/configuration>。
- 复算：任一哈希可用 §7 命令重跑；文件 mtime 变化即视为版本漂移，需重新登记。
- 探针日志只含白名单字段（§5.2）；夹具正文仅含标记与一句无害说明。

## 9. 供规则注册表/固定回放的最小字段

```text
host, source_type(agents_md|magpie_memory|ttsr), source_id (逻辑路径 或 memory ID),
content_sha256 或 updated_at, scope, effective_set_hash, load_order_index,
delivery_state(observed|documented|unknown), decision_store, observed_at
```

机器可读版本见同目录 `rule-sources.meta.json`。
