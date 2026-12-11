# Big Data Showdown: Neo.mjs vs. React + AG Grid

## Executive Summary
This comparison measures grid updates, filtering, and render-gated scroll in the Neo.mjs and React + AG Grid Community production apps. The mutation tables distinguish total time to valid DOM from UI update time. The frame and Long Task tables report main-thread responsiveness.

Neo runs Grid and VDOM updates in the App Worker with `useVdomWorker: false`. Main applies the resulting DOM deltas.

The [run receipts](reports/big-data-2026-12-11.json) retain the numeric samples, run order, test outcomes, and host load for the comparison.

---

## Comparative Performance Analysis (UI Update Times)
Here, we compare the average production mode `UI Update Time` in milliseconds (ms). The UI phase can include scheduling, layout, and rendering. Lower is better.

### Change Columns from 50 to 200 (with 100k rows)
| Browser | Neo.mjs UI Time (ms) | React AG Grid UI Time (ms) | Comparison |
|:---|---:|---:|:---:|
| **Chromium** | **136.42** | 1183.56 | **8.7x faster** |

### Change Rows from 1,000 to 100,000
| Browser | Neo.mjs UI Time (ms) | React AG Grid UI Time (ms) | Comparison |
|:---|---:|---:|:---:|
| **Chromium** | **101.48** | 385.14 | **3.8x faster** |

### Change Columns from 50 to 75
| Browser | Neo.mjs UI Time (ms) | React AG Grid UI Time (ms) | Comparison |
|:---|---:|---:|:---:|
| **Chromium** | **24.22** | 37.72 | **1.6x faster** |

### Change Rows from 1,000 to 5,000
| Browser | Neo.mjs UI Time (ms) | React AG Grid UI Time (ms) | Comparison |
|:---|---:|---:|:---:|
| **Chromium** | 27.80 | 27.50 | 1.0× slower |

## Interactive Filtering Performance (Total Time to Valid State)
Average production mode `Total Time` in milliseconds (ms) across consecutive filter operations on the active dataset. Lower is better.

| Operation | Browser | Neo.mjs (ms) | React AG Grid (ms) | Comparison |
|:---|:---|---:|---:|:---:|
| **filter-grid (first)** | **Chromium** | **22.38** | 44.12 | **2.0x faster** |
| **filter-grid (second)** | **Chromium** | **16.12** | 21.36 | **1.3x faster** |
| **filter-grid (clear)** | **Chromium** | 16.70 | 14.88 | 1.1× slower |

## 2D Scrolling Performance on 100k Rows × 200 Columns (8 Render-Gated Hops)
Average production-mode total time in milliseconds for eight sequential render-gated jumps on the 100,000-row × 200-column grid. The three trajectories measure vertical, horizontal, and diagonal scroll. Lower is better.

| Scroll Trajectory | Browser | Neo.mjs (ms) | React AG Grid (ms) | Comparison |
|:---|:---|---:|---:|:---:|
| **scroll-vertical-100k** | **Chromium** | 296.06 | 129.44 | 2.3× slower |
| **scroll-horizontal-200-cols** | **Chromium** | 256.52 | 134.60 | 1.9× slower |
| **scroll-diagonal-2d** | **Chromium** | 270.56 | 133.50 | 2.0× slower |

## Main-Thread Responsiveness Probe (Max RAF Delta & Long-Task Blocking)
Measured concurrently via `requestAnimationFrame` delta tracking and `PerformanceObserver({ type: 'longtask' })` while the grid processes large data updates and 2D scrolling (`16.7 ms` = 60fps; `0 ms` means the probe recorded zero Long Task blocking).

| Scenario | Browser | Neo.mjs Max RAF (ms) | React AG Grid Max RAF (ms) | Neo.mjs Long-Task Block (ms) | React AG Grid Long-Task Block (ms) |
|:---|:---|---:|---:|---:|---:|
| **Change Columns from 50 to 200 (with 100k rows)** | **Chromium** | **16.80** | 400.02 | **0.00** | 365.80 |
| **Change Rows from 1,000 to 100,000** | **Chromium** | **16.74** | 116.70 | **0.00** | 72.80 |
| **Change Columns from 50 to 75** | **Chromium** | **16.74** | 28.91 | **0.00** | 0.00 |
| **Change Rows from 1,000 to 5,000** | **Chromium** | **16.72** | 26.71 | **0.00** | 0.00 |
| **filter-grid (first)** | **Chromium** | **16.68** | 24.86 | **0.00** | 0.00 |
| **filter-grid (second)** | **Chromium** | **14.82** | 25.84 | **0.00** | 0.00 |
| **filter-grid (clear)** | **Chromium** | **15.32** | 19.78 | **0.00** | 0.00 |
| **scroll-vertical-100k** | **Chromium** | **16.80** | 16.74 | **0.00** | 0.00 |
| **scroll-horizontal-200-cols** | **Chromium** | **16.74** | 16.78 | **0.00** | 0.00 |
| **scroll-diagonal-2d** | **Chromium** | **16.72** | 16.76 | **0.00** | 0.00 |

