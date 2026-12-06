# Big Data Showdown: Neo.mjs vs. React + AG Grid

## Executive Summary
This comparison measures grid updates, filtering, and render-gated scroll in the Neo.mjs and React + AG Grid Community production apps. The mutation tables distinguish total time to valid DOM from UI update time. The frame and Long Task tables report main-thread responsiveness.

Neo runs Grid and VDOM updates in the App Worker with `useVdomWorker: false`. Main applies the resulting DOM deltas.

The [run receipts](reports/big-data-2026-12-06.json) retain the numeric samples, run order, test outcomes, and host load for the comparison.

---

## Comparative Performance Analysis (UI Update Times)
Here, we compare the average production mode `UI Update Time` in milliseconds (ms). The UI phase can include scheduling, layout, and rendering. Lower is better.

### Change Columns from 50 to 200 (with 100k rows)
| Browser | Neo.mjs UI Time (ms) | React AG Grid UI Time (ms) | Comparison |
|:---|---:|---:|:---:|
| **Chromium** | **129.44** | 1211.38 | **9.4x faster** |

### Change Rows from 1,000 to 100,000
| Browser | Neo.mjs UI Time (ms) | React AG Grid UI Time (ms) | Comparison |
|:---|---:|---:|:---:|
| **Chromium** | **100.32** | 347.66 | **3.5x faster** |

### Change Columns from 50 to 75
| Browser | Neo.mjs UI Time (ms) | React AG Grid UI Time (ms) | Comparison |
|:---|---:|---:|:---:|
| **Chromium** | 28.10 | 24.36 | 1.2× slower |

### Change Rows from 1,000 to 5,000
| Browser | Neo.mjs UI Time (ms) | React AG Grid UI Time (ms) | Comparison |
|:---|---:|---:|:---:|
| **Chromium** | 30.64 | 28.88 | 1.1× slower |

## Interactive Filtering Performance (Total Time to Valid State)
Average production mode `Total Time` in milliseconds (ms) across consecutive filter operations on the active dataset. Lower is better.

| Operation | Browser | Neo.mjs (ms) | React AG Grid (ms) | Comparison |
|:---|:---|---:|---:|:---:|
| **filter-grid (first)** | **Chromium** | **19.44** | 29.64 | **1.5x faster** |
| **filter-grid (second)** | **Chromium** | 16.20 | 12.74 | 1.3× slower |
| **filter-grid (clear)** | **Chromium** | 16.86 | 12.92 | 1.3× slower |

## 2D Scrolling Performance on 100k Rows × 200 Columns (8 Render-Gated Hops)
Average production-mode total time in milliseconds for eight sequential render-gated jumps on the 100,000-row × 200-column grid. The three trajectories measure vertical, horizontal, and diagonal scroll. Lower is better.

| Scroll Trajectory | Browser | Neo.mjs (ms) | React AG Grid (ms) | Comparison |
|:---|:---|---:|---:|:---:|
| **scroll-vertical-100k** | **Chromium** | 273.44 | 132.12 | 2.1× slower |
| **scroll-horizontal-200-cols** | **Chromium** | 253.34 | 134.76 | 1.9× slower |
| **scroll-diagonal-2d** | **Chromium** | 364.96 | 134.36 | 2.7× slower |

## Main-Thread Responsiveness Probe (Max RAF Delta & Long-Task Blocking)
Measured concurrently via `requestAnimationFrame` delta tracking and `PerformanceObserver({ type: 'longtask' })` while the grid processes large data updates and 2D scrolling (`16.7 ms` = 60fps; `0 ms` means the probe recorded zero Long Task blocking).

| Scenario | Browser | Neo.mjs Max RAF (ms) | React AG Grid Max RAF (ms) | Neo.mjs Long-Task Block (ms) | React AG Grid Long-Task Block (ms) |
|:---|:---|---:|---:|---:|---:|
| **Change Columns from 50 to 200 (with 100k rows)** | **Chromium** | **16.80** | 422.54 | **0.00** | 378.20 |
| **Change Rows from 1,000 to 100,000** | **Chromium** | **16.74** | 119.70 | **0.00** | 63.80 |
| **Change Columns from 50 to 75** | **Chromium** | **16.70** | 27.34 | **0.00** | 0.00 |
| **Change Rows from 1,000 to 5,000** | **Chromium** | **16.70** | 22.90 | **0.00** | 0.00 |
| **filter-grid (first)** | **Chromium** | **15.44** | 25.91 | **0.00** | 0.00 |
| **filter-grid (second)** | **Chromium** | **14.44** | 22.12 | **0.00** | 0.00 |
| **filter-grid (clear)** | **Chromium** | **14.88** | 18.42 | **0.00** | 0.00 |
| **scroll-vertical-100k** | **Chromium** | **16.76** | 16.72 | **0.00** | 0.00 |
| **scroll-horizontal-200-cols** | **Chromium** | **16.74** | 16.72 | **0.00** | 0.00 |
| **scroll-diagonal-2d** | **Chromium** | **16.76** | 16.72 | **0.00** | 0.00 |

