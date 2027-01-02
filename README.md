# A Modern Benchmark Suite for Frontend Frameworks & Libraries

This repository hosts a modern performance benchmark suite designed to test the limits of front-end JavaScript frameworks. The showcases focus on scenarios involving high-frequency updates, heavy background computations, and sustained UI interactivity under load—areas critical for complex, data-intensive applications.

## Philosophy and Goals

Our goal is to create a fair, transparent, and community-driven environment for comparing different architectural approaches to front-end development. We aim to explore questions like:

- How do different frameworks maintain UI fluidity (e.g., 60 FPS) while processing thousands of real-time updates?
- What are the performance trade-offs between main-thread and worker-based architectures in complex, interactive applications?

We are committed to using established best practices for each framework to ensure the comparisons are meaningful and accurate.

## Documentation

-   **[Benchmark Methodology](./METHODOLOGY.md)**: Explains the "why" behind our benchmark design, including our "Time to Valid State" and "High-Fidelity Scroll Measurement" concepts.
-   **[Reproducing the Benchmarks](./REPRODUCIBILITY.md)**: Provides clear, step-by-step instructions on how to clone the repo, install dependencies, and run the benchmarks yourself.

## Call for Contributions

This is a community project. We welcome and encourage contributions, especially for implementing the benchmark scenarios in frameworks like **React, Solid, Svelte, Vue, and others**. If you are an expert in a particular framework, your help in building a high-quality, optimized implementation is invaluable.

Please see the [.github/EPIC-Performance-Showcases.md](.github/EPIC-Performance-Showcases.md) file for the technical specifications of the benchmark scenarios.

## Benchmark Harness

