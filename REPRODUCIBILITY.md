# Reproducing the Benchmarks

This guide provides the steps required to clone the repository, install dependencies, and run the benchmark tests on your own machine.

## 1. Prerequisites

-   **Node.js**: Version `24.0.0` or later is required (`neo.mjs@14.0.0` engine minimum).
-   **Git**: Required to clone the repository.
-   **Operating System**: The tests are designed to be run on macOS, Linux, or Windows.

## 2. Installation

First, clone the repository, install the root harness dependencies, and install the Playwright browsers configured in `playwright.config.mjs` (`chromium`, `firefox`, and `webkit`):

```bash
git clone https://github.com/neomjs/benchmarks.git
cd benchmarks
npm install
npx playwright install
```

*(If you only plan to run Chromium-scoped suites via `--projects=chromium-prod` or `--projects=chromium-dev,chromium-prod`, `npx playwright install chromium` suffices.)*

Next, run the setup script (`node:fs`-only, zero external pre-install imports) to install all nested app dependencies, build the applications, and stamp `resources/engine-provenance.json` after each Neo build succeeds:

```bash
npm run setup
```

To install and build only the Neo.mjs benchmark apps, or overlay a local `neomjs/neo` checkout when benchmarking an unmerged Engine branch (re-running without `--engine-path` automatically removes the overlay and restores the published engine pinned by the apps):

```bash
node scripts/setup.mjs --neo-only
node scripts/setup.mjs --neo-only --engine-path=../neo
# Switch cleanly back from a local overlay to the published version:
node scripts/setup.mjs --neo-only
```

## 3. Running the Benchmarks

The benchmarks should be executed using the npm scripts defined in `package.json`.

By default, each benchmark suite is run 5 times to gather multiple samples. You can override this by passing a `--runs` flag after the npm command.

### Examples

**Run the full benchmark suite for all frameworks (5 runs each):**
```bash
npm run benchmark:accurate:all
```

> **Note:** Running `benchmark:accurate:all` can take multiple hours to complete. For local development and testing, it is recommended to use more targeted benchmark scripts (e.g., `npm run benchmark:accurate:neo`).

**Run all benchmark suites for Neo.mjs:**
```bash
npm run benchmark:accurate:neo
```

**Run A/B worker-topology comparisons for Neo.mjs (`useVdomWorker: true` vs `useVdomWorker: false`, isolated under `test-results-data/neo-vdom-worker` and `test-results-data/neo-app-worker`, with optional `AB/BA` interleaving, custom bucket names, and CDP Main-thread CPU throttling):**
```bash
npm run benchmark:accurate:neo -- --interleave-vdom-worker --projects=chromium-prod --runs=5
npm run benchmark:accurate:neo -- --vdom-worker=true --projects=chromium-prod --runs=5
npm run benchmark:accurate:neo -- --vdom-worker=false --projects=chromium-prod --runs=5
npm run benchmark:accurate:neo -- --interleave-vdom-worker --cpu-throttle=4 --bucket-suffix=-cpu4x --projects=chromium-prod --runs=5
```
> **Note on `--cpu-throttle=<N>` (`NEO_CPU_THROTTLE`):** Chromium's CDP `Emulation.setCPUThrottlingRate` applies only to `page` targets (Main renderer thread) and returns `-32000 ("Operation is only supported for pages, not workers")` on Dedicated/Shared Workers. Use it specifically to stress Main-thread contention (`DomApiRenderer` delta application + message relay) rather than Worker-thread CPU scaling.

**Run only the "scrolling" suite for Angular for a single run:**
```bash
npm run benchmark:accurate:angular-scrolling -- --runs=1
```

**Run the "big-data" tests for React (defaults to 5 runs):**
```bash
npm run benchmark:accurate:react-big-data
```

### Paired Neo and AG Grid big-data comparison

After setup, run the two production arms on the same machine with no other benchmarks running:

```bash
node scripts/run-paired-big-data.mjs
```

The runner defaults to five pairs and alternates Neo → AG Grid, then AG Grid → Neo. It uses Chromium production, one worker, zero retries, and 1× CPU throttle. Neo uses the installed published package and the test checks `useVdomWorker: false` plus the absence of a registered VDom worker. Use `--pairs=1` for a smoke run.

Each invocation prints a fresh directory under `test-results/paired-big-data-*`. It contains the raw Playwright JSON and logs for both arms, a `receipt.json` with run order, test outcomes, numeric samples, versions and host load, and the three Markdown reports. A run with failed or incomplete tests retains its receipt and raw files and exits nonzero before publishing reports into that directory. Keep the receipt beside its generated combined report so the link resolves.

Regenerate the combined report directly from a saved receipt, without running the browser or reconstructing `benchmark-system-info.json`:

```bash
npm run benchmark:generate-report:big-data-combined -- --receipt=reports/big-data-2026-12-06.json
```

### Grid ownership baseline

Run the published baseline on Chromium production with one worker and no throttling. Use distinct result buckets for the published engine and a candidate, and free port 8080 before starting.

```bash
node scripts/setup.mjs --neo-only
node scripts/run-benchmarks.mjs --framework=neo --suite=all --projects=chromium-prod --runs=5 --result-bucket=published-14.1
node scripts/run-benchmarks.mjs --framework=neo --suite=locked-columns --projects=chromium-prod --runs=5 --result-bucket=published-14.1
npm run test:harness-contracts
```

`--suite=all` runs the existing duration, scrolling, and big-data specs. The separate `locked-columns` suite adds 100,000 rows × 200 columns with both flanks locked, plus a stream at the existing feed rate with record changes and selection measured in all three regions. The raw JSON includes the measured render-gated time to valid state and frame data. Paint-opportunity timing starts at the scroll request and ends two animation callbacks after the content becomes visible.

For an Engine candidate, use `node scripts/setup.mjs --neo-only --engine-path=../neo` and repeat both runner commands with a candidate-specific `--result-bucket`. Check the emitted `engineProvenance` for the expected checkout and commit. Compare on the same machine and browser, treating a slower latency, more blocking, or lower frame rate outside the published run-to-run spread as a regression to investigate.

## 4. Viewing the Reports

After the test runs are complete, the raw JSON results are stored in the `test-results-data` directory.

To generate human-readable markdown reports, use the corresponding npm scripts.

### Examples

**Generate a combined report for all benchmark results:**
```bash
npm run benchmark:generate-report:combined
```

**Generate the report for only the Neo.mjs interactive benchmarks:**
```bash
npm run benchmark:generate-report:neo
```

**Generate the report for the React big data benchmarks:**
```bash
npm run benchmark:generate-report:react-big-data
```

The generated reports will be saved as markdown files in the project's root directory (e.g., `BENCHMARK_RESULTS_NEO.md`, `COMBINED_BENCHMARK_REPORT.md`).
