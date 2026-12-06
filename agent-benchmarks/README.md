# 3-Arm Coding-Agent Benchmark Harness (`neomjs/benchmarks#2`)

Alongside the runtime UI latency benchmarks in `neomjs/benchmarks` (`Total Blocking Time`, `TVS`, `FPS`, heap usage), this directory provides a reproducible **3-arm coding-agent ablation harness** that measures how reliably and quickly a frontier coding agent authors and verifies a `100,000`-row virtualized data-grid application with a synchronized second-window detail view.

---

## 1. The Three Experimental Arms

All three arms receive the **exact same task specification** ([`tasks/grid-100k-multi-window/PROMPT.md`](./tasks/grid-100k-multi-window/PROMPT.md)), the **exact same deterministic 100,000-row dataset generator** ([`tasks/grid-100k-multi-window/data/generateRows.mjs`](./tasks/grid-100k-multi-window/data/generateRows.mjs)), the **exact same "Verify in the running app before you call a change done" discipline**, and are graded by the **exact same arm-agnostic Playwright verification suite** ([`tasks/grid-100k-multi-window/verify.spec.mjs`](./tasks/grid-100k-multi-window/verify.spec.mjs)):

| Arm | Directory | Stack | Docs / Skills Surface | MCP Servers (`mcpServers` in `ARM_DECLARATIONS`) | Purpose in Ablation |
|---|---|---|---|---|---|
| **Arm A** | [`arms/arm-a-react-ag-grid-mcp`](./arms/arm-a-react-ag-grid-mcp) | React `19.1.1` + `ag-grid-community@36.2.0` + `ag-grid-react@36.2.0` (Vite `7.1.2`) | AG Grid MCP docs & examples | `ag-mcp` (`npx -y ag-mcp`) | Baseline for mainstream React + AG Grid training priors + official vendor documentation MCP |
| **Arm B** | [`arms/arm-b-neo-kb-only`](./arms/arm-b-neo-kb-only) | `neo.mjs@14.1.0` (`useAiClient: false`) | `.agents/skills/neo-app-authoring` (`neo-agent-skills@2.18.1`) + `node_modules/neo.mjs/{learn,examples,src}` + `https://neomjs.com/llms.txt` | None (`mcpServers: {}`) | Isolates Neo.mjs engine authoring with static documentation and skills only (no live runtime MCP bridge) |
| **Arm C** | [`arms/arm-c-neo-kb-neural-link`](./arms/arm-c-neo-kb-neural-link) | `neo.mjs@14.1.0` (`useAiClient: "development"`) | Same static docs & skills as Arm B (`neo-app-authoring` + `neural-link` skill) | `neural-link` (`npx -y neo-neural-link`) | Isolates the verification-loop and token reduction gained by adding live multi-window runtime inspection via the Neural Link (`npx neo-app` default) |

Each arm is declared once, in `ARM_DECLARATIONS` of [`runner/runAgentBenchmark.mjs`](./runner/runAgentBenchmark.mjs): its task, MCP servers, dev-server port and start script, Neural Link bridge, and transcript flag. Every arm-specific behaviour of the runner derives from that entry, and so does the harness MCP configuration: staging generates `.mcp.json` (Claude Code), `.codex/config.toml` (Codex CLI) and `.gemini/settings.json` (Gemini CLI) from the declared servers, so no arm folder commits them. A task's prompt and acceptance suite are declared once in `TASK_DECLARATIONS`. Adding an arm is one `ARM_DECLARATIONS` entry plus its starter workspace folder.

---

## 2. Directory Layout

```text
agent-benchmarks/
├── README.md
├── playwright.config.mjs
├── agent-benchmark-harness.spec.mjs
├── tasks/
│   └── grid-100k-multi-window/
│       ├── PROMPT.md
│       ├── data/
│       │   └── generateRows.mjs
│       └── verify.spec.mjs
├── arms/
│   ├── arm-a-react-ag-grid-mcp/
│   ├── arm-b-neo-kb-only/
│   └── arm-c-neo-kb-neural-link/
├── runner/
│   └── runAgentBenchmark.mjs
└── results/
```

---

## 3. Running Verification & Collecting Telemetry

