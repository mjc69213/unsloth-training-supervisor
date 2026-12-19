# Supervisor Pi/OMP 插件包

本地监督器的带版本双宿主发布包。它把现有实现打包发布，而不是再新增一套规则引擎：

- **三类规则源**：`adapters/three-source-enforce.mjs`
- **4B 优先的流式优先级**：`adapters/semantic-stream-coordinator.mjs`
  + `src/semantic-rule-matcher.mjs`
- **确定性兜底**：只有在超时、模型报错、截止时间/预算耗尽或熔断器打开后，
  协调器才会调用 `checkDeterministic`；正常检查点仍走 4B 模型优先路径。
- **宿主强制执行钩子**：`adapters/production-enforce-core.mjs`、
  `adapters/pi-production-enforce.mjs`、`adapters/omp-production-enforce.mjs`
- **观察者扩展入口**：通过 `plugin/pi.mjs` 和 `plugin/omp.mjs` 接入
  `adapters/shadow-observer.mjs`

本包保持 `private: true` 并在本地构建；它不会初始化 Git，也不会发布到软件包仓库。

## 包结构

| 路径 | 用途 |
| --- | --- |
| `package.json` / `plugin-manifest.json` | 发布清单：名称、版本、宿主入口、能力、环境变量契约 |
| `plugin/pi.mjs`、`plugin/omp.mjs` | 官方扩展入口包装（`pi.extensions` / `omp.extensions`） |
| `plugin/index.mjs` | 供工具使用的清单加载导出 |
| `bin/supervisor-pi.mjs` | 版本锁定的 Pi CLI 强制执行包装器 |
| `bin/supervisor-omp.mjs` | 版本锁定的 OMP CLI 强制执行包装器 |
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
  `adapters/pi-cli-enforce-loader.mjs` 钩子。它锁定 Pi `1.9.0` 版本；
  可用 `SUPERVISOR_PI_PACKAGE_ROOT` 指向另一个 `1.9.0` 包根目录。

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
  `adapters/omp-production-enforce.mjs`。它锁定 OMP `19.7.0` 版本；
  当随附的 `.omp-19.7.0` 目录树不存在时，可用 `SUPERVISOR_OMP_PACKAGE_ROOT`
  指向另一个 `19.7.0` 包根目录。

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

# OMP
SUPERVISOR_OMP_ENFORCE_PROJECTS=D:/path/to/project
SUPERVISOR_OMP_PACKAGE_ROOT=D:/path/to/pi-coding-agent-19.7.0
SUPERVISOR_OMP_ENFORCE_LOG_PATH=D:/path/to/omp-production-enforce.jsonl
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
