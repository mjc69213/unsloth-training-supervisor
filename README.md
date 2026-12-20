# Supervisor Pi/OMP/DSH 插件包

本地监督器的带版本多宿主发布包。它把现有实现打包发布，而不是再新增一套规则引擎：

- **三类规则源**：`adapters/three-source-enforce.mjs`
- **4B 优先的流式优先级**：`adapters/semantic-stream-coordinator.mjs`
  + `src/semantic-rule-matcher.mjs`
- **确定性兜底**：只有在超时、模型报错、截止时间/预算耗尽或熔断器打开后，
  协调器才会调用 `checkDeterministic`；正常检查点仍走 4B 模型优先路径。
- **宿主强制执行钩子**：`adapters/production-enforce-core.mjs`、
  `adapters/pi-production-enforce.mjs`、`adapters/omp-production-enforce.mjs`、
  `adapters/dsh-production-enforce.mjs`
- **观察者扩展入口**：通过 `plugin/pi.mjs`、`plugin/omp.mjs` 和 `plugin/dsh.mjs`
  接入 `adapters/shadow-observer.mjs`

本包保持 `private: true` 并在本地构建；它不会初始化 Git，也不会发布到软件包仓库。

## 包结构

| 路径 | 用途 |
| --- | --- |
| `package.json` / `plugin-manifest.json` | 发布清单：名称、版本、宿主入口、能力、环境变量契约 |
| `plugin/pi.mjs`、`plugin/omp.mjs` | 官方扩展入口包装（`pi.extensions` / `omp.extensions`） |
| `plugin/dsh.mjs`、`plugin/dsh.patch.yml` | DSH Host ESM 插件入口与 bundle patch |
| `adapters/dsh-production-enforce.mjs`、`adapters/dsh-stream-filter.mjs` | DSH `llm/stream` 与工具前置钩子适配 |
| `plugin/index.mjs` | 供工具使用的清单加载导出 |
| `bin/supervisor-pi.mjs` | 版本锁定的 Pi CLI 强制执行包装器 |
| `bin/supervisor-omp.mjs` | 版本锁定的 OMP CLI 强制执行包装器 |
| `adapters/host-runtime-contract.mjs` | 宿主运行期契约：运行时探测、能力校验、可选版本兼容覆盖与默认包根目录 |
| `adapters/`、`src/` | 现有运行期实现（唯一事实来源） |
| `build-plugin.mjs` | 构建 `dist/supervisor-plugin/` 并生成 SHA-256 文件清单 |
| `verify/plugin-package.test.mjs` | 针对打包以及优先级/兜底契约的最窄测试 |

## 宿主加载入口

### Pi

- 观察者/扩展入口（官方 Pi 扩展模块）：
  ```sh
  pi -e ./plugin/pi.mjs
  ```
  也可在项目本地扩展设置中引用 `./plugin/pi.mjs`；打包时不要修改用户的
  Pi 全局配置。
- 生产强制执行包装器（4B 优先 + 确定性兜底）：
  ```sh
  node ./bin/supervisor-pi.mjs [pi args...]
  ```
  包装器复用 `adapters/pi-cli-enforce-entry.mjs` 和内存中的
  `adapters/pi-cli-enforce-loader.mjs` 钩子。宿主运行时探测与能力校验集中在
  `adapters/host-runtime-contract.mjs`：读取实际宿主 `package.json`，校验包名、
  版本格式、必要文件存在、SDK/源码锚点，并在 Pi 写入路径校验 write 定义哈希。
  版本号本身不是固定白名单，结构不兼容时继续 fail-closed；仅在路径/锚点存在
  版本差异时使用可选兼容覆盖表。当前已验证的 `1.9.0` 是已知兼容项，不代表
  其他版本（如 `19.8.3`）已通过验证；可用 `SUPERVISOR_PI_PACKAGE_ROOT` 指向
  另一个满足能力契约的 Pi 包根目录。

### OMP

- 观察者/扩展入口（官方 OMP 扩展模块）：
  ```sh
  omp --no-extensions -e ./plugin/omp.mjs
  ```
  包清单同时声明了 `omp.extensions: ["./plugin/omp.mjs"]`。