---
# Detailed Side-by-Side Results

## Change Columns from 50 to 200 (with 100k rows)

| Browser | Mode | Framework | Total Time (ms) | UI Update Time (ms) |
| :--- | :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 1095.50 ± 86.86 | 129.44 ± 10.49 |
| Chromium | prod | React + AG Grid | 2070.16 ± 351.88 | 1211.38 ± 237.27 |

## Change Columns from 50 to 200 (with 100k rows) (Long Task Block)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 0.00 ± 0.00 |
| Chromium | prod | React + AG Grid | 378.20 ± 92.75 |

## Change Columns from 50 to 200 (with 100k rows) (Max RAF Delta)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 16.80 ± 0.00 |
| Chromium | prod | React + AG Grid | 422.54 ± 91.12 |

## Change Columns from 50 to 75

| Browser | Mode | Framework | Total Time (ms) | UI Update Time (ms) |
| :--- | :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 96.66 ± 1.70 | 28.10 ± 1.49 |
| Chromium | prod | React + AG Grid | 31.54 ± 3.14 | 24.36 ± 3.78 |

## Change Columns from 50 to 75 (Long Task Block)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 0.00 ± 0.00 |
| Chromium | prod | React + AG Grid | 0.00 ± 0.00 |

## Change Columns from 50 to 75 (Max RAF Delta)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 16.70 ± 0.00 |
| Chromium | prod | React + AG Grid | 27.34 ± 3.84 |

## Change Rows from 1,000 to 100,000

| Browser | Mode | Framework | Total Time (ms) | UI Update Time (ms) |
| :--- | :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 341.30 ± 17.02 | 100.32 ± 8.12 |
| Chromium | prod | React + AG Grid | 536.14 ± 31.55 | 347.66 ± 23.17 |

## Change Rows from 1,000 to 100,000 (Long Task Block)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 0.00 ± 0.00 |
| Chromium | prod | React + AG Grid | 63.80 ± 7.63 |

## Change Rows from 1,000 to 100,000 (Max RAF Delta)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 16.74 ± 0.05 |
| Chromium | prod | React + AG Grid | 119.70 ± 31.72 |

## Change Rows from 1,000 to 5,000

| Browser | Mode | Framework | Total Time (ms) | UI Update Time (ms) |
| :--- | :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 82.62 ± 3.21 | 30.64 ± 1.06 |
| Chromium | prod | React + AG Grid | 43.34 ± 1.93 | 28.88 ± 1.18 |

## Change Rows from 1,000 to 5,000 (Long Task Block)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 0.00 ± 0.00 |
| Chromium | prod | React + AG Grid | 0.00 ± 0.00 |

## Change Rows from 1,000 to 5,000 (Max RAF Delta)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 16.70 ± 0.00 |
| Chromium | prod | React + AG Grid | 22.90 ± 2.63 |

## filter-grid (clear)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 16.86 ± 0.24 |
| Chromium | prod | React + AG Grid | 12.92 ± 1.02 |

## filter-grid (clear) (Long Task Block)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 0.00 ± 0.00 |
| Chromium | prod | React + AG Grid | 0.00 ± 0.00 |

## filter-grid (clear) (Max RAF Delta)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 14.88 ± 0.25 |
| Chromium | prod | React + AG Grid | 18.42 ± 4.31 |

## filter-grid (first)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 19.44 ± 2.86 |
| Chromium | prod | React + AG Grid | 29.64 ± 1.90 |

## filter-grid (first) (Long Task Block)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 0.00 ± 0.00 |
| Chromium | prod | React + AG Grid | 0.00 ± 0.00 |

## filter-grid (first) (Max RAF Delta)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 15.44 ± 1.51 |
| Chromium | prod | React + AG Grid | 25.91 ± 2.49 |

## filter-grid (second)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 16.20 ± 0.36 |
| Chromium | prod | React + AG Grid | 12.74 ± 1.71 |

## filter-grid (second) (Long Task Block)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 0.00 ± 0.00 |
| Chromium | prod | React + AG Grid | 0.00 ± 0.00 |

## filter-grid (second) (Max RAF Delta)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 14.44 ± 0.42 |
| Chromium | prod | React + AG Grid | 22.12 ± 3.44 |

