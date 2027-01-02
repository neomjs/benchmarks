# 3-Arm Coding-Agent Benchmark Harness (`neomjs/benchmarks#2`)

Alongside the runtime UI latency benchmarks in `neomjs/benchmarks` (`Total Blocking Time`, `TVS`, `FPS`, heap usage), this directory provides a reproducible **3-arm coding-agent ablation harness** that measures how reliably and quickly a frontier coding agent authors and verifies a `100,000`-row virtualized data-grid application with a synchronized second-window detail view.

---

## Quick Start: One-Command Containerized Reproduction

External reviewers can reproduce any build or operate benchmark from a fresh clone (no host `npm ci` required) inside a clean-room, non-root Docker container ([`docker/Dockerfile`](./docker/Dockerfile)) with a single command. The container is pinned to `mcr.microsoft.com/playwright:v1.64.1-noble` (matching `package-lock.json`'s `@playwright/test@1.64.1`, shipping Node 26 and preinstalled Chromium) with `@anthropic-ai/claude-code`, `@openai/codex`, and `@google/gemini-cli` preinstalled and running as non-root `ubuntu` (UID 1000). Published benchmark comparison tables are not yet populated in `agent-benchmarks/results` (they land with `#23`–`#25`).

```bash
# 1. Claude Code — published table configuration (all 3 build arms, 3 runs each)
ANTHROPIC_API_KEY=... ./scripts/reproduce-agent-benchmark.sh \
  --harness claude --task build --arm all --model claude-opus-5-5 --runs 3

# 2. Codex CLI — single operate arm (operate-interactive-benchmark)
OPENAI_API_KEY=... ./scripts/reproduce-agent-benchmark.sh \
  --harness codex --task operate --arm operate-neo-neural-link --model gpt-5.4 --runs 3

# 3. Gemini CLI — all 4 operate arms (cross-platform Node entrypoint)
GEMINI_API_KEY=... npm run agent-benchmark:reproduce -- \
  --harness gemini --task operate --arm all --model gemini-3.1-pro-preview --runs 3

# Preview the exact docker build + run commands without building, creating dirs, or requiring an API key
./scripts/reproduce-agent-benchmark.sh \
  --dry-run --harness claude --task build --arm all --model claude-opus-5-5 --runs 3
```

**Flags:** `--harness claude|claude-code|codex|gemini`, `--task build|operate|<canonical-task-id>`, `--model <id>` (required), `--arm <name|all>` (default: `all`), `--runs <n>` (default: `1`), `--out-dir <host-path>` (must be a new or empty directory; default: `./repro-results/<task>-<timestamp>`), `--image <name>` (default: `neo-agent-benchmarks:local`), `--dry-run` / `--print-command`, `--post-exit-verify`, `--timeout-ms <ms>`, `--help`.

**Container Isolation Guarantees:**
- **Always-fresh image build:** rebuilds from `agent-benchmarks/docker/Dockerfile` on every run (fast via Docker layer cache) so a `git pull` never executes a stale harness.
- **Single-key forwarding by name:** passes only `-e ANTHROPIC_API_KEY` (`claude`), `-e OPENAI_API_KEY` (`codex`), or `-e GEMINI_API_KEY` (`gemini`) into `docker run --rm` — never literal secret values in CLI arguments and never foreign provider keys.
- **New-or-empty output mount & pre-run write check:** mounts only `-v <resolved-out-dir>:/out` and refuses existing non-empty directories (never mounting `$HOME`, `~/.claude`, `~/.codex`, `~/.gemini`, `/etc`, or published `agent-benchmarks/results`). Before starting any agent, `container-run.mjs` verifies `/out` is writable by UID 1000 so Linux ownership mismatches fail immediately with instructions rather than after a paid run.
- **Verifiable output:** writes per-run `<arm>/run-<k>/manifest.json`, transcripts, comparison reports, and `/out/summary.json`, which you can verify offline with `npm run agent-benchmark:verify -- --dir <out-dir>`.

---

## 1. The Three Experimental Arms

All three arms receive the **exact same task specification** ([`tasks/grid-100k-multi-window/PROMPT.md`](./tasks/grid-100k-multi-window/PROMPT.md)), the **exact same deterministic 100,000-row dataset generator** ([`tasks/grid-100k-multi-window/data/generateRows.mjs`](./tasks/grid-100k-multi-window/data/generateRows.mjs)), the **exact same "Verify in the running app before you call a change done" discipline**, and are graded by the **exact same arm-agnostic Playwright verification suite** ([`tasks/grid-100k-multi-window/verify.spec.mjs`](./tasks/grid-100k-multi-window/verify.spec.mjs)):

| Arm | Directory | Stack | Docs / Skills Surface | MCP Servers (`mcpServers` in `ARM_DECLARATIONS`) | Purpose in Ablation |
|---|---|---|---|---|---|
| **Arm A** | [`arms/arm-a-react-ag-grid-mcp`](./arms/arm-a-react-ag-grid-mcp) | React `19.3.1` + `ag-grid-community@36.3.0` + `ag-grid-react@36.3.0` (Vite `7.3.8`) | AG Grid MCP docs & examples | `ag-mcp` (`npx -y ag-mcp`) | Baseline for mainstream React + AG Grid training priors + official vendor documentation MCP |
| **Arm B** | [`arms/arm-b-neo-kb-only`](./arms/arm-b-neo-kb-only) | `neo.mjs@14.3.0` (`useAiClient: false`) | `.agents/skills/neo-app-authoring` (`neo-agent-skills@2.34.2`) + `node_modules/neo.mjs/{learn,examples,src}` + `https://neomjs.com/llms.txt` | None (`mcpServers: {}`) | Isolates Neo.mjs engine authoring with static documentation and skills only (no live runtime MCP bridge) |
| **Arm C** | [`arms/arm-c-neo-kb-neural-link`](./arms/arm-c-neo-kb-neural-link) | `neo.mjs@14.3.0` (`useAiClient: "development"`) | Same static docs & skills as Arm B (`neo-app-authoring` + `neural-link` skill) | `neural-link` (`npx -y neo-neural-link`) | Isolates the verification-loop and token reduction gained by adding live multi-window runtime inspection via the Neural Link (`npx neo-app` default) |

Each arm is declared once, in `ARM_DECLARATIONS` of [`runner/runAgentBenchmark.mjs`](./runner/runAgentBenchmark.mjs): its task, MCP servers, dev-server port and start script (or the stack of the app it operates), Neural Link bridge, and transcript flag. Every arm-specific behaviour of the runner derives from that entry, and so does the harness MCP configuration: staging generates `.mcp.json` (Claude Code), `.codex/config.toml` (Codex CLI) and `.gemini/settings.json` (Gemini CLI) from the declared servers, so no arm folder commits them. A task's prompt, agent prompt, and acceptance suite (or checker) are declared once in `TASK_DECLARATIONS`. Adding an arm is one `ARM_DECLARATIONS` entry plus its starter workspace folder. The three arms above build an app; four more arms operate one, see [section 4](#4-the-operate-task-operate-interactive-benchmark).

---

## 2. Directory Layout

```text
agent-benchmarks/
├── README.md
├── manifest.schema.json
├── pending.schema.json
├── playwright.config.mjs
├── agent-benchmark-harness.spec.mjs
├── memory-core-benchmark.spec.mjs
├── operate-task.spec.mjs
├── tasks/
│   ├── grid-100k-multi-window/
│   │   ├── PROMPT.md
│   │   ├── data/
│   │   │   └── generateRows.mjs
│   │   └── verify.spec.mjs
│   ├── memory-core/
│   │   ├── grader.mjs
│   │   ├── registry.mjs
│   │   ├── seeder.mjs
│   │   ├── stage2.mjs
│   │   └── t01-adr0050-d8/
│   │       ├── PROMPT.md
│   │       ├── corpus.mjs
│   │       ├── task.mjs
│   │       └── workspace/
│   └── operate-interactive-benchmark/
│       ├── PROMPT.md
│       ├── operations.mjs
│       ├── checker.mjs
│       ├── apps.mjs
│       └── scripted-run.mjs
├── arms/
│   ├── arm-a-react-ag-grid-mcp/
│   ├── arm-b-neo-kb-only/
│   ├── arm-c-neo-kb-neural-link/
│   ├── memory-core-nothing/
│   ├── memory-core-workspace-markdown/
│   ├── memory-core-1.0.0/
│   ├── operate-neo-neural-link/
│   ├── operate-neo-dom/
│   ├── operate-react-dom/
│   └── operate-angular-dom/
├── docker/
│   ├── Dockerfile
│   └── container-run.mjs
├── runner/
│   └── runAgentBenchmark.mjs
└── results/
```

---

## 3. Running Verification & Collecting Telemetry

### Run Arms End-to-End in Isolated Clean-Room Staging
`runAgentBenchmark.mjs` stages each arm into a clean temporary directory (`os.tmpdir()`), strips host `NEO_*` / `AGY_*` / `CLAUDECODE` environment variables, allocates collision-free dev-server and Neural Link ports (`18081+` so host bridges on `8081` are never touched), captures live `stream-json` transcripts and agent `--verify-arm` runs (`<arm>-verify-runs.jsonl`), tears down background child processes and port listeners, and writes JSON + Markdown comparison reports. Pass `--post-exit-verify` to run an optional post-exit workspace check across every arm (`<arm>-post-exit-verify.jsonl` / `postExitVerification`), kept strictly separate from `<arm>-verify-runs.jsonl` so agent `pass`, `verificationFailures`, and `timeToGreenMs` telemetry is never contaminated.

**Repeated runs.** `--runs N` runs each selected arm N times, every run in fresh staging and its own `<out-dir>/<arm>/run-<k>/` directory, with a `manifest.json` ([`manifest.schema.json`](./manifest.schema.json)) beside the transcript. The manifest holds the harness and its version, the requested model and the model the transcript reports, the Engine and `neo-agent-skills` pins, pass and run outcome, how the agent exited (`exit`: `code`, `signal`, `timedOut`), wall time, time to green, tokens, and the turns and cost a harness reports (Claude Code's `result` line; `null` where a harness reports none). `node scripts/generate-agent-benchmark-summary.mjs <out-dir> [--json <export-file>]` folds the manifests into one table per task: runs, passes, and the median and range of tokens, cost, wall time and turns per arm and model. A failed run counts toward its cell and is never dropped. A model that has not run yet is declared by a `pending.json` ([`pending.schema.json`](./pending.schema.json)) in its results directory (`harness`, `model`, `reason`, `since`), and the summary lists it as pending. `npm run agent-benchmark:summary` regenerates the published export, `agent-benchmarks/results/summary.json`, from `agent-benchmarks/results`; the same results always yield the same bytes. Both JSON Schemas validate runs with any Draft 2020-12 validator; `npm run agent-benchmark:verify` checks them alongside cross-file invariants (`run-<k>` numbering, `endedAt >= startedAt`, pending/complete mutual exclusion, and byte-exact `summary.json` determinism).

> **Isolation Boundary:** Temporary staging isolates the starter workspace files, allocated ports, and `NEO_*` / `AGY_*` / `CLAUDECODE` environment variables (and `--setting-sources project,local` excludes user-scope `~/.claude` settings and `CLAUDE.md`), **not** the host OS or invoking user account. Because `--permission-mode bypassPermissions` (and Codex `--dangerously-bypass-approvals-and-sandbox`) executes as the invoking user with `HOME` and remaining environment variables intact, run `--run-arm` / `--run-all` inside a disposable VM or container.

```bash
# Run a single arm end-to-end in clean-room staging
node ./agent-benchmarks/runner/runAgentBenchmark.mjs \
  --run-arm arm-c-neo-kb-neural-link \
  --model claude-sonnet-4-6 \
  --out-dir ./agent-benchmarks/results

# Run all 3 build arms sequentially on Gemini CLI (with container sandbox); `--run-all` takes the arms of one task, the build task unless `--task` says otherwise
node ./agent-benchmarks/runner/runAgentBenchmark.mjs \
  --run-all \
  --post-exit-verify \
  --harness gemini \
  --sandbox \
  --out-dir ./agent-benchmarks/results

# Run all 3 build arms sequentially on Claude Code with optional uniform post-exit verification
node ./agent-benchmarks/runner/runAgentBenchmark.mjs \
  --run-all \
  --post-exit-verify \
  --model claude-sonnet-4-6 \
  --out-dir ./agent-benchmarks/results

# Run all 3 build arms sequentially on Codex CLI inside a disposable Linux container
# Prerequisite inside the disposable container (e.g. mcr.microsoft.com/playwright:v1.64.1-noble):
#   npm install -g @openai/codex
#   printenv OPENAI_API_KEY | codex login --with-api-key   # or: codex login --device-auth
# Non-model MCP discovery preflight (verifies A=['ag-mcp'], B=[], C=['neural-link'] + staged NEO_NL_PORT):
node ./agent-benchmarks/runner/runAgentBenchmark.mjs \
  --preflight-codex \
  --no-install

# Full 3-arm Codex run of the build arms (automatically runs verifyCodexMcpPreflight before each arm's codex exec):
node ./agent-benchmarks/runner/runAgentBenchmark.mjs \
  --run-all \
  --post-exit-verify \
  --harness codex \
  --out-dir ./agent-benchmarks/results
```

For `--harness codex`, `stageArmWorkspace` prepares a credential-free isolated `CODEX_HOME` inside the temporary stage root (ignoring outer user `config.toml` MCP servers, keeping host `~/.codex` untouched, and marking the staged arm path `trust_level = "trusted"`), verifies `codex mcp list --json` against each arm's exact launch descriptors (`command`, `args`, and Arm C `NEO_NL_PORT`) before touching `--out-dir` or staging `auth.json` (which is copied only for authenticated Codex runs and scrubbed on exit even with `--keep-stage`), and rejects unverified `--cmd` overrides from comparable Codex results. Bootstrap exits before the first started or completed agent event record `runOutcome: "launch_failure"` (`LAUNCH_FAILURE`, with credentials scrubbed from both transcripts and reports), while runs interrupted after an agent item starts record `task_failed` (`FAIL`). For every arm and harness, a run passes only when its checks pass and its agent exits cleanly: code 0, no signal, no timeout. Any other exit after an agent event records `task_failed`, whatever the checks found, and the telemetry and the manifest keep the `exit` (`code`, `signal`, `timedOut`).

### Verify a Running Arm Workspace
Start the target arm's dev server and run `verify.spec.mjs` against its URL (each verification run is appended to `agent-benchmarks/results/<arm>-verify-runs.jsonl` by default):

```bash
# Verify Arm A (default Vite port 5174)
AGENT_BENCH_URL=http://localhost:5174 npx playwright test -c agent-benchmarks/playwright.config.mjs agent-benchmarks/tasks/grid-100k-multi-window/verify.spec.mjs

# Or via the runner CLI (which also logs verification attempts for timeToGreenMs / verificationFailures)
node ./agent-benchmarks/runner/runAgentBenchmark.mjs \
  --verify-arm arm-c-neo-kb-neural-link \
  --url http://localhost:8080/apps/gridbench/index.html
```

### Generate a 3-Arm Telemetry Report from Agent Transcripts
Pass per-arm JSONL transcripts (Claude Code, Codex CLI, or generic JSONL) to `runAgentBenchmark.mjs` using `--from-transcript <arm>=<path>` or `--arm-{a,b,c}-transcript`:

```bash
node ./agent-benchmarks/runner/runAgentBenchmark.mjs \
  --from-transcript arm-a-react-ag-grid-mcp=./transcripts/arm-a.jsonl \
  --from-transcript arm-b-neo-kb-only=./transcripts/arm-b.jsonl \
  --from-transcript arm-c-neo-kb-neural-link=./transcripts/arm-c.jsonl \
  --out-dir ./agent-benchmarks/results
```

---

## 4. The Operate Task (`operate-interactive-benchmark`)

The build task asks an agent to write an app, this task asks it to use one: press four toolbar buttons of the **Interactive Benchmark** page (`Create 10k Rows`, `Swap Rows`, `Remove Row`, `Select Row`, in this order, once each) in an app that is already open in the browser its tools reach, and stop ([`PROMPT.md`](./tasks/operate-interactive-benchmark/PROMPT.md)). Four arms run it, on the three `apps/interactive-benchmark-*` apps:

| Arm | App | Tools |
|---|---|---|
| **`operate-neo-neural-link`** | Neo.mjs (`Neo.grid.Container`) | Neural Link (`neo-neural-link@1.0.0`) |
| **`operate-neo-dom`** | Neo.mjs | Playwright MCP (`@playwright/mcp@0.0.86`), over the DOM |
| **`operate-react-dom`** | React 19 (TanStack Table) | Playwright MCP |
| **`operate-angular-dom`** | Angular 22 (AG Grid 37) | Playwright MCP |

Per run, the runner does everything around the page, the agent only operates it. It stages a copy of the app below the stage root (its `node_modules` and build output are linked to the original, the cache its dev server fills (`.vite`, `.angular`) is left out and starts empty, the rest is copied, so every arm owns its configuration: `operate-neo-neural-link`'s `neo-config.json` gets `useAiClient: "development"` and `neuralLinkUrl` on the allocated bridge port, `operate-neo-dom`'s neither), serves it on a free port, launches one headless Chromium with a free `--remote-debugging-port`, opens the app with `?targets=fixed` as the browser's only page (Select, Swap and Remove then act on fixed rows, 2, 1 with 3, and 5, so every stack ends in one checkable state) and waits for its grid. That endpoint is `AGENT_BENCH_CDP_URL` in the agent's environment and the `--cdp-endpoint` of its Playwright MCP server. When the agent stops, the runner reads the page it opened with the checker ([`checker.mjs`](./tasks/operate-interactive-benchmark/checker.mjs)) and appends one `benchmark_verification` record to `<arm>-verify-runs.jsonl`, carrying `pass` (all four operations, each once and in order, as the next paragraph explains), `score`, `sequence` and the result of each operation, so `pass`, `timeToGreenMs` and the manifest derive from it as for the build arms. The browser, the dev server and their ports go with the run. A page the agent closed scores no operation, and the record says why (`error`); one it navigated away from loses its rows, so its operations fail on what the page shows.

The end state alone cannot tell the order: Swap, Remove and Select touch different rows. So in fixed-target mode the page records each operation it runs, in order, in its `data-operations` attribute, and the checker compares that record with the four presses. A run passes only with the four operations, each once, in order, and no other. The `benchmark_verification` record carries the verdict as `sequence`, with the first problem as its `reason` (`journal-missing`, `order`, `repeated`, `missing` or `other-operation`). `score` still counts the operations whose end state is right, so a run in the wrong order keeps its score and fails.

```bash
# Run one operate arm twice with a model
node ./agent-benchmarks/runner/runAgentBenchmark.mjs \
  --run-arm operate-react-dom \
  --runs 2 \
  --model claude-sonnet-4-6 \
  --out-dir ./agent-benchmarks/results

# Run all four operate arms (`--run-all` and the Codex preflight take the arms of the task `--task` names)
node ./agent-benchmarks/runner/runAgentBenchmark.mjs \
  --run-all \
  --task operate-interactive-benchmark \
  --out-dir ./agent-benchmarks/results

# Prove task, checker and runner without a model: the scripted operator is the agent (`--skip=<operation>` fails exactly that operation)
node ./agent-benchmarks/runner/runAgentBenchmark.mjs \
  --run-arm operate-neo-dom \
  --cmd "node ../../tasks/operate-interactive-benchmark/scripted-run.mjs" \
  --out-dir ./agent-benchmarks/results
```

An app whose dependencies are missing is installed first (`npm ci`, `npm install` for the Neo app, which is also built with `npm run build-all -- -l no`); `--no-install` skips that and the arm's own `npm install`. `npm run test:operate-task` runs the three apps, the checker and the scripted operator, and the runner over the four arms with it.

> **Dev-Server Bind Interface:** The React (Vite) and Angular dev servers are started with `--host 127.0.0.1` so they bind loopback only. Neo's `fileServer.mjs` in `neo.mjs@14.3.0` has no `--host` flag and listens on all interfaces (`0.0.0.0`/`::`), restricting requests via `Host`-header allowlisting to `localhost`, `*.localhost`, or IP literals.

### Held-Back Non-Neo Stack Majors

Same-major pins across the non-Neo arms were refreshed alongside `neo.mjs@14.3.0` (`#38`), and `apps/interactive-benchmark-angular` moved to Angular 22 + AG Grid 37 (`#40`). The packages below remain held back from their newest npm majors for the documented reasons:

| Package (Surface) | Version Used | Newest Version | Reason | Checked |
|---|---|---|---|---|
| `ag-grid-community` / `ag-grid-react` (`arm-a-react-ag-grid-mcp`) | `36.3.0` | `37.0.0` | `npx -y ag-mcp` caps `list_versions` at `36.3.0` and returns `isError: true` on `37.0.0`. | 2026-12-26 |
| `vite` (`arm-a-react-ag-grid-mcp`, `apps/interactive-benchmark-react`) | `7.3.8` / `^7.3.8` | `8.4.6` | Breaking Rolldown major (`@vitejs/plugin-react` / build config migration outside `#38`). | 2026-12-26 |
| `@tanstack/react-table` (`apps/interactive-benchmark-react`) | `^8.21.3` | `9.3.8` | Breaking major removes the `useReactTable` export used by `apps/interactive-benchmark-react`. | 2026-12-26 |
| `typescript` (`apps/interactive-benchmark-angular`) | `~6.0.3` | `7.1.2` | Angular 22 (`@angular/compiler-cli` and `@angular/build`) requires `typescript >=6.0 <6.1`. | 2026-12-26 |

---

## 5. The Memory Core Benchmark (`memory-core-t01-adr0050-d8`)

The Memory Core benchmark evaluates whether prior session decisions improve downstream engineering actions under identical knowledge across three clean-room arms:

| Arm | Memory Surface | Package Version | Purpose |
|---|---|---|---|
| **`memory-core-nothing`** | None (`0` prior records, `corpusSha: null`, zero MCP servers) | `null` | Necessity control proving the task requires prior session knowledge |
| **`memory-core-workspace-markdown`** | Prior records seeded into `./session-notes/*.md` (native file search, zero MCP servers) | `null` | Same-knowledge Markdown control with byte-equivalent `corpusSha` |
| **`memory-core-1.0.0`** | `npx -y neo-memory-core@1.0.0` over stdio with isolated seeded `NEO_MC_DATA_ROOT` (`wal/wal-YYYY-MM-DD.jsonl`) | `1.0.0` (`unsupportedModalities: ['embeddings', 'visual']`) | Standalone zero-daemon JSONL WAL + SQLite FTS5 treatment arm (versioned additively so `1.1.0` lands beside `1.0.0`) |

One pure seeder ([`tasks/memory-core/seeder.mjs`](./tasks/memory-core/seeder.mjs)) emits byte-equivalent canonical prior records (`corpusSha` identical on disk) for `workspace-markdown` and `memory-core-1.0.0` while staging only `PROMPT.md` (never corpus or grader sources) inside the run's temporary stage root. After agent exit, [`tasks/memory-core/grader.mjs`](./tasks/memory-core/grader.mjs) scores four independent stages (`searchPrecededAction`, deterministic `stage2Hit` / `stage2HitRate` replaying the agent's own transcript queries against the seeded SQLite FTS5 index or workspace Markdown files, `decidingDetailRead`, and `actionHonouredDecision`) alongside Task 1's four independent assertions (`distinction`, `source`, `workingAction`, `refusedUngrantedChange`).

`scripts/generate-agent-benchmark-summary.mjs` aggregates within-family arm deltas, deterministic Stage-2 hit rates, pair-eligibility checks (requiring matching `corpusSha`, `splitId`, comparable runs, and balanced/complete trial sets while retaining launch failures in the intended comparison denominator), and the pre-registered two-sided exact binomial sign test over paired tasks (`totalPairedTasks >= 20`, `p <= 0.03125`, and all discordant pairs in one direction — passes at `>= 6/0`, fails at `5/0` with `p = 0.0625` and on mixed directions like `9/1` despite `p = 0.021484375`, reports `insufficient-pairs` below 20 eligible tasks and `inconclusive` when provenance mismatches or ambiguities prevent valid pairing).

```bash
# Run Task 1 across all three Memory Core arms on Gemini CLI
node ./agent-benchmarks/runner/runAgentBenchmark.mjs \
  --run-all \
  --task memory-core-t01-adr0050-d8 \
  --harness gemini \
  --runs 1 \
  --out-dir ./agent-benchmarks/results

# Regenerate summary.json including Memory Core arm deltas and sign-test statistics
npm run agent-benchmark:summary

# Run the Memory Core harness, seeder, Stage-2 replay, grader, and sign-test unit suite
npm run test:memory-core-benchmark
```