- 生产强制执行包装器：
  ```sh
  bun ./bin/supervisor-omp.mjs [omp args...]
  ```
  包装器复用 `adapters/omp-19.7.0-enforce-launcher.mjs` 和
  `adapters/omp-production-enforce.mjs`。宿主运行时探测与能力校验集中在
  `adapters/host-runtime-contract.mjs`：读取实际宿主 `package.json`，校验包名、
  版本格式、必要文件存在和 SDK 源码锚点；结构不兼容或锚点不匹配时继续
  fail-closed，仅在路径/锚点存在版本差异时使用可选兼容覆盖表。当前已验证的
  `19.7.0` 是已知兼容项，不代表其他版本（如 `19.8.3`）已通过验证；当随附的
  `.omp-19.7.0` 目录树不存在时，可用 `SUPERVISOR_OMP_PACKAGE_ROOT` 指向另一个
  满足能力契约的 OMP 包根目录。

### DSH

- 正式 Host ESM 插件入口：`./plugin/dsh.mjs`，随 `package.json` 的
  `dsh.bundle.patch` 指向 `./plugin/dsh.patch.yml`。它注册 DSH Cordis 的
  `llm/stream`、`tools/pre-execute`、`tools/post-execute`，复用
  `createProductionEnforceHook`、`createSemanticStreamCoordinator`、
  `createThreeSourceRuntime` 与 `createHostRuntimeGate`。
- DSH 的能力校验基于传入的宿主 `ctx`（事件、LLM 与工具服务），不假定 Pi/OMP
  package root，也不伪造会话、请求或版本 ID。无法解析工作区、规则源或快照时
  保持 fail-closed；`tools/pre-execute` 的阻断不会执行工具函数。
- 配置项：
  ```sh
  SUPERVISOR_DSH_ENFORCE_PROJECTS=D:/path/to/project
  SUPERVISOR_DSH_ENFORCE_LOG_PATH=D:/path/to/dsh-production-enforce.jsonl
  SUPERVISOR_DSH_ENFORCE_STATE_PATH=D:/path/to/dsh-production-enforce.state.json
  SUPERVISOR_DSH_HOST_VERSION=0.3.0-rc.4
  ```

### DSH 受信 TTSR 规则目录

DSH 上游没有内置 TTSR 引擎；本包的 DSH 接入是在 DSH 官方原生 hook 上执行
Supervisor 的受信 TTSR（`llm/stream` 保护流、`tools/pre-execute` 拦工具）。
规则只从独立的 DSH 目录读取，不自动借用 OMP/Pi 目录、配置或用户/模型/工具
输出：

- 规则目录：`$DSH_HOME/agent/rules`（未设置 `DSH_HOME` 时为
  `~/.dsh/agent/rules`；Windows 通常为
  `C:/Users/<user>/.dsh/agent/rules`）。
- 文件：仅目录内 `.md` 普通文件；符号链接必须仍指向该目录内部；忽略以 `_`
  或 `.` 开头的文件，以及 `disabled: true` / `enabled: false` / 空正文规则。
- 支持受信 frontmatter：`condition`（字符串或列表，任一命中）、`scope`
  （含 `tool:<name>` 与括号内路径 glob）、`globs`、`interruptMode`
  （`always`/`never`/`prose-only`/`tool-only`）、`repeatMode`
  （`once`/`after-gap`/`always`，默认 `once`）、`repeatGap`。
- 与原生 Pi/OMP 对齐：条件列表为 OR；`tool:write` 的 `condition` 只匹配写入
  `content`，路径仍由 `scope` 括号 glob / `globs` 单独约束。命中
  `always`（或适用作用域）时 `tools/pre-execute` 返回带规则 ID 的 deny，
  `llm/stream` 返回带规则 ID 的阻断 finish；`never` 不中断；同一规则按
  `repeatMode` 在单轮/跨轮抑制重复投递。
- 诊断与安全：可读空目录为 `ok`（可形成真空快照）；目录缺失、不可读、规则
  条件正则非法、YAML 块标量条件（如 `condition: |`）、`astCondition` /
  `question` 规则、非法 `interruptMode`/`repeatMode` 等返回
  `unavailable` 并记录 warnings，不伪造 complete。显式配置的损坏路径按
  fail-closed 处理；未安装规则目录的旧 DSH 版本不会自动借用其他宿主目录。
- 生产部署必须预先创建并填充实际的
  `$DSH_HOME/agent/rules` 目录；规则示例：

```markdown
---
description: Block forbidden token in write content
condition:
  - 'never-match-xyz'
  - 'forbidden\s+token'
scope: 'tool:write'
globs: '**/*.txt'
interruptMode: always
repeatMode: always
---
Do not write the forbidden token.
```

## 配置

强制执行默认关闭。仅对显式指定的项目路径启用（绝对路径，或与宿主规范化后的
cwd 匹配）：