## highbuf-50x20-filter20-longtask

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 4.20 ± 4.62 |

## highbuf-50x20-filter20-max-raf

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 46.66 ± 6.65 |

## highbuf-50x20-filter20-max-step-tvs

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 221.86 ± 15.44 |

## highbuf-50x20-filter20-mean-step-tvs

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 131.18 ± 12.96 |

## highbuf-50x20-peak-dom-nodes

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 7200.00 ± 0.00 |

## highbuf-50x20-scroll20-longtask

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 415.80 ± 233.24 |

## highbuf-50x20-scroll20-max-hop-tvs

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 356.96 ± 67.19 |

## highbuf-50x20-scroll20-max-raf

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 131.22 ± 46.86 |

## highbuf-50x20-scroll20-mean-hop-tvs

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 226.95 ± 27.56 |

## highbuf-50x20-stream-flights-per-sec

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 41.92 ± 1.08 |

## highbuf-50x20-stream-fps

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 50.00 ± 4.15 |

## highbuf-50x20-stream-long-frames

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 0.00 ± 0.00 |

## highbuf-50x20-stream-vnode-relays

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 0.00 ± 0.00 |

## scroll-diagonal-2d

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 364.96 ± 6.09 |
| Chromium | prod | React + AG Grid | 134.36 ± 2.48 |

## scroll-diagonal-2d (Long Task Block)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 0.00 ± 0.00 |
| Chromium | prod | React + AG Grid | 0.00 ± 0.00 |

## scroll-diagonal-2d (Max RAF Delta)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 16.76 ± 0.05 |
| Chromium | prod | React + AG Grid | 16.72 ± 0.04 |

## scroll-diagonal-2d-under-stream

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 554.18 ± 22.67 |

## scroll-diagonal-2d-under-stream (Long Task Block)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 0.00 ± 0.00 |

## scroll-diagonal-2d-under-stream (Max RAF Delta)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 16.78 ± 0.04 |

## scroll-diagonal-2d-under-stream-flights

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 39.80 ± 2.48 |

## scroll-diagonal-2d-under-stream-main-msgs

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 115.60 ± 4.96 |

## scroll-horizontal-200-cols

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 253.34 ± 15.06 |
| Chromium | prod | React + AG Grid | 134.76 ± 0.29 |

## scroll-horizontal-200-cols (Long Task Block)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 0.00 ± 0.00 |
| Chromium | prod | React + AG Grid | 0.00 ± 0.00 |

## scroll-horizontal-200-cols (Max RAF Delta)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 16.74 ± 0.05 |
| Chromium | prod | React + AG Grid | 16.72 ± 0.04 |

## scroll-vertical-100k

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 273.44 ± 0.36 |
| Chromium | prod | React + AG Grid | 132.12 ± 4.69 |

## scroll-vertical-100k (Long Task Block)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 0.00 ± 0.00 |
| Chromium | prod | React + AG Grid | 0.00 ± 0.00 |

## scroll-vertical-100k (Max RAF Delta)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 16.76 ± 0.05 |
| Chromium | prod | React + AG Grid | 16.72 ± 0.04 |

## stream-100k-x-200-flights-per-sec

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 118.68 ± 2.04 |

## stream-100k-x-200-fps

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 60.00 ± 0.00 |

## stream-100k-x-200-long-frames

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 0.00 ± 0.00 |

## stream-100k-x-200-main-msgs

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 996.40 ± 11.34 |


The data is aggregated over **5 run(s)**.

## System Information

| Property   | Value       |
|------------|-------------|
| OS Name    | macOS |
| OS Version | 27.2.1 |
| CPU Model  | Apple M5 Max |
| CPU Cores  | 18 |
| Total RAM  | 128GB |
| Node.js    | v25.9.0 |
| Playwright | 1.64.1 |
| Platform   | darwin |
| Architecture | arm64 |
| Browser used | Chromium Headless Shell 156.0.8078.4 (Playwright revision 1248) |
| Host one-minute load before runs | Neo 7.83–8.45, AG Grid 7.52–8.62 |
| Production pairs | 5 |

## Library Versions

| Library    | Version     |
|------------|-------------|
| Neo.mjs    | 14.1.0 |
| React      | 19.1.1 |
| AG Grid Community / React | 36.2.0 |

## Browser Versions

| Browser    | Version     |
|------------|-------------|
| Chrome     | Chromium Headless Shell 156.0.8078.4 (Playwright revision 1248) |

---
*This file is auto-generated on Sun, 06 Dec 2026 04:01:16 GMT. Do not edit manually.*