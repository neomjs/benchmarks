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

Run the published baseline on Chromium production with one worker and no throttling. Use distinct result buckets for the published engine and a candidate, and free port 8080 before starting. If another server holds 8080, set `NEO_BENCHMARK_PORT` to a free port, e.g. `NEO_BENCHMARK_PORT=8091 node scripts/run-paired-big-data.mjs`. The Neo dev server, both base URLs and `ensurePortsFree` follow it, so the other server keeps running. Unset or empty means 8080. Any other value must be an integer from 1 to 65535, or the run stops before it starts.

```bash
node scripts/setup.mjs --neo-only
node scripts/run-benchmarks.mjs --framework=neo --suite=all --projects=chromium-prod --runs=5 --result-bucket=published-14.1
node scripts/run-benchmarks.mjs --framework=neo --suite=locked-columns --projects=chromium-prod --runs=5 --result-bucket=published-14.1
npm run test:harness-contracts
```

`--suite=all` runs the existing duration, scrolling, and big-data specs. The separate `locked-columns` suite adds 100,000 rows × 200 columns with both flanks locked, plus a stream at the existing feed rate with record changes and selection measured in all three regions. The raw JSON includes the measured render-gated time to valid state and frame data. Paint-opportunity timing starts at the scroll request and ends two animation callbacks after the content becomes visible.

For an Engine candidate, use `node scripts/setup.mjs --neo-only --engine-path=../neo` and repeat both runner commands with a candidate-specific `--result-bucket`. Check the emitted `engineProvenance` for the expected checkout and commit. Compare on the same machine and browser, treating a slower latency, more blocking, or lower frame rate outside the published run-to-run spread as a regression to investigate.

### Hop trace: where one scroll hop spends its frames

`tests/neo-big-data-trace.spec.mjs` traces ONE hop of each grid scroll scenario (`scroll-vertical-100k`, `scroll-horizontal-200-cols`, `scroll-diagonal-2d`) by stage and animation frame. It reuses the measured spec's setup and helpers, installs its probes in the page, the App worker and the main thread at run time (no Engine or app source changes, nothing written to the console), and produces no benchmark number: it never writes a `performance` annotation, and `tests/neo-big-data.spec.mjs` is not touched. Chromium only, always headless, and the arm that diffs inside the App worker (`useVdomWorker: false`). It is opt-in: `playwright.config.mjs` ignores the spec unless `NEO_TRACE=1`, which only the command below sets, so `npx playwright test` and `npm run test:all` never collect it.

```bash
npm run benchmark:trace:neo-scroll
npm run benchmark:trace:neo-scroll -- --repeat-each=3
```

To trace a named Engine revision, check it out in the Engine clone, overlay it, and pin the run to it (the run fails when `engineProvenance` is another build). Switch back to the published package afterwards:

```bash
git -C ../neo checkout <revision>
node scripts/setup.mjs --neo-only --engine-path=../neo
NEO_TRACE_ENGINE=<git sha prefix or version> npm run benchmark:trace:neo-scroll -- --repeat-each=3
node scripts/setup.mjs --neo-only
```

Each run prints one table per scenario and writes `test-results-data/hop-trace/hop-trace-<engine>-<environment>-<time>-r<repeat>.json` (not wiped by later Playwright runs). The JSON holds `engineProvenance`, `location.pathname`, `Neo.config.environment`, the App worker URL, `document.hidden`, the measured rAF interval, the clock offset between the realms, which probes found their seam, and per scenario the ordered stages (start, end, duration, and the frame each ends in), the frame-floor check, every flight, counts of scroll events, `syncBodies` calls and flights, the raw records, and `complete` with the reasons it is not (`incomplete`). The run also adds a `workerMessagesHopTrace` annotation, one of the families `scripts/run-paired-big-data.mjs` keeps as a diagnostic.

