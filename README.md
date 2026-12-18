# Supervisor Pi/OMP Plugin Package

Versioned dual-host release package for the local supervisor. It packages the
existing implementations instead of adding another rule engine:

- **Three-source rules**: `adapters/three-source-enforce.mjs`
- **4B-first streaming priority**: `adapters/semantic-stream-coordinator.mjs`
  + `src/semantic-rule-matcher.mjs`
- **Deterministic fallback**: `checkDeterministic` is invoked by the
  coordinator only after timeout, model error, deadline/budget exhaustion, or
  an open breaker; normal checkpoints stay on the 4B model-first path.
- **Host enforcement hooks**: `adapters/production-enforce-core.mjs`,
  `adapters/pi-production-enforce.mjs`, `adapters/omp-production-enforce.mjs`
- **Observer extension entry**: `adapters/shadow-observer.mjs` via
  `plugin/pi.mjs` and `plugin/omp.mjs`

The package stays `private: true` and is built locally; it does not initialize
Git or publish to a registry.

## Package layout

| Path | Purpose |
| --- | --- |
| `package.json` / `plugin-manifest.json` | Release manifest: name, version, host entries, capabilities, env contract |
| `plugin/pi.mjs`, `plugin/omp.mjs` | Official extension-entry wrappers (`pi.extensions` / `omp.extensions`) |
| `plugin/index.mjs` | Manifest loader export for tooling |
| `bin/supervisor-pi.mjs` | Version-locked Pi CLI enforce wrapper |
| `bin/supervisor-omp.mjs` | Version-locked OMP CLI enforce wrapper |
| `adapters/`, `src/` | Existing runtime implementation (single source of truth) |
| `build-plugin.mjs` | Builds `dist/supervisor-plugin/` with SHA-256 file manifest |
| `verify/plugin-package.test.mjs` | Narrow packaging and priority/fallback contract test |

## Host load entries

### Pi

- Observer/extension entry (official Pi extension module):
  ```sh
  pi -e ./plugin/pi.mjs
  ```
  Or reference `./plugin/pi.mjs` from project-local extension settings; do not
  edit the user's global Pi configuration as part of packaging.
- Production enforcement wrapper (4B-first + deterministic fallback):
  ```sh
  node ./bin/supervisor-pi.mjs [pi args...]
  ```
  The wrapper reuses `adapters/pi-cli-enforce-entry.mjs` and the in-memory
  `adapters/pi-cli-enforce-loader.mjs` hook. It is version-locked to Pi
  `1.9.0`; set `SUPERVISOR_PI_PACKAGE_ROOT` to point at another `1.9.0` package
  root.

### OMP

- Observer/extension entry (official OMP extension module):
  ```sh
  omp --no-extensions -e ./plugin/omp.mjs
  ```
  The package manifest also declares `omp.extensions: ["./plugin/omp.mjs"]`.
- Production enforcement wrapper:
  ```sh
  bun ./bin/supervisor-omp.mjs [omp args...]
  ```
  The wrapper reuses `adapters/omp-19.7.0-enforce-launcher.mjs` and
  `adapters/omp-production-enforce.mjs`. It is version-locked to OMP `19.7.0`;
  set `SUPERVISOR_OMP_PACKAGE_ROOT` to an alternate `19.7.0` package root when
  the vendored `.omp-19.7.0` tree is not present.

## Configuration

Enforcement is default-off. Enable only for an explicit project path (absolute
or matching the host's normalized cwd):

```sh
# Common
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

Optional observer configuration (same env names already used by the source
observer):

```sh
SUPERVISOR_SHADOW_LOG=D:/path/to/shadow.jsonl
SUPERVISOR_SHADOW_HOST_VERSION=supervisor-plugin
SUPERVISOR_OUTPUT_REVIEW_DISABLED=0
```

Optional BOM pilot mode: set `SUPERVISOR_ON_DEMAND_BOM_PILOT=1` with the host
project allowlist. The 4B model group remains the fixed
`group/drc-local-supervisor` singleton configured in `adapters/shadow-gateway.mjs`.

## Build and test

```sh
node build-plugin.mjs
npm test
```

`npm test` runs the plugin packaging checks and the core stream/filter tests via
the package scripts. Focused runs are available as `npm run test:plugin` and
`npm run test:core`. GitHub Actions runs `npm ci` and `npm test` on Node 22 for
pushes and pull requests.

`node build-plugin.mjs` writes a release directory to
`dist/supervisor-plugin/` (override with `--out <dir>`) containing the runtime
sources, host wrappers, spec/eval runtime data, generated `package.json`, and a
manifest with SHA-256 hashes for every packaged file. Dependencies are not
copied into the release directory; the generated `package.json` keeps the same
`dependencies` (`ajv`, `ajv-formats`, `canonicalize`) so the release can be
installed from an existing registry/cache with `npm install --omit=dev`, or run
directly from this checkout where `node_modules` already exists. The build is
deterministic: it uses no timestamps and does not delete unrelated files.

The packaging test validates manifest metadata, wrapper imports, built file
hashes, and invokes the shared coordinator with injected fake matchers to
assert that normal checkpoints call only the model-first path while timeout,
error, deadline, and breaker conditions enter `checkDeterministic`.
