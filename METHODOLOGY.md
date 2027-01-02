# Benchmark Methodology

This document outlines the methodology used in this benchmark suite, ensuring that the tests are fair, transparent, and relevant to real-world application performance. Our goal is to move beyond simple, synthetic metrics and measure the user's perceived performance in high-stress scenarios.

## Core Principles

Our benchmarks are designed around two core principles that more accurately reflect the end-user experience.

### 1. Time to Valid State (TVS)

Instead of measuring the time to the first paint or when the JavaScript execution finishes, we measure the **Time to Valid State (TVS)**. This is the total time from the user's action (e.g., clicking a button to create 1 million grid rows) until the UI is fully rendered, stable, and accurately reflects the new application state.

For example, when creating a large number of rows, the TVS is measured from the initial click until the grid has rendered the new rows and the `aria-rowcount` attribute is updated to the correct number. This ensures we are measuring the complete, user-facing operation, not just an intermediate step.

### 2. High-Fidelity Scroll Measurement

Measuring scrolling performance is notoriously difficult. Simply checking `scrollTop` after a programmatic scroll does not guarantee that the new rows have been rendered and are visible to the user.

Our scrolling benchmarks use a **High-Fidelity Scroll Measurement** technique. After each programmatic scroll, we use a `MutationObserver` to wait until the grid's internal state is consistent with the new scroll position. We verify that the `aria-rowindex` of the first visible row matches the expected index based on the scroll position. This gives us a precise measurement of the "scroll paint lag"—the time it takes for the UI to catch up with the user's scroll input, which is a critical factor in perceived smoothness.

## Benchmark Scenarios

The benchmarks are divided into several key scenarios designed to test different aspects of framework performance.

### Interactive Grid Operations

These tests simulate common user interactions with a data grid, such as:
-   Creating a large number of rows (10k, 100k, 1M)
-   Updating a subset of rows
-   Selecting, swapping, and removing rows
-   Clearing all rows

### Big Data Grid Operations

This scenario focuses on the grid's ability to handle extremely large datasets (e.g., 100,000 rows and 200 columns, totaling 20 million cells) and perform operations like filtering and dynamic data changes.

### Scrolling Performance Under Duress

This test measures the grid's scrolling smoothness while a real-time data feed is simultaneously updating rows in the background. This simulates a worst-case scenario for UI responsiveness, revealing how well each framework can handle concurrent tasks without dropping frames or causing jank.

### First Readable Row on Narrow Screens (Opt-In Diagnostic)

Time to Valid State (TVS) measures interactive mutations after initial load, whereas cold-navigation startup on narrow mobile viewports can exhibit a substantial gap between browser **First Contentful Paint (FCP)**, **DOM row presence**, and the **first sampled frame where a human can actually read row 0's name**.

The opt-in diagnostic (`tests/narrow-screen-first-readable-row.spec.mjs`, invoked via `npm run benchmark:first-readable:narrow`) isolates this startup observation from the default scroll suites so timed scroll benchmarks collect no screenshots or extra events. It records three distinct signals on a common monotonic clock with explicit clock-calibration uncertainty:

1. **Browser FCP** (`first-contentful-paint` paint entry).
2. **First observed correct DOM row** (first non-empty row 0 `firstname` cell verified independently of the candidate image against the native App Worker `MainStore` in Neo or the passive `data.worker` payload in React).
3. **First sampled readable frame** (CDP `Page.startScreencast` lossless PNG frames started *before* navigation, matched across the full cell interior and text bounding box against the unobscured settled confirmation crop, keeping the preceding nonmatching frame and reporting the discrete sampling bracket `[precedingNonmatchingMs - clockUncertaintyMs, firstReadableFrameMs + clockUncertaintyMs]`).

#### Epistemic & Signal-Separation Safeguards