A hop is `complete` only when the apply that landed it belongs to a flight the grid view itself ran (`seams.grid.viewId`; another component's apply is never the landing) and every stage has an end stamp. A stage without one is `observed: false`, and the stage after it has no `start` or `durationMs`, so the interval between them is charged to neither. The run writes its JSON and then fails, so a table that does not trace the scrolled grid's own flight is never reported as a success.

How to read it: the hop is issued inside the apply frame `F` of the hop before it (hop 1 is a warm-up and is never traced; the default is hop 3). The browser fires the scroll event in `F+1`, so a reply from a worker can apply in `F+2` at best. A stamp inside a frame's callbacks belongs to that frame; any other stamp, and every worker stamp, belongs to the first frame that starts after it. `frameFloor.replyMarginMs` is how long before the earliest possible rAF the reply reached the main thread: negative means the hop missed it and lands one frame later. `landingCheck` is the harness itself: reading layout flushes what the apply dirtied, and every measured hop pays it too.

| Variable | Default | Effect |
|:---|:---|:---|
| `NEO_TRACE` | set by the command | `1` makes Playwright collect the spec; without it the spec is ignored and running it by file name finds no test |
| `NEO_TRACE_HOP` | `3` | 1-based hop to trace, 2 to 8 |
| `NEO_TRACE_SCENARIOS` | all three | comma list of scenario names |
| `NEO_TRACE_ENGINE` | none | Engine version or git sha prefix the build must carry |
| `NEO_TRACE_ENTRY` | `/apps/bigdata/` | page to open. The measured specs open this path, which under the `chromium-prod` baseURL is the unbundled development entry (`Neo.config.environment` says so in the JSON). `/dist/production/apps/bigdata/` traces the bundle. |
| `NEO_TRACE_OUT` | `test-results-data/hop-trace` | output directory |

### Narrow-screen first readable Grid row (opt-in cold-navigation diagnostic)

`tests/narrow-screen-first-readable-row.spec.mjs` measures cold-navigation startup to the first human-readable row 0 `firstname` cell across both Big Data production builds (`apps/bigData/neo/dist/production/apps/bigdata/` and `apps/bigData/react` `vite preview` at `1,000 × 50` default, settings closed, zero product code changes). Like the hop trace, it is excluded from default Playwright runs via `playwright.config.mjs` `testIgnore` unless `NEO_FIRST_READABLE=1`, so default scroll benchmarks collect no screenshots or extra events.

Run the balanced two-arm headless comparison across all three widths (`360 × 800`, `390 × 844`, `1280 × 720` CSS px) using `chromium-prod`, `--workers=1`, and `--retries=0`:

```bash
npm run benchmark:first-readable:narrow
```

Optional CLI flags (forward with `--`):

- `--pairs=2` (default `2`): runs balanced AB/BA arm order (`Pair 1: neo -> react`, `Pair 2: react -> neo`) and reversed width order in Pair 2, using fresh Playwright and Chromium browser processes with cleared/disabled HTTP cache per load.
- `--widths=360x800,390x844,1280x720`: comma-separated CSS viewport list (recorded verbatim in the report).
- `--dpr=1`: device scale factor recorded in every attempt.
- `--out=<dir>`: output directory (defaults to a fresh gitignored directory under `test-results-data/first-readable-narrow/run-<timestamp>`, which is not wiped by later Playwright runs).

Helper unit tests covering PNG round-trip, synthetic rejection controls (wrong name, empty content, hidden tab, wrong build, opaque panel, partial cover leaving text center exposed), clock calibration, and winner discipline:

```bash
npm run test:first-readable-helpers
```

#### Report schema (`neo-first-readable-narrow/1`) and controls

Each run emits `report.json` alongside legible cropped before/after PNGs under `crops/`:

- **`attempts[]`**: preserves EVERY attempt (including the first load) for both `captureMode: "screencast-png"` (CDP `Page.startScreencast` lossless PNG started *before* `page.goto`) and `captureMode: "capture-off"` controls. Each scored attempt records `sourceRecord` (independent App Worker Store record for Neo; passive `data.worker` row 0 for React, labeled `randomDataBound: true`), `provenance` (production bundle/worker URLs and `engineProvenance`), `visibility`, `cacheState`, `deviceScaleFactor`, `clock` (monotonic `TimeTicks` anchor, calibration `clockUncertaintyMs`, `rafIntervalMs`, observed screencast frame intervals), `bounds` (`cellRect`, `textRect`, crop rects), `observations` (`fcpMs`, `firstDomRowMs`, `precedingNonmatchingFrameMs`, `firstReadableFrameMs`, `matchBracketMs`, `uncertaintyIntervalMs`, `settledConfirmationMs`), `readability`, and `evidencePaths` (`beforeNonmatching`, `firstMatching`, `settled` cell + context crops).
- **`controls`**:
  - `captureOverheadByArmAndWidth`: median FCP and first-DOM-row deltas comparing `screencast-png` vs `capture-off` controls so readers see measurement overhead directly.
  - `byArm.<arm>.panelOcclusion360`: untimed `360 × 800` control proving that with the real settings panel open, the existing DOM check still passes while the frame readability check refuses it, and that closing the panel restores exact readability.
  - `byArm.<arm>.partialCoverCenterExposed360`: untimed `360 × 800` control placing an opaque cover over the left portion of the name while `document.elementFromPoint` at the text center still hits the cell, proving frame verification refuses partial covers without relying on center-point hit tests.
  - `byArm.<arm>.desktopUnobscured1280`: untimed `1280 × 720` unobscured desktop control (settings closed and open).
  - `byArm.<arm>.transparentInputShield`: untimed `360 × 800` touch control placing a transparent pointer-catching overlay over row 0, verifying that the name crop stays byte-identical (`readability`) while a browser tap misses row 0, and that removing the shield lets the tap hit row 0 with verified event source key and actual selection where supported (`actionability`). Readability and actionability stay strictly separate.
  - `byArm.<arm>.rejectionControls`: live verification of `wrongBuild` (against the real dev server entry), `wrongName`, `emptyContent`, and `hiddenTab` rejections.
- **`comparisonsByWidth`**: per-viewport comparison that returns `verdict: "inconclusive"` (`winner: null`) whenever any planned attempt is missing (`missing-attempts`), has a skipped frame, an unsupported metric, or overlapping conservative uncertainty intervals between arms.

#### Clock, emulation, and hardware caveats

- **Viewport emulation ≠ physical mobile hardware:** Measurements run in headless desktop Chromium with emulated CSS viewport sizes (`360 × 800`, `390 × 844`, `1280 × 720`), not on physical phones or mobile GPUs.
- **Sampled compositor frame ≠ physical screen scanout:** `Page.startScreencast` captures sampled compositor PNG copies on Chromium's monotonic `TimeTicks` clock, bounded by `[precedingNonmatchingFrameMs - clockUncertaintyMs, firstReadableFrameMs + clockUncertaintyMs]`; it does not measure display scanout latency.
- **Conservative exact-crop witness:** Requiring an exact match against the settled text crop is conservative; text painted with a fallback font may have been readable earlier.

### Big Data multi-isolate JS heap diagnostic

`tests/big-data-heap.spec.mjs` measures V8 used JS heap (`Runtime.getHeapUsage`) across the page and every worker in the browser context for both built Big Data production apps (`apps/bigData/neo/dist/production/apps/bigdata/` and `apps/bigData/react/dist/`). It is strictly opt-in (`playwright.config.mjs` ignores it unless `NEO_BIG_DATA_HEAP=1`), so ordinary timing suites (`npm run test:all`, `test:neo-big-data`, `test:react-big-data`, `test:harness-contracts`) run without heap profiling or forced GC.

Build both production apps first (via `npm run setup`, or directly with `npm --prefix apps/bigData/neo ci && npm --prefix apps/bigData/neo run build-all -- -l no` and `npm --prefix apps/bigData/react ci && npm --prefix apps/bigData/react run build`), then run:

```bash
# Deterministic contract tests (no 100k allocation, no app servers needed)
npm run test:big-data-heap-contracts

# Full paired production run on chromium-prod (1 worker, 0 retries, fresh browsers per arm)
npm run test:big-data-heap

# Optional flags: multiple pairs, alternating starting arm, VDom worker arm, or custom sampling cadence
npm run test:big-data-heap -- --pairs=2 --first-arm=react --sample-interval-ms=40
npm run test:big-data-heap -- --vdom-worker=true
```

Each invocation creates a dedicated directory under `reports/big-data-heap/run-<timestamp>/` (outside Playwright's wiped `test-results/` and outside `test-results-data/`) holding `big-data-heap-report.json`, `playwright-results.json`, and `benchmark-system-info.json`, so reports survive subsequent runs of unrelated Playwright specs. Paths inside `test-results/` or `test-results-data/` are rejected, and Neo's built bundle version (`apps/bigData/neo/dist/production/resources/engine-provenance.json`) is verified against `apps/bigData/neo/package.json` before measuring.

What each pair runs (in fresh headless Chromium browsers per arm, alternating which app runs first between the unforced and forced-GC passes and across pairs):
1. **Unforced pass (`unforced`)**: Continuous multi-isolate polling (default 40 ms interval, zero forced GC) across the same document through `1,000 × 50` → `1,000 × 200` → `100,000 × 200` → `1,000 × 200` (Cycle 1) → `100,000 × 200` → `1,000 × 200` (Cycle 2), driven through native UI controls with bounded scalar verification (ARIA counts, owning population, settled visible row, and Neo Turbo Mode lazy tail check). Any missing worker during polling or at a checkpoint marks the pass `inconclusive`.
2. **Forced-GC pass (`forcedGc`)**: Same document sequence in a fresh browser with two `HeapProfiler.collectGarbage` rounds per distinct isolate at each settled checkpoint, followed by a surviving-shell **lifecycle control** (on Neo: removing the Grid and its owned Store, mounting a Grid with an externally owned 20,000-row Store, removing the Grid while the external owner retains the Store, then releasing the external Store while the Viewport and workers stay alive; on React: explicitly marked `unsupported` because `App.jsx` renders `<Grid>` unconditionally inside one root without an independent unmount seam).

Report schema (`big-data-heap/2`) fields:
- Top-level provenance: `schema`, `status` (`complete` or `inconclusive`), `reason` (populated on partial write if a run throws), `startedAt`, `finishedAt`, `project`, `sampleIntervalMs`, `gitSha`, `libraries` (with `neo` taken from the verified built bundle `engine-provenance.json`), `host`.
- Per pair (`pairs[]`): `armOrder`, `arms.{neo,react}.passes.{unforced,forcedGc}` (`topology`, `expectedTopology`, raw `checkpoints`, `rawSamples`, recomputed `aggregates`, and `lifecycleControl`), and `comparison.{unforced,forcedGc}` (`allIsolates` vs `pageOnly` per checkpoint and `excludingWorkersReversesRanking`).
- All aggregates (`maxObservedAllIsolates`, `<= 100 ms` span-filtered `maxObservedFilteredAllIsolates`, `maxObservedPageOnly`, `samplingUncertainty`, `checkpoints`, `replacementDeltas`) are deterministically recomputable from the saved raw observations via `summarizeHeapPass()` in `tests/utils/big-data-heap-helpers.mjs`.

| Variable / Flag | Default | Effect |
|:---|:---|:---|
| `NEO_BIG_DATA_HEAP` | set by `test:big-data-heap` | `1` opts `tests/big-data-heap.spec.mjs` into Playwright collection and isolates default outputs |
| `--pairs` / `NEO_HEAP_PAIRS` | `1` | number of alternating Neo/React pairs to run |
| `--first-arm` / `NEO_HEAP_FIRST_ARM` | `neo` | arm that runs first in Pair 1's unforced pass (`neo` or `react`; forced-GC pass reverses it) |
| `--vdom-worker` / `NEO_USE_VDOM_WORKER` | app default (`false`) | overrides Neo `useVdomWorker` and reconciles the expected `dedicated-vdom-worker` isolate |
| `--sample-interval-ms` / `NEO_HEAP_SAMPLE_INTERVAL_MS` | `40` | target spacing in ms for the unforced polling pass |
| `--out-dir` / `NEO_HEAP_OUT` | `reports/big-data-heap/run-<timestamp>` | dedicated output directory outside `test-results/` and `test-results-data/` |
| `NEO_BENCHMARK_PORT` / `REACT_PREVIEW_PORT` | `8080` / `4173` | ports for the Neo production file server and React `vite preview` server |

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

## 5. Concurrent OffscreenCanvas + 100k Grid Contention Benchmark

This benchmark runs on the shared Epic `#44` benchmark floor (`tests/utils/static-server.mjs`, `tests/utils/stats.mjs`, `tests/utils/receipt-writer.mjs`, `apps/suites/neo/`, and `apps/suites/react/`). It compares **Neo.mjs OffscreenCanvas Worker + 100k Grid** (`apps/suites/neo/apps/canvasGrid`, `neo.mjs@14.3.0`, `useCanvasWorker: true`, `Neo.app.SharedCanvas` transferring `OffscreenCanvas` to the dedicated Canvas Worker beside `Neo.grid.Container`) against **React main-thread Canvas + AG Grid** (`apps/suites/react/apps/canvasGrid`, React `19.1.1` + AG Grid Community `36.2.0` + Vite `7.1.2` production build running an identical main-thread Canvas2D `requestAnimationFrame` scene beside a 100,000-row AG Grid with `animateRows={false}`, memoized callbacks/columns, and batched state). Both comparators import the exact same deterministic 100,000-row dataset generator, 17-column schema, `32px` row height, `36px` header height, `560×560` animated scene renderer (`16,000` particles + `6` multi-series waveforms + phase sweep indicator), and rendering-thread telemetry collector from `apps/suites/shared/canvasGrid/`.

> **Scope note:** The React comparator specifically measures **React main-thread Canvas + AG Grid** (an idiomatic single-main-thread React + AG Grid application). It does not claim React applications cannot manually transfer an `OffscreenCanvas` to a custom worker.

### Install and Build Both Production Comparators

```bash
npm --prefix apps/suites/neo ci
npm --prefix apps/suites/react ci
npm run build:canvas-grid
```

Or build each shared suite workspace independently:

```bash
npm run build:suites:neo
npm run build:suites:react
```

### Run the Paired Contention Suite, Contracts, and Negative Controls

Fast contract verification (no browser required):

```bash
npm run test:shared-floor
npm run test:canvas-grid:contracts
```

Publishable paired contention benchmark (5 alternating pairs, fresh Chromium browser per arm, discarded warm-up pass per arm, quiet-host guard refusing 1-minute load average `> 4`):

```bash
npm run test:canvas-grid
```

Exploratory or smoke overrides remain runnable, while both JSON and Markdown receipts withhold publication (`publishable: false` / `NON-PUBLISHABLE`) whenever the canvas comparison's publication conditions (at least 5 complete pairs, warm-up enabled, and 1-minute host load average `<= 4` as well as within any stricter `CANVAS_GRID_MAX_LOAD`) are not met:

```bash
CANVAS_GRID_PAIRS=1 CANVAS_GRID_ALLOW_BUSY_HOST=1 npm run test:canvas-grid
```

`tests/suites/canvas-grid.spec.mjs` serves both production bundles via `tests/utils/static-server.mjs` (`coopCoep: true` on Neo) under `tests/suites/playwright.config.mjs` (`--project=chromium-prod --workers=1 --retries=0`) and enforces:

- **Alternating fresh browsers & warm-up:** executes `buildAlternatingOrder(pairs, {warmup: true})` (default 5 pairs: Neo→React, React→Neo, …), launching a fresh Chromium browser process (`1280×720`, `deviceScaleFactor: 1`) per scheduled arm step with one discarded warm-up pass.
- **Measured DOM parity & pinned framework provenance:** reads live DOM `rowHeightPx` and `visibleRows` on both sides independently, verifies live runtime versions (`neo.mjs`, `react`, `ag-grid-community`) against locked workspace versions via `assertMatchingFrameworkVersions`, and gates `publishable` through `buildReceipt`.
- **Screenshot-disabled timed contention window:** captures zero screenshots during the measured rapid vertical scrolling and deterministic 100k filtering contention workload. Meters rendering-thread `rAF` callbacks, actual deterministic draw submissions, phase advances, frame-interval p50/p95/max ms, W3C `PerformanceObserver` Long Tasks (`> 50 ms`), main-thread dropped frames (`> 33.3 ms`), and render-gated Grid scroll/filter Time to Valid State (TVS) with deterministic visible-row content verification.
- **Untimed composited visibility verification:** runs bounded composited viewport crop-hash checks (9 crops spaced 65 ms apart, `animations: 'disabled'`, SHA-256 prefix) strictly before and after the timed window (`distinctVisibleHashes > 1`).
- **Negative-control falsifiers:** verifies that both an opaque DOM cover over the canvas and a frozen draw state (`setFrozen({frozen: true})`) produce `distinctVisibleHashes === 1` and fail the visibility/motion gate even while worker `rAF` continues ticking at ~60 Hz.
- **Honest paired receipts:** written via `writeReceipt` to `test-results-data/canvas-grid/canvas-grid-receipt.json` and `test-results-data/canvas-grid/canvas-grid-receipt.md` (gitignored; override directory with `CANVAS_GRID_OUTPUT_DIR`), reporting both Neo wins and Neo losses side by side in the opening summary and primary table alongside full machine, browser, commit, framework version, parity, and host-load provenance.

## 6. Multi-Window Shared-State Sync Benchmark (`SharedWorker` vs `BroadcastChannel`)

This suite runs on the shared benchmark floor (`tests/utils/static-server.mjs`, `tests/utils/stats.mjs`, `tests/utils/receipt-writer.mjs`, `tests/utils/browser-test-helpers.mjs`, `tests/utils/cdp-heap-helpers.mjs`, `apps/suites/neo/`, and `apps/suites/react/`). It compares two production-built two-window comparators sharing an identical deterministic **50,000-row** dataset and locked `32px` row / `36px` header / `48px` toolbar geometry (`apps/suites/shared/multiWindow/dataset.mjs`):

- **Neo.mjs (`apps/suites/neo/apps/multiwindow/`)**: `neo.mjs@14.3.0` (`dist/production`, `useSharedWorkers: true`, `useVdomWorker: false`), hosting a single Turbo Mode `Neo.data.Store` (`autoInitRecords: false`) inside the App `SharedWorker` bound directly to Window 1 (Master Grid) and Window 2 (live Detail/Summary Grid).
- **React + AG Grid (`apps/suites/react/apps/multiWindow/`)**: React `19.1.1` + AG Grid Community `36.2.0` + Vite `7.1.2` (`vite build`, `animateRows={false}`, explicit `rowHeight={32}`, `headerHeight={36}`, `getRowId`, single batched `applyTransaction({ update })`), synchronizing single-row edits, 1,000-row bulk batches, filters, and sorts over a **post-first, delta-batched `BroadcastChannel`** (Window 1 posts to `BroadcastChannel` before updating its own AG Grid/React state so Window 2 starts immediately, and reads `api.getDisplayedRowCount()` on filter rather than rescanning the backing array).

> **Scope note:** This suite compares Neo.mjs's `SharedWorker` shared-store architecture specifically against the React + AG Grid + delta-batched `BroadcastChannel` pattern rather than claiming React universally cannot use `SharedWorker` architectures.

### Install and Build Both Production Comparators

```bash
npm --prefix apps/suites/neo ci
npm --prefix apps/suites/react ci
npm run build:multi-window
```

Or build each shared suite workspace independently:

```bash
npm run build:suites:neo
npm run build:suites:react
```

### Run Contracts and Paired Multi-Window Suite

Fast contract verification (no browser required):

```bash
npm run test:shared-floor
npm run test:multi-window:contracts
```

Publishable paired multi-window benchmark (5 alternating pairs across both window arrangements, fresh Chromium browser per arm/arrangement, warm-up enabled, quiet-host guard refusing 1-minute load average `> 4`):

```bash
npm run test:multi-window
```

Exploratory or smoke overrides remain runnable, while both JSON and Markdown receipts withhold publication (`publishable: false` / `NON-PUBLISHABLE`) whenever the suite's publication conditions (at least 5 complete pairs, warm-up enabled, and 1-minute host load average `<= 4` as well as within any stricter `MULTI_WINDOW_MAX_LOAD`) are not met:

```bash
MULTI_WINDOW_PAIRS=1 MULTI_WINDOW_ALLOW_BUSY_HOST=1 npm run test:multi-window
```

`tests/suites/multi-window.spec.mjs` serves both production bundles via `tests/utils/static-server.mjs` under `tests/suites/playwright.config.mjs` (`--project=chromium-prod --workers=1 --retries=0`) and enforces:

- **Two symmetric window arrangements on both arms:** every alternating pair benchmarks both:
  1. **Popup (`window.open`, same-process):** Window 1 opens Window 2 through its `Open Detail Window` button (`window.opener` retained), placing both pages in a shared renderer V8 isolate (`pagesShareIsolate === true`).
  2. **Independent window (direct URL, separate-process):** Window 2 is opened directly by its own URL via `context.newPage()` inside the same `BrowserContext` (no `window.opener`), verified via CDP `Runtime.getIsolateId` to run in a distinct renderer process / V8 isolate (`pagesShareIsolate === false`) while keeping same-origin `SharedWorker` and `BroadcastChannel` delivery active.
- **Unified frame-end post-paint clock (`installAfterPaintStampInBrowser`):** wraps `window.requestAnimationFrame` via `context.addInitScript` to track whether a DOM validity observation fires inside an animation frame callback (and its trailing microtasks, such as Neo's rAF-scheduled `renderFrame` + `MutationObserver`) or inside a normal task (such as React's `BroadcastChannel.onmessage`). When `inFrame === true`, `stampAfterPaint()` queues a `MessageChannel` task directly to stamp immediately after the current frame paints; when `inFrame === false`, it waits for the upcoming animation frame and then stamps via `MessageChannel` immediately after that frame paints. All four actions (`single-row edit`, `bulk 1,000-row edit`, `filter ALL -> EMEA`, `sort id:ASC -> notional:DESC`) use this unified post-paint end-of-clock.
- **Alternating fresh browsers & warm-up:** executes `buildAlternatingOrder(pairs, {warmup})` (default 5 pairs: Neo→React, React→Neo, …; alternating arrangement order across pairs), launching a fresh Chromium browser process (`1280×800` per window, `document.hidden === false` verified on both windows) per arm and arrangement with one discarded warm-up iteration per scenario.
- **Measured DOM parity & pinned framework provenance:** measures live DOM `rowHeightPx` (`32px`) and `visibleRows` on both Window 1 (Master) and Window 2 (Detail) across both arrangements, verifies runtime framework versions (`neo.mjs`, `react`, `ag-grid-community`) against locked workspace versions via `assertMatchingFrameworkVersions`, and gates `publishable` through `buildReceipt({..., publicationPolicy: MULTI_WINDOW_PUBLICATION_POLICY})`.
- **Single-row-per-question honest receipts under `test-results/`:** written via `writeReceipt` to `test-results/multi-window/multi-window-receipt.json`, `test-results/multi-window/multi-window-receipt.md`, and `test-results/multi-window/multi-window-details.json` (gitignored; override directory with `MULTI_WINDOW_OUTPUT_DIR`). The primary receipt table counts each distinct question once per arrangement (four post-paint latencies + one settled post-GC deduplicated JS heap × two arrangements = 10 rows); secondary diagnostics (DOM-valid sub-timings, Long Task blocking, per-window max RAF deltas, unforced heap checkpoints, and per-isolate breakdowns) live in `multi-window-details.json`.

### Isolate-Deduplicated CDP JS Heap Methodology

Two same-origin popup windows opened via `window.open()` in Chromium share one renderer V8 isolate (`pagesShareIsolate: true`), whereas two independent windows opened directly by URL run in separate renderer V8 isolates (`pagesShareIsolate: false`), and a `SharedWorker` executes in its own V8 isolate. Naively summing `Performance.getMetrics` across pages double-counts shared renderer isolates and misses `SharedWorker` isolates completely.

Instead, `tests/utils/cdp-heap-helpers.mjs` uses Chromium CDP (`browser.newBrowserCDPSession()`, `Target.getTargets`, `Target.attachToTarget`) scoped strictly to the test `BrowserContext` to:

1. Enumerate every same-context `page`, `shared_worker`, `worker`, and `service_worker` target for the comparator's origin.
2. Collect `Runtime.getIsolateId` and `Runtime.getHeapUsage` (`usedSize`, `totalSize`) per target across explicit phases (`initial_two_window_unforced`, `post_workload_unforced`, and `post_workload_settled_gc` after 2× `HeapProfiler.collectGarbage` per distinct isolate).
3. Deduplicate heap totals strictly by `Runtime.getIsolateId` (never by target ID), preserving all raw per-target observations and read-span skew. Missing targets or missing isolate IDs mark the checkpoint `complete: false` with `null` totals rather than `0`.
4. Detach every attached CDP target session and the browser CDP session **before** closing native pages so Chromium's `SharedWorker` teardown never hangs.

These figures measure **V8 JS heap only** (`Runtime.getHeapUsage`), which is distinct from external TypedArray/ArrayBuffer/Wasm backing stores, Blink native DOM memory, and OS total process RSS.

## 7. 60 Hz Live-Stream Ticker + Concurrent Scroll Benchmark

This suite runs on the shared benchmark floor (`tests/utils/static-server.mjs`, `tests/utils/stats.mjs`, `tests/utils/receipt-writer.mjs`, `apps/suites/neo/`, and `apps/suites/react/`). Both production-built comparators share the identical deterministic **50,000 × 50** dataset (`paired-lcg-v1`), 60 Hz / `1,000` updates/sec tick schedule, and locked `32px` row / `36px` header / `48px` toolbar geometry (`apps/suites/shared/liveStream/streamGenerator.mjs`):

- **Neo.mjs (`apps/suites/neo/apps/livestream/`)**: `neo.mjs@14.3.0` (`dist/production`), Turbo-mode `Neo.data.Store` (`autoInitRecords: false`) + `Neo.grid.Container` (`rowHeight: 32`) ingesting partial-field bulk updates (`grid.bulkUpdateRecords`) off the main thread in the App Worker.
- **React + AG Grid (`apps/suites/react/apps/liveStream/`)**: React `19.1.1` + AG Grid Community `36.2.0` + Vite `7.1.2` (`vite build`), `getRowId`, `animateRows={false}`, explicit `rowHeight={32}` and `headerHeight={36}`, `asyncTransactionWaitMillis={16}`, and `applyTransactionAsync` merging partial updates against last-submitted row state (never stale `api.getRowNode(id).data`).

### Install and Build Both Production Comparators

```bash
npm --prefix apps/suites/neo ci
npm --prefix apps/suites/react ci
npm run build:live-stream
```

Or build each shared suite workspace independently:

```bash
npm run build:suites:neo
npm run build:suites:react
```

### Run Contracts, Correctness Controls, and Paired Timed Suite

Fast zero-network contract verification (no browser required):

```bash
npm run test:shared-floor
npm run test:live-stream:contracts
```

Publishable paired live-stream benchmark + strictly separated empirical correctness controls (5 alternating pairs, fresh Chromium browser per arm, warm-up enabled, 10-second timed 60 Hz stream + concurrent scroll/filter window, quiet-host guard refusing 1-minute load average `> 4`):

```bash
npm run test:live-stream
```

Exploratory or smoke overrides remain runnable, while both JSON and Markdown receipts withhold publication (`publishable: false` / `NON-PUBLISHABLE`) whenever the suite's publication conditions (at least 5 complete pairs, warm-up enabled, `>= 10000 ms` timed window, exact row-height and visible-row parity, and 1-minute host load average `<= 4` as well as within any stricter `LIVE_STREAM_MAX_LOAD`) are not met:

```bash
LIVE_STREAM_PAIRS=1 ALLOW_BUSY_HOST=1 npm run test:live-stream
```

`tests/suites/live-stream.spec.mjs` serves both production bundles via `tests/utils/static-server.mjs` under `tests/suites/playwright.config.mjs` (`--project=chromium-prod --workers=1 --retries=0`) and enforces:

- **Strictly separated correctness controls:** Runs (a) queued unmounted writes on row `15000` (`id = 15001`) across alternating Neo and React repetitions plus the React `?adapterMode=stale-node` negative control, and (b) 4-arm delivery-vs-supersession replay (`intact`, `drop-tick-31`, `fold-31-into-32`, `drop-tick-60`) in a separate test block that never contributes to timed metrics.
- **Identical fixed four-phase scroll schedule (zero clock-duration loops):** Both Neo and React execute the exact same deterministic list of scroll/filter steps with fixed pauses across all four phases (`steadyTop` = 10 steps, `rapidScrollDown` = 12 steps, `rapidScrollUp` = 12 steps, `filterAndSettle` = 12 steps; 46 steps total, 10,000 ms nominal pauses). All four phase step counts are recorded in both the receipt and `live-stream-details.json`, and the suite fails if Neo and React step counts differ in any phase.
- **Pre-paint `ResizeObserver` observation, every-tick latency (`1..lastShown`), and frame phase offsets:** A hidden 1 px `ResizeObserver` pulse element toggled inside `requestAnimationFrame` reads visible sentinel cells after all `requestAnimationFrame` callbacks and layout complete, right before paint. Every emitted tick `1..lastShown` is scored as `shown[index].at - due(id)` (the first painted frame carrying `tickId >= id`), so batched or overwritten ticks wait until the newer value actually paints instead of disappearing. Stream starts are anchored to a display frame boundary plus deterministic evenly spaced phase offsets across one 16.67 ms frame (`0, 3.33, 6.67, 10, 13.33` ms for 5 pairs), identical for Neo and React within each pair.
- **Honest receipt semantics & pass/fail throughput check:** The primary receipt table reports both **median** and **p95** side by side for RAF frame intervals and tick-to-paint latency alongside Long-Task TBT, Long Task count, max RAF interval, dropped frames (`>33.3 ms`), and average FPS. Emitted ticks reaching the screen (`renderedTicks / emittedTicks` and `renderedTickPct`) and visible-row update share (`visibleRowUpdateCount` and `visibleRowUpdatePct`, ~12% at steady top) are disclosed in both JSON and Markdown receipts. Fixed-rate stream throughput is verified as a pass/fail check (100% delivered/applied, zero pending after drain, sustained rate >= 95% of target) rather than a scored winner row.
- **Alternating fresh browsers & warm-up:** Executes `buildAlternatingOrder(pairs, {warmup})` (default 5 pairs: Neo→React, React→Neo, …), launching a fresh Chromium browser process (`1280×720`, DPR 1) per scheduled arm step with a discarded warm-up burst before reloading onto the pristine baseline for the timed window.
- **Measured DOM parity & pinned framework provenance:** Measures live DOM `rowHeightPx` (`32px`) and `visibleRows` on both arms, verifies runtime framework versions (`neo.mjs`, `react`, `ag-grid-community`) against locked workspace versions, and writes honest side-by-side receipts (`live-stream-receipt.json`, `live-stream-receipt.md`, and `live-stream-details.json`) under gitignored `test-results/live-stream/` by default (overridable via `LIVE_STREAM_OUTPUT_DIR`).

| Variable | Default | Effect |
|:---|:---|:---|
| `LIVE_STREAM_PAIRS` | `5` | Alternating Neo/React pairs (`< 5` marks receipt `NON-PUBLISHABLE`) |
| `LIVE_STREAM_DURATION_MS` | `10000` | Timed stream + concurrent scroll duration in ms (`< 10000` marks receipt `NON-PUBLISHABLE`) |
| `LIVE_STREAM_WARMUP` | `1` | Set `0`/`false`/`no` to disable discarded warm-up (marks receipt `NON-PUBLISHABLE`) |
| `LIVE_STREAM_WARMUP_MS` | `1500` | Discarded warm-up burst duration in ms |
| `LIVE_STREAM_HZ` | `60` | Stream tick frequency in Hz |
| `LIVE_STREAM_UPDATES_PER_SEC` | `1000` | Target row updates per second across ticks |
| `LIVE_STREAM_CONTROL_REPS` | `2` | Alternating repetitions for the queued unmounted writes correctness control |
| `LIVE_STREAM_MAX_LOAD` | `4` | Pre-run 1-minute host load threshold (publication still enforces `<= Math.min(LIVE_STREAM_MAX_LOAD, 4)`) |
| `LIVE_STREAM_ALLOW_BUSY_HOST` / `ALLOW_BUSY_HOST` | `0` | Set `1` to run exploratory checks on a busy host (stamps receipt `NON-PUBLISHABLE`) |
| `LIVE_STREAM_OUTPUT_DIR` | `test-results/live-stream` | Output directory for `live-stream-receipt.{json,md}` and `live-stream-details.json` |

## 8. Local-First Cold-Restart & Offline IndexedDB Benchmark

This suite runs on the shared benchmark floor (`tests/utils/static-server.mjs`, `tests/utils/stats.mjs`, `tests/utils/receipt-writer.mjs`, `tests/utils/browser-test-helpers.mjs`, `apps/suites/neo/`, `apps/suites/react/`, and `apps/suites/shared/localFirst/`). Under the current full-dataset cold load, **React wins the cold start** while both apps wait until all 50,000 rows are read from IndexedDB before painting — painting the first ~40 viewport rows first is the next step for both sides. Both production comparators share an identical deterministic **50,000-row** editable dataset, identical IndexedDB schema and explicit `{durability: 'strict'}` write transactions (`apps/suites/shared/localFirst/idbHelpers.mjs`), `32px` row / `48px` toolbar geometry with `36px` configured header height (`36px` rendered on Neo, `37px` on React with AG Grid's `1px` border) at `1280×720` (`apps/suites/shared/localFirst/dataset.mjs`), matched build-time explicit precache Service Worker shells (`apps/suites/shared/localFirst/generatePrecache.mjs`), row-exact DOM checks, and the unified post-paint `installAfterPaintStampInBrowser()` / `stampAfterPaint` clock (`apps/suites/shared/localFirst/offlineClient.mjs`):

- **Neo.mjs (`apps/suites/neo/apps/localfirst/`)**: `neo.mjs@14.3.0` (`dist/production`, `useVdomWorker: false`, `useInternalId: false`), executing IndexedDB snapshot hydration and incremental keyed `{durability: 'strict'}` edit transactions inside `Neo.worker.Data` paired with a Turbo Mode `Neo.grid.Container`.
- **React + Modular AG Grid (`apps/suites/react/apps/localFirst/`)**: React `19.1.1` + AG Grid Community `36.2.0` + Vite `7.1.2` built through its own dedicated Vite config (`apps/suites/react/apps/localFirst/vite.config.mjs` -> `apps/suites/react/dist/localFirst`) registering only the 3 AG Grid Community modules it uses (`ClientSideRowModelModule`, `ClientSideRowModelApiModule`, `RowApiModule`; `animateRows={false}`, explicit `rowHeight={32}`, `headerHeight={36}`, `getRowId`, single batched `applyTransaction({ update })`), executing the identical `{durability: 'strict'}` IndexedDB transactions on the browser main thread.

### Install and Build Both Production Comparators

```bash
npm --prefix apps/suites/neo ci
npm --prefix apps/suites/react ci
npm run build:local-first
```

`npm run build:local-first` runs `build:suites:neo`, `build:suites:react` (including the isolated `apps/suites/react/apps/localFirst/vite.config.mjs` bundle), and `node apps/suites/shared/localFirst/generatePrecache.mjs` to emit explicit precache manifests, Service Workers, probe workers, and uncached online-control targets into `apps/suites/neo/dist/production` and `apps/suites/react/dist/localFirst`.

### Run Contracts and Paired Local-First Suite

Fast zero-network contract verification:

```bash
npm run test:shared-floor
npm run test:local-first:contracts
```

Publishable paired local-first benchmark (5 alternating pairs, fresh persistent Chromium profile per arm, isolated warm-up enabled, quiet-host guard refusing 1-minute load average `> 4`):

```bash
npm run test:local-first
```

Exploratory or smoke overrides remain runnable, while both JSON and Markdown receipts withhold publication (`publishable: false` / `NON-PUBLISHABLE`) whenever the suite's publication conditions (at least 5 complete pairs, warm-up enabled, and 1-minute host load average `<= 4` as well as within any stricter `LOCAL_FIRST_MAX_LOAD`) are not met:

```bash
LOCAL_FIRST_PAIRS=2 ALLOW_BUSY_HOST=1 npm run test:local-first
```

For each scheduled arm step in `buildAlternatingOrder(pairs, {warmup})`, `tests/suites/local-first.spec.mjs`:
1. Runs an isolated discarded warm-up cycle in a separate temporary Chromium profile when `warmup` is enabled.
2. Serves the production build via `tests/utils/static-server.mjs` (`Cache-Control: no-store`), verifies the explicit precache Service Worker controller has cached every asset in `localfirst-precache-manifest.json`, verifies production topology and pinned framework versions (`assertMatchingFrameworkVersions`), seeds 50,000 rows + 25 keyed `{durability: 'strict'}` edits, and closes the persistent Chromium context completely.
3. Stops the fixture HTTP origin server completely and independently verifies TCP/HTTP unreachability from Node before relaunching Chromium.
4. Relaunches a fresh persistent Chromium process offline (`setOffline(true)` with the origin stopped), measures Cold Offline Time-to-Usable via `MutationObserver` + `stampAfterPaint()` (post-paint `MessageChannel` task), IndexedDB read/merge latency stopped only once all 50,000 rows have arrived where the grid reads them (in `Neo.worker.App` after Data Worker transfer on Neo; on the main thread on React), W3C main-thread Long Tasks (`observerActive: true`), continuous `requestAnimationFrame` intervals (`p50` / `p95` / `max`), live DOM geometry parity (`rowHeightPx`, `headerHeightPx`, `visibleRows`), and row-exact DOM attributes (`data-record-id="1"` on Neo, `row-id="1"` on React), verifying all 25 persisted edits recover in both live store and IndexedDB plus tail row 50,000 scroll verification.
5. Measures 25 sequential offline keyed edits using `runSequentialPaintedEdits` and `stampAfterPaint()`: each edit arms a `MutationObserver` before dispatch, commits with `{durability: 'strict'}`, verifies the exact target row cell (rows 1..10) and status bar, and awaits `stampAfterPaint()` before issuing the next edit so both Neo and React paint all 25/25 distinct states (alongside Long Tasks and rAF intervals), verifying all 38 distinct edited rows intact. Because each edit waits for a frame, both arms end near `25 × 16.67 ms` and the 25-edit total cannot tell them apart once edits finish within one frame. Differences within `<= 1 ms` are scored as ties rather than wins or losses.
6. Runs untimed negative uncached probes outside the timed windows across `Document`, `ServiceWorker`, `DedicatedWorker`, `SharedWorker`, and live Neo workers (`Neo.worker.App` / `Neo.worker.Data`), asserting zero uncached network reachability.
7. Restarts the fixture origin on the exact same port and runs a separate post-reconnect recovery control (verifying all 50,000 rows, 38 distinct edited rows, and HTTP 200 online control status), reported independently from `coldOfflineUsable`.

Honest paired receipts are written via `writeReceipt` to gitignored `test-results/local-first/local-first-receipt.json`, `test-results/local-first/local-first-receipt.md`, and `test-results/local-first/local-first-details.json` (override with `LOCAL_FIRST_OUTPUT_DIR`). All regressions and wins (including React's cold-start lead under the current full-50k load and the first-~40-viewport-rows next step) appear up front in the first paragraph and primary table; never commit busy-host runs as publishable results.

| Variable | Default | Effect |
| :--- | :--- | :--- |
| `LOCAL_FIRST_PAIRS` | `5` | Number of alternating fresh-browser pairs (`< 5` stamps `NON-PUBLISHABLE`) |
| `LOCAL_FIRST_WARMUP` | `true` | Set `0`/`false`/`no` to disable isolated warm-up (stamps `NON-PUBLISHABLE`) |
| `LOCAL_FIRST_MAX_LOAD` | `4` | Pre-run 1-minute load-average ceiling (publication always caps at `<= 4`) |
| `LOCAL_FIRST_ALLOW_BUSY_HOST` / `ALLOW_BUSY_HOST` | `false` | Set `1`/`true`/`yes` for exploratory runs on busy hosts (stamps `NON-PUBLISHABLE`) |
| `LOCAL_FIRST_OUTPUT_DIR` | `test-results/local-first` | Output directory for JSON/Markdown receipts and detailed pair telemetry |