---
# Detailed Side-by-Side Results

## Change Columns from 50 to 200 (with 100k rows)

| Browser | Mode | Framework | Total Time (ms) | UI Update Time (ms) |
| :--- | :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 1169.10 ± 109.34 | 136.42 ± 19.34 |
| Chromium | prod | React + AG Grid | 2058.72 ± 83.09 | 1183.56 ± 45.85 |

## Change Columns from 50 to 200 (with 100k rows) (Long Task Block)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 0.00 ± 0.00 |
| Chromium | prod | React + AG Grid | 365.80 ± 10.65 |

## Change Columns from 50 to 200 (with 100k rows) (Max RAF Delta)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 16.80 ± 0.00 |
| Chromium | prod | React + AG Grid | 400.02 ± 10.53 |

## Change Columns from 50 to 75

| Browser | Mode | Framework | Total Time (ms) | UI Update Time (ms) |
| :--- | :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 103.90 ± 16.17 | 24.22 ± 7.02 |
| Chromium | prod | React + AG Grid | 53.32 ± 10.18 | 37.72 ± 18.83 |

## Change Columns from 50 to 75 (Long Task Block)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 0.00 ± 0.00 |
| Chromium | prod | React + AG Grid | 0.00 ± 0.00 |

## Change Columns from 50 to 75 (Max RAF Delta)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 16.74 ± 0.05 |
| Chromium | prod | React + AG Grid | 28.91 ± 2.97 |

## Change Rows from 1,000 to 100,000

| Browser | Mode | Framework | Total Time (ms) | UI Update Time (ms) |
| :--- | :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 365.96 ± 24.14 | 101.48 ± 4.76 |
| Chromium | prod | React + AG Grid | 593.98 ± 49.56 | 385.14 ± 37.28 |

## Change Rows from 1,000 to 100,000 (Long Task Block)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 0.00 ± 0.00 |
| Chromium | prod | React + AG Grid | 72.80 ± 4.87 |

## Change Rows from 1,000 to 100,000 (Max RAF Delta)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 16.74 ± 0.05 |
| Chromium | prod | React + AG Grid | 116.70 ± 25.91 |

## Change Rows from 1,000 to 5,000

| Browser | Mode | Framework | Total Time (ms) | UI Update Time (ms) |
| :--- | :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 80.64 ± 5.92 | 27.80 ± 3.26 |
| Chromium | prod | React + AG Grid | 61.86 ± 12.83 | 27.50 ± 4.92 |

## Change Rows from 1,000 to 5,000 (Long Task Block)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 0.00 ± 0.00 |
| Chromium | prod | React + AG Grid | 0.00 ± 0.00 |

## Change Rows from 1,000 to 5,000 (Max RAF Delta)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 16.72 ± 0.04 |
| Chromium | prod | React + AG Grid | 26.71 ± 6.22 |

## filter-grid (clear)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 16.70 ± 0.23 |
| Chromium | prod | React + AG Grid | 14.88 ± 2.90 |

## filter-grid (clear) (Long Task Block)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 0.00 ± 0.00 |
| Chromium | prod | React + AG Grid | 0.00 ± 0.00 |

## filter-grid (clear) (Max RAF Delta)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 15.32 ± 0.22 |
| Chromium | prod | React + AG Grid | 19.78 ± 4.76 |

## filter-grid (first)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 22.38 ± 1.46 |
| Chromium | prod | React + AG Grid | 44.12 ± 14.53 |

## filter-grid (first) (Long Task Block)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 0.00 ± 0.00 |
| Chromium | prod | React + AG Grid | 0.00 ± 0.00 |

## filter-grid (first) (Max RAF Delta)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 16.68 ± 0.04 |
| Chromium | prod | React + AG Grid | 24.86 ± 5.48 |