- **Conservative exact-crop witness:** An exact pixel match against the settled text crop is a conservative upper witness; a correct fallback font may have been human-readable earlier.
- **No center-point hit-test shortcut:** Full-cell and full-text crop verification rejects both opaque panels (such as the real 360 px settings drawer while DOM checks still pass) and partial covers that leave the geometric text center exposed.
- **Readability is not actionability:** Untimed transparent input-shield controls confirm that a byte-identical readable crop can still fail a real browser tap; readability and interaction (event source key and actual selection where supported) are reported as strictly separate signals.
- **Emulation and presentation boundaries:** Results come from headless Chromium desktop viewport emulation (`360 × 800`, `390 × 844`, `1280 × 720` CSS px) using sampled compositor PNG frames—not real mobile hardware, mobile GPU queues, or physical display scanout. Any missing attempt, skipped frame, unsupported metric, or overlapping uncertainty interval between arms forbids awarding a winner (`inconclusive`).

### Multi-Isolate JS Heap Observation (Big Data)

Timing benchmarks do not show what remains in JavaScript memory while a 100,000-row Grid stays open or after its dataset is replaced. Measuring only the main document (`page`) isolate is structurally misleading for multi-threaded architectures because worker-resident data stores (such as Neo's App Worker and Data Worker, or React's data generator worker) hold live JS heap outside the page target.

Our opt-in Big Data heap diagnostic follows five methodological rules:

1. **Whole-Context Multi-Isolate Accounting:** Using Chromium DevTools Protocol (`tests/utils/cdp-heap-helpers.mjs`, shared with multi-window benchmarks, extended by `tests/utils/big-data-heap-helpers.mjs`) scoped strictly to a single fresh browser context per arm, the observer discovers and attaches to every page and worker in that context (including the optional VDom Worker when enabled), deduplicates `Runtime.getHeapUsage` (`usedSize`) strictly by V8 `Runtime.getIsolateId`, and detaches every CDP session in `finally`. Every report publishes both `allIsolates` and `pageOnly` figures side by side so the effect of excluding workers is explicit.
2. **Paired Same-Document Grow/Shrink Cycles:** Each arm runs in a fresh headless browser with alternating arm order across passes and pairs. Within a single surviving document, native UI controls establish `1,000 × 50`, move to `1,000 × 200`, and twice grow to `100,000 × 200` and return to `1,000 × 200` (preserving production builds, original data generators, and Turbo Mode lazy records). The runner verifies that Neo's built bundle `engine-provenance.json` version matches `apps/bigData/neo/package.json` before measuring. At every checkpoint, bounded scalar reads verify ARIA dimensions, actual owning population, and a settled visible row against the owning data.
3. **Strict Separation of Unforced and Forced-GC Passes:** Unforced continuous polling (default 40 ms spacing) runs in its own pass with zero forced garbage collection (`HeapProfiler.collectGarbage` is never invoked in unforced or timing passes). A separate forced-GC pass in a fresh browser runs two `HeapProfiler.collectGarbage` rounds per distinct isolate at settled checkpoints to separate transient allocation noise from retained live objects.
4. **Uncertainty, Phase Integrity, and Non-Zero Failure Semantics:** Every isolate request records its send and reply timestamps on one monotonic observer clock. Phase identity is checked at both boundaries of every sample; mixed-phase samples are excluded from sums, and any missing expected worker (at a checkpoint OR during polled intervals between checkpoints), duplicate worker, or dimension mismatch marks the run `inconclusive` (never coerced to `0` or a winning result). A run that throws partway through still writes its collected partial report and failure reason. Sampled maxima report read span and a `<= 100 ms` span-filtered sensitivity figure—discrete sampling reports observed lower bounds and cannot support a true continuous peak claim.
5. **Explicit Ownership, Lifecycle Separation, and Metric Scope:** Every checkpoint records `mounted` and `dataOwner` (`grid-owned-store`, `app-state`, `external-owner`, or `none`). Data shrink (`shrink-replace-data`), component removal (`component-remove`), retention/release by an external owner (`external-owner-release`), and `page-close` are kept strictly distinct; closing a tab never substitutes for shrinking or releasing data. Arms whose production harness cannot unmount the Grid independently inside a surviving shell mark the lifecycle phase `unsupported`. JS heap `usedSize` is kept strictly separate from OS process memory/RSS, TypedArray/ArrayBuffer backing stores, WebAssembly linear memory, and memory-leak verdicts.