```sh
# 通用
SUPERVISOR_THREE_SOURCE_SEMANTIC_ENFORCE=1

# Pi
SUPERVISOR_PI_ENFORCE_PROJECTS=D:/path/to/project
SUPERVISOR_PI_PACKAGE_ROOT=C:/path/to/pi-coding-agent-1.9.0
SUPERVISOR_PI_ENFORCE_LOG_PATH=D:/path/to/pi-production-enforce.jsonl
SUPERVISOR_PI_ENFORCE_STATE_PATH=D:/path/to/pi-production-enforce.state.json

# OMP
SUPERVISOR_OMP_ENFORCE_PROJECTS=D:/path/to/project
SUPERVISOR_OMP_PACKAGE_ROOT=D:/path/to/pi-coding-agent-19.7.0
SUPERVISOR_OMP_ENFORCE_LOG_PATH=D:/path/to/omp-production-enforce.jsonl
SUPERVISOR_OMP_ENFORCE_STATE_PATH=D:/path/to/omp-production-enforce.state.json

# DSH
SUPERVISOR_DSH_ENFORCE_PROJECTS=D:/path/to/project
SUPERVISOR_DSH_ENFORCE_LOG_PATH=D:/path/to/dsh-production-enforce.jsonl
SUPERVISOR_DSH_ENFORCE_STATE_PATH=D:/path/to/dsh-production-enforce.state.json
SUPERVISOR_DSH_HOST_VERSION=0.3.0-rc.4

# Host runtime gate / rollback
SUPERVISOR_HOST_ROLLBACK=1
```

可选的观察者配置（沿用源码观察器已使用的同名环境变量）：

```sh
SUPERVISOR_SHADOW_LOG=D:/path/to/shadow.jsonl
SUPERVISOR_SHADOW_HOST_VERSION=supervisor-plugin
SUPERVISOR_OUTPUT_REVIEW_DISABLED=0
```

可选的 BOM 试点模式：在宿主项目白名单存在时设置
`SUPERVISOR_ON_DEMAND_BOM_PILOT=1`。4B 模型组仍为
`adapters/shadow-gateway.mjs` 中配置的固定单例
`group/drc-local-supervisor`。

可选的 Pi/OMP 按规则按需注入：仅在完整三源监督开启
（`SUPERVISOR_THREE_SOURCE_SEMANTIC_ENFORCE=1`，且未启用 BOM 试点）时，
设置 `SUPERVISOR_ON_DEMAND_RULE_INJECTION=1`，并通过
`SUPERVISOR_ON_DEMAND_CONTRACT_PATH` 或 `SUPERVISOR_ON_DEMAND_CONTRACT`
提供显式迁移契约。取消该变量或设为 `0` 即回退到始终发送宿主原始提示词。
可信证明由包装器在核验真实宿主来源、官方 Magpie 目录与规则契约后签发；
配置内自报证明不会生效，缺少、失效、降级或来源不完整时保留原文。
当前支持登记的精确规则条目：具备可信可执行契约且版本、范围、路径和内容
全部匹配的 AGENTS.md 规则（BOM 写入、Everything 文件检索、禁止破坏性 Git）
以及同版本匹配官方完整目录的 Magpie 记录；确定性 TTSR、`RULES.md`、
全局/粘滞/未知范围及新增或变更规则始终保留原文。

## 构建与测试

```sh
node build-plugin.mjs
npm test
```

`npm test` 通过包脚本运行插件打包检查和核心流/过滤器测试。可通过
`npm run test:plugin` 和 `npm run test:core` 分别运行定向测试。GitHub Actions
在 Node 22 上对推送和拉取请求运行 `npm ci` 和 `npm test`。

`node build-plugin.mjs` 会把发布目录写入 `dist/supervisor-plugin/`
（可用 `--out <dir>` 覆盖），其中包含运行期源码、宿主包装器、spec/eval 运行期数据、
生成的 `package.json`，以及记录每个打包文件 SHA-256 哈希的清单。依赖不会被复制到
发布目录；生成的 `package.json` 保留相同的 `dependencies`（`ajv`、`ajv-formats`、
`canonicalize`），因此发布包可以从现有软件包仓库/缓存用 `npm install --omit=dev`
安装，也可以在已存在 `node_modules` 的当前检出目录中直接运行。构建是确定性的：
不使用时间戳，也不会删除无关文件。

打包测试会校验清单元数据、包装器导入、已构建文件的哈希，并通过注入假匹配器调用
共享协调器，断言正常检查点只调用模型优先路径，而超时、报错、截止时间和熔断条件
会进入 `checkDeterministic`。