## filter-grid (second)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 16.12 ± 0.48 |
| Chromium | prod | React + AG Grid | 21.36 ± 11.15 |

## filter-grid (second) (Long Task Block)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 0.00 ± 0.00 |
| Chromium | prod | React + AG Grid | 0.00 ± 0.00 |

## filter-grid (second) (Max RAF Delta)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 14.82 ± 0.32 |
| Chromium | prod | React + AG Grid | 25.84 ± 8.41 |

## highbuf-50x20-filter20-longtask

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 0.00 ± 0.00 |

## highbuf-50x20-filter20-max-raf

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 66.68 ± 66.61 |

## highbuf-50x20-filter20-max-step-tvs

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 310.36 ± 129.30 |

## highbuf-50x20-filter20-mean-step-tvs

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 166.66 ± 34.88 |

## highbuf-50x20-peak-dom-nodes

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 7200.00 ± 0.00 |

## highbuf-50x20-scroll20-longtask

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 443.60 ± 206.32 |

## highbuf-50x20-scroll20-max-hop-tvs

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 348.10 ± 88.67 |

## highbuf-50x20-scroll20-max-raf

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 111.60 ± 22.37 |

## highbuf-50x20-scroll20-mean-hop-tvs

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 227.33 ± 34.51 |

## highbuf-50x20-stream-flights-per-sec

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 35.02 ± 2.53 |

## highbuf-50x20-stream-fps

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 54.80 ± 3.60 |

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
| Chromium | prod | Neo.mjs | 270.56 ± 6.29 |
| Chromium | prod | React + AG Grid | 133.50 ± 1.55 |

## scroll-diagonal-2d (Long Task Block)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 0.00 ± 0.00 |
| Chromium | prod | React + AG Grid | 0.00 ± 0.00 |

## scroll-diagonal-2d (Max RAF Delta)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 16.72 ± 0.04 |
| Chromium | prod | React + AG Grid | 16.76 ± 0.05 |

## scroll-diagonal-2d-under-stream

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 398.78 ± 8.28 |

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
| Chromium | prod | Neo.mjs | 24.40 ± 2.58 |

## scroll-diagonal-2d-under-stream-main-msgs

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 84.80 ± 5.15 |

## scroll-horizontal-200-cols

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 256.52 ± 7.29 |
| Chromium | prod | React + AG Grid | 134.60 ± 0.69 |

## scroll-horizontal-200-cols (Long Task Block)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 0.00 ± 0.00 |
| Chromium | prod | React + AG Grid | 0.00 ± 0.00 |

## scroll-horizontal-200-cols (Max RAF Delta)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 16.74 ± 0.05 |
| Chromium | prod | React + AG Grid | 16.78 ± 0.04 |

## scroll-vertical-100k

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 296.06 ± 45.61 |
| Chromium | prod | React + AG Grid | 129.44 ± 3.20 |

## scroll-vertical-100k (Long Task Block)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 0.00 ± 0.00 |
| Chromium | prod | React + AG Grid | 0.00 ± 0.00 |

## scroll-vertical-100k (Max RAF Delta)

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 16.80 ± 0.00 |
| Chromium | prod | React + AG Grid | 16.74 ± 0.05 |

## stream-100k-x-200-flights-per-sec

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 111.79 ± 8.06 |

## stream-100k-x-200-fps

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 59.60 ± 0.80 |

## stream-100k-x-200-long-frames

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 0.00 ± 0.00 |

## stream-100k-x-200-main-msgs

| Browser | Mode | Framework | Total Time (ms) |
| :--- | :--- | :--- | :--- |
| Chromium | prod | Neo.mjs | 883.20 ± 199.04 |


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
| Browser used | Chromium Headless Shell 156.0.8078.4 |
| Host one-minute load before runs | Neo 5.95–13.22, AG Grid 6.34–12.68 |
| Production pairs | 5 |

## Library Versions

| Library    | Version     |
|------------|-------------|
| Neo.mjs    | 14.2.0 |
| React      | 19.1.1 |
| AG Grid Community / React | 36.2.0 |

## Browser Versions

| Browser    | Version     |
|------------|-------------|
| Chrome     | Chromium Headless Shell 156.0.8078.4 |

---
*This file is auto-generated on Fri, 11 Dec 2026 16:20:31 GMT. Do not edit manually.*