### Run Arms End-to-End in Isolated Clean-Room Staging
`runAgentBenchmark.mjs` stages each arm into a clean temporary directory (`os.tmpdir()`), strips host `NEO_*` / `AGY_*` / `CLAUDECODE` environment variables, allocates collision-free dev-server and Neural Link ports (`18081+` so host bridges on `8081` are never touched), captures live `stream-json` transcripts and agent `--verify-arm` runs (`<arm>-verify-runs.jsonl`), tears down background child processes and port listeners, and writes JSON + Markdown comparison reports. Pass `--post-exit-verify` to run an optional post-exit workspace check across every arm (`<arm>-post-exit-verify.jsonl` / `postExitVerification`), kept strictly separate from `<arm>-verify-runs.jsonl` so agent `pass`, `verificationFailures`, and `timeToGreenMs` telemetry is never contaminated.

**Repeated runs.** `--runs N` runs each selected arm N times, every run in fresh staging and its own `<out-dir>/<arm>/run-<k>/` directory, with a `manifest.json` beside the transcript. The manifest holds the harness and its version, the requested model and the model the transcript reports, the Engine and `neo-agent-skills` pins, pass and run outcome, wall time, time to green, tokens, and the turns and cost a harness reports (Claude Code's `result` line; `null` where a harness reports none). `node scripts/generate-agent-benchmark-summary.mjs <out-dir> [--json <export-file>]` folds the manifests into one table per task: runs, passes, and the median and range of tokens, cost, wall time and turns per arm and model. A failed run counts toward its cell and is never dropped. A model that has not run yet is declared by a `pending.json` in its results directory (`harness`, `model`, `reason`, `since`), and the summary lists it as pending. `npm run agent-benchmark:summary` regenerates the published export, `agent-benchmarks/results/summary.json`, from `agent-benchmarks/results`; the same results always yield the same bytes.

> **Isolation Boundary:** Temporary staging isolates the starter workspace files, allocated ports, and `NEO_*` / `AGY_*` / `CLAUDECODE` environment variables (and `--setting-sources project,local` excludes user-scope `~/.claude` settings and `CLAUDE.md`), **not** the host OS or invoking user account. Because `--permission-mode bypassPermissions` (and Codex `--dangerously-bypass-approvals-and-sandbox`) executes as the invoking user with `HOME` and remaining environment variables intact, run `--run-arm` / `--run-all` inside a disposable VM or container.

```bash
# Run a single arm end-to-end in clean-room staging
node ./agent-benchmarks/runner/runAgentBenchmark.mjs \
  --run-arm arm-c-neo-kb-neural-link \
  --model claude-sonnet-4-6 \
  --out-dir ./agent-benchmarks/results

# Run all 3 arms sequentially on Gemini CLI (with container sandbox)
node ./agent-benchmarks/runner/runAgentBenchmark.mjs \
  --run-all \
  --post-exit-verify \
  --harness gemini \
  --sandbox \
  --out-dir ./agent-benchmarks/results

# Run all 3 arms sequentially on Claude Code with optional uniform post-exit verification
node ./agent-benchmarks/runner/runAgentBenchmark.mjs \
  --run-all \
  --post-exit-verify \
  --model claude-sonnet-4-6 \
  --out-dir ./agent-benchmarks/results

# Run all 3 arms sequentially on Codex CLI inside a disposable Linux container
# Prerequisite inside the disposable container (e.g. mcr.microsoft.com/playwright:v1.62.1-noble):
#   npm install -g @openai/codex
#   printenv OPENAI_API_KEY | codex login --with-api-key   # or: codex login --device-auth
# Non-model MCP discovery preflight (verifies A=['ag-mcp'], B=[], C=['neural-link'] + staged NEO_NL_PORT):
node ./agent-benchmarks/runner/runAgentBenchmark.mjs \
  --preflight-codex \
  --no-install

# Full 3-arm Codex run (automatically runs verifyCodexMcpPreflight before each arm's codex exec):
node ./agent-benchmarks/runner/runAgentBenchmark.mjs \
  --run-all \
  --post-exit-verify \
  --harness codex \
  --out-dir ./agent-benchmarks/results
```

For `--harness codex`, `stageArmWorkspace` prepares a credential-free isolated `CODEX_HOME` inside the temporary stage root (ignoring outer user `config.toml` MCP servers, keeping host `~/.codex` untouched, and marking the staged arm path `trust_level = "trusted"`), verifies `codex mcp list --json` against each arm's exact launch descriptors (`command`, `args`, and Arm C `NEO_NL_PORT`) before touching `--out-dir` or staging `auth.json` (which is copied only for authenticated Codex runs and scrubbed on exit even with `--keep-stage`), and rejects unverified `--cmd` overrides from comparable Codex results. Bootstrap exits before the first started or completed agent event record `runOutcome: "launch_failure"` (`LAUNCH_FAILURE`, with credentials scrubbed from both transcripts and reports), while runs interrupted after an agent item starts record `task_failed` (`FAIL`).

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