The harness is built with [Playwright](https://playwright.dev/) and is responsible for:
- Launching the showcase applications in a consistent environment.
- Automating user interactions to trigger specific performance tests.
- Recording videos and performance traces for analysis.
- Extracting key performance metrics using the browser's `performance` API.
- Generating structured reports with the benchmark results.

## Getting Started

For detailed instructions on how to set up the project and run the benchmarks, please see the **[Reproducing the Benchmarks](./REPRODUCIBILITY.md)** guide.

## Results

The raw output from Playwright (videos, traces) is generated in the `test-results/` and `playwright-report/` directories.

The summarized, version-controlled benchmark reports are generated in the root directory when you run the report generation scripts:
- **[Combined Big Data Showdown (`COMBINED_BIG_DATA_REPORT.md`)](./COMBINED_BIG_DATA_REPORT.md)**: Head-to-head comparison of published `neo.mjs` (latest committed report: `14.2.0` in [`reports/big-data-2026-12-11.json`](./reports/big-data-2026-12-11.json); no manual engine patches required) vs. `React 19.1.1 + AG Grid Community 36.2.0` (`animateRows={false}`, `vite preview`).
- **[Neo.mjs Big Data Results (`BENCHMARK_RESULTS_NEO_BIG_DATA.md`)](./BENCHMARK_RESULTS_NEO_BIG_DATA.md)**
- **[React + AG Grid Big Data Results (`BENCHMARK_RESULTS_REACT_BIG_DATA.md`)](./BENCHMARK_RESULTS_REACT_BIG_DATA.md)**
- **[Scrolling Suite Results (`BENCHMARK_RESULTS_NEO.md` / `BENCHMARK_RESULTS_REACT.md` / `BENCHMARK_RESULTS_SOLID.md`)](./BENCHMARK_RESULTS_NEO.md)** — *(Historical August 2025 reports; printed success rates are unmeasured/biased due to a placeholder-check & timeout bug tracked in [#86](https://github.com/neomjs/benchmarks/issues/86) — do not cite those rates until `#86` lands and the suite is re-run.)*

### Latest Big Data Highlights (Chromium Production, 5-Run Average, Apple M5 Max, `neo.mjs 14.2.0`)

| Scenario | Neo.mjs | React + AG Grid | Neo.mjs Advantage / Notes |
|:---|---:|---:|:---|
| **Change Columns 50 → 200 (100k rows, UI Update)** | **136.42 ms** | 1183.56 ms | **8.7x faster** (`0.00 ms` Long-Task block vs. `365.80 ms`) |
| **Change Rows 1,000 → 100,000 (UI Update)** | **101.48 ms** | 385.14 ms | **3.8x faster** (`0.00 ms` Long-Task block vs. `72.80 ms`) |
| **Change Columns 50 → 75 (1k rows, UI Update)** | **24.22 ms** | 37.72 ms | **1.6x faster** (`16.74 ms` Max RAF vs. `28.91 ms`) |
| **Change Rows 1,000 → 5,000 (UI Update)** | 27.80 ms | **27.50 ms** | 1.0× slower (`16.72 ms` Max RAF vs. `26.71 ms`) |
| **filter-grid (first)** | **22.38 ms** | 44.12 ms | **2.0x faster** (`16.68 ms` Max RAF vs. `24.86 ms`) |
| **scroll-vertical-100k (8 render-gated hops)** | 296.06 ms | 129.44 ms | 2.3× slower — AG Grid reaches target 2.3× sooner (`0.00 ms` Long-Task block, `16.80 ms` vs. `16.74 ms` Max RAF) |
| **scroll-horizontal-200-cols (8 render-gated hops)** | 256.52 ms | 134.60 ms | 1.9× slower — AG Grid reaches target 1.9× sooner (`0.00 ms` Long-Task block, `16.74 ms` vs. `16.78 ms` Max RAF) |
| **scroll-diagonal-2d (8 render-gated hops)** | 270.56 ms | 133.50 ms | 2.0× slower — AG Grid reaches target 2.0× sooner (`0.00 ms` Long-Task block, `16.72 ms` vs. `16.76 ms` Max RAF) |

### Big Data Multi-Isolate JS Heap at `100,000 × 200` (Post-GC Only, Chromium `156`, Apple M5 Max)

Measuring only the page's own JS heap (`performance.memory` / single-target CDP) reports **2.35 MiB** for Neo and reverses the comparison, because Neo's `Grid` Store and rows live in the App Worker while React + AG Grid hold live rows in the page isolate. The table below sums V8 `Runtime.getHeapUsage` (`usedSize`) across every distinct isolate after two per-isolate GC collections (`npm run test:big-data-heap`; uncollected pre-GC values are omitted because they reflect dead transient garbage rather than retained live rows):

| Arm (Production Build) | Page Isolate | App / Data Worker(s) | All Isolates (`100,000 × 200`, Cycle 1 / 2) | Return to `1,000 × 200` (Cycle 1 / 2) |
|:---|---:|---:|---:|---:|
| **Neo.mjs `14.3.0`** (published) | 2.35 / 2.36 MiB | 609.87 + 0.76 / 610.30 + 0.79 MiB | **612.98 / 613.45 MiB** | 18.43 / 18.60 MiB |
| **React `19.1.1` + AG Grid `36.2.0`** | 114.28 / 114.43 MiB | 0.27 / 0.34 MiB | **114.56 / 114.78 MiB** | 11.83 / 12.05 MiB |

**Why published `14.3.0` holds ~613 MiB here:** `apps/bigData/neo`'s `generateData()` builds 200-field rows incrementally inside the App Worker (`record['number' + col] = ...`), which puts every row in V8 dictionary mode (~6 KB/row), whereas React generates rows in a worker and sends them across `postMessage`, producing compact fast-mode copies (~1.1 KB/row). Moving Neo's row generation across the Data Worker + fixing `Store#assignInternalId` dictionary fallback (`#79`, `neomjs/neo#25741`, `#82` for `neo.mjs 14.4.0`) drops Neo's post-GC App Worker to **93.42 MiB** (**96.51 MiB** all isolates vs. React's **114.55 MiB**), which will be republished in the official paired table once `14.4.0` ships on npm.

See the [Reproducing the Benchmarks](./REPRODUCIBILITY.md) guide for full instructions on running the suites locally.
