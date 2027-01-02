/**
 * @summary Paired alternating OffscreenCanvas Worker + 100k Grid contention benchmark comparing
 * Neo.mjs (`apps/suites/neo/apps/canvasGrid`) against React main-thread Canvas + AG Grid
 * (`apps/suites/react/apps/canvasGrid`) on the shared benchmark floor (static server, paired stats,
 * quiet-host check, measured DOM parity, framework version verification, untimed composited crop-hash
 * visibility checks, opaque-cover/frozen negative controls, and honest JSON + Markdown receipts).
 */
import {chromium, expect, test} from '@playwright/test';
import crypto                   from 'node:crypto';
import fs                       from 'node:fs';
import os                       from 'node:os';
import path                     from 'node:path';
import {fileURLToPath}          from 'node:url';
import {
    DATASET_CONTRACT,
    getDatasetContractSummary,
    getExpectedFilterResult,
    getRow
} from '../../apps/suites/shared/canvasGrid/dataset.mjs';
import {SCENE_CONTRACT} from '../../apps/suites/shared/canvasGrid/sceneRenderer.mjs';
import {
    assertMatchingFrameworkVersions,
    assertQuietHost,
    buildReceipt,
    collectFrameworkVersions,
    collectHostMetadata,
    DEFAULT_MAX_LOAD,
    writeReceipt
} from '../utils/receipt-writer.mjs';
import {createStaticServer} from '../utils/static-server.mjs';
import {
    buildAlternatingOrder,
    pairedComparisonSummary,
    summarizeSamples
} from '../utils/stats.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);
const repoRoot   = path.resolve(__dirname, '../..');

const NEO_SUITE_ROOT  = path.join(repoRoot, 'apps/suites/neo');
const NEO_PROD_INDEX  = path.join(NEO_SUITE_ROOT, 'dist/production/apps/canvasGrid/index.html');
const REACT_DIST_DIR  = path.join(repoRoot, 'apps/suites/react/dist');
const REACT_INDEX     = path.join(REACT_DIST_DIR, 'apps/canvasGrid/index.html');
const VIEWPORT        = Object.freeze({width: 1280, height: 720});
const OUTPUT_DIR      = process.env.CANVAS_GRID_OUTPUT_DIR
    ? path.resolve(repoRoot, process.env.CANVAS_GRID_OUTPUT_DIR)
    : path.join(repoRoot, 'test-results-data/canvas-grid');

const SCROLL_SWEEPS = [
    [8000, 22000, 39000, 56000, 73000, 88000, 99500, 0],
    [14000, 29000, 44000, 61000, 77000, 91000, 99900, 0],
    [12500, 31000, 48000, 64000, 81000, 94000, 50000, 0]
];

const VISIBILITY_SAMPLES     = 9;
const VISIBILITY_INTERVAL_MS = 65;

const round2 = value => (typeof value === 'number' && Number.isFinite(value)
    ? Math.round(value * 100) / 100
    : null);

/**
 * @summary Parses a positive integer environment override with a default fallback.
 * @param {String|undefined} raw
 * @param {Number} fallback
 * @param {String} name
 * @returns {Number}
 */
function parsePositiveIntEnv(raw, fallback, name) {
    if (raw === undefined || raw === '') return fallback;
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new RangeError(`${name} must be a positive integer, got "${raw}".`);
    }
    return parsed;
}

/**
 * @summary Parses a positive finite numeric environment override with a default fallback.
 * @param {String|undefined} raw
 * @param {Number} fallback
 * @param {String} name
 * @returns {Number}
 */
function parsePositiveNumberEnv(raw, fallback, name) {
    if (raw === undefined || raw === '') return fallback;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new RangeError(`${name} must be a positive finite number, got "${raw}".`);
    }
    return parsed;
}

/**
 * @summary Resolves paired run parameters from environment overrides using floor-compliant defaults.
 * @returns {{pairs: Number, warmup: Boolean, maxLoad: Number, allowBusyHost: Boolean}}
 */
function resolveRunConfig() {
    const pairs         = parsePositiveIntEnv(process.env.CANVAS_GRID_PAIRS, 5, 'CANVAS_GRID_PAIRS');
    const warmupRaw     = process.env.CANVAS_GRID_WARMUP?.trim().toLowerCase();
    const warmup        = warmupRaw === undefined || warmupRaw === '' ? true : !['0', 'false', 'no'].includes(warmupRaw);
    const maxLoad       = parsePositiveNumberEnv(process.env.CANVAS_GRID_MAX_LOAD, DEFAULT_MAX_LOAD, 'CANVAS_GRID_MAX_LOAD');
    const busyRaw       = process.env.CANVAS_GRID_ALLOW_BUSY_HOST?.trim().toLowerCase();
    const allowBusyHost = busyRaw === '1' || busyRaw === 'true' || busyRaw === 'yes';

    return {pairs, warmup, maxLoad, allowBusyHost};
}

/**
 * @summary Precomputes the exact deterministic scroll hops and filter targets from the shared dataset contract.
 * @returns {Object}
 */
function buildDeterministicWorkload() {
    const sweeps = SCROLL_SWEEPS.map(sweep => sweep.map(rowIndex => {
        const row = getRow(rowIndex);
        return {
            rowIndex,
            symbol   : row.symbol,
            firstname: row.firstname
        };
    }));

    const filterPlans = DATASET_CONTRACT.filterTargets.map(query => {
        const expected = getExpectedFilterResult(query);
        return {
            query,
            expectedCount: expected.count,
            firstMatch   : {
                symbol   : expected.firstMatch.symbol,
                firstname: expected.firstMatch.firstname
            },
            matchAt500   : {
                symbol   : expected.matchAt500.symbol,
                firstname: expected.matchAt500.firstname
            }
        };
    });

    const row0 = getRow(0);
    return {
        sweeps,
        filterPlans,
        initialRow0        : {symbol: row0.symbol, firstname: row0.firstname},
        expectedScrollHops : sweeps.reduce((sum, s) => sum + s.length, 0) + filterPlans.length,
        expectedFilterSteps: filterPlans.length * 2
    };
}

/**
 * @summary Captures untimed composited viewport crops of the canvas element outside the timed contention window
 * and computes SHA-256 prefixes to verify real visible pixel evolution.
 * @param {import('@playwright/test').Page} page
 * @param {Object} [options]
 * @returns {Promise<Object>}
 */
async function captureVisiblePresentation(page, {
    samples    = VISIBILITY_SAMPLES,
    intervalMs = VISIBILITY_INTERVAL_MS
} = {}) {
    const canvas = page.locator('canvas[data-benchmark-canvas="true"]');
    const box    = await canvas.boundingBox();
    expect(box, 'Canvas bounding box must be visible in viewport').toBeTruthy();

    const clip = {
        x     : Math.round(box.x),
        y     : Math.round(box.y),
        width : Math.round(box.width),
        height: Math.round(box.height)
    };
    const viewport = page.viewportSize();
    if (viewport) {
        expect(clip.x, 'Canvas must start inside viewport horizontally').toBeGreaterThanOrEqual(0);
        expect(clip.y, 'Canvas must start inside viewport vertically').toBeGreaterThanOrEqual(0);
        expect(clip.x + clip.width, 'Canvas must remain fully visible within viewport width').toBeLessThanOrEqual(viewport.width);
        expect(clip.y + clip.height, 'Canvas must remain fully visible within viewport height').toBeLessThanOrEqual(viewport.height);
    }

    const hashes  = [];
    const started = performance.now();

    for (let i = 0; i < samples; i++) {
        const buffer = await page.screenshot({
            clip,
            animations: 'disabled'
        });
        const hash = crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 16);
        hashes.push({
            index: i,
            atMs : round2(performance.now() - started),
            hash
        });
        if (i + 1 < samples) {
            await page.waitForTimeout(intervalMs);
        }
    }

    const distinctVisibleHashes = new Set(hashes.map(entry => entry.hash)).size;

    return {
        sampleCount: samples,
        intervalMs,
        clip,
        distinctVisibleHashes,
        hashes
    };
}

/**
 * @summary Evaluates whether a canvas presentation passed the visible motion and renderer-submission falsifier gate.
 * @param {Object} params
 * @param {Object} params.visibility
 * @param {Object} params.renderer
 * @returns {{passed: Boolean, reasons: String[]}}
 */
function evaluateVisibilityMotionGate({visibility, renderer}) {
    const reasons = [];

    if (!visibility || visibility.distinctVisibleHashes <= 1) {
        reasons.push(
            `Visible composited canvas pixels did not evolve (distinctVisibleHashes=${visibility?.distinctVisibleHashes ?? 0})`
        );
    }

    if (!renderer || renderer.drawCount <= 0) {
        reasons.push(`Renderer submitted zero deterministic draws (drawCount=${renderer?.drawCount ?? 0})`);
    }

    if (!renderer || renderer.phaseAdvanceCount <= 0) {
        reasons.push(`Renderer recorded zero phase advances (phaseAdvanceCount=${renderer?.phaseAdvanceCount ?? 0})`);
    }

    return {
        passed: reasons.length === 0,
        reasons
    };
}

/**
 * @summary Measures live DOM row height, header height, grid viewport height, and visible row count for either arm.
 * @param {import('@playwright/test').Page} page
 * @param {'neo'|'react'} arm
 * @returns {Promise<{rowHeightPx: Number, visibleRows: Number, headerHeightPx: Number|null, viewportHeightPx: Number}>}
 */
async function measureDomParity(page, arm) {
    return page.evaluate(armName => {
        const viewportEl = armName === 'neo'
            ? document.querySelector('.neo-grid-view')
            : (
                document.querySelector('.ag-grid-viewport') ||
                document.querySelector('.ag-body-viewport') ||
                document.querySelector('.ag-center-cols-viewport') ||
                document.querySelector('.ag-body-clipper')
            );
        const headerEl = armName === 'neo'
            ? document.querySelector('.neo-grid-header-toolbar')
            : document.querySelector('.ag-header');
        const rows = Array.from(document.querySelectorAll(
            armName === 'neo' ? '.neo-grid-row[data-row-id]' : '.ag-row[row-index]'
        ));

        if (!viewportEl || rows.length === 0) {
            throw new Error(`Unable to measure DOM parity for ${armName}: missing viewport or rendered rows.`);
        }

        const viewRect   = viewportEl.getBoundingClientRect();
        const headerRect = headerEl?.getBoundingClientRect() ?? null;
        // AG Grid renders its sticky .ag-header inside .ag-grid-viewport; clip rows strictly to the body area below it.
        const bodyTop    = armName === 'react' && headerRect ? Math.max(viewRect.top, headerRect.bottom) : viewRect.top;
        const bodyBottom = viewRect.top + viewportEl.clientHeight;
        const heights    = [];
        const visibleIds = new Set();

        for (const row of rows) {
            const rect = row.getBoundingClientRect();
            if (rect.height <= 0) continue;
            const visibleH = Math.min(rect.bottom, bodyBottom) - Math.max(rect.top, bodyTop);
            if (visibleH >= rect.height * 0.5) {
                const key = armName === 'neo' ? row.getAttribute('data-row-id') : row.getAttribute('row-index');
                visibleIds.add(key);
                heights.push(Math.round(rect.height));
            }
        }

        heights.sort((a, b) => a - b);
        const rowHeightPx = heights.length > 0 ? heights[Math.floor(heights.length / 2)] : 0;

        return {
            rowHeightPx,
            visibleRows     : visibleIds.size,
            headerHeightPx  : headerRect ? Math.round(headerRect.height) : null,
            viewportHeightPx: Math.round(bodyBottom - bodyTop)
        };
    }, arm);
}

/**
 * @summary Runs the deterministic rapid vertical scrolling + 100k filtering contention workload inside the browser
 * with ZERO screenshots during the timed window.
 * @param {import('@playwright/test').Page} page
 * @param {'neo'|'react'} arm
 * @param {Object} workload
 * @returns {Promise<Object>}
 */
async function runScreenshotDisabledContentionWindow(page, arm, workload) {
    return page.evaluate(async ({armName, sweeps, filterPlans, initialRow0, rowCount, rowHeight}) => {
        const DROPPED_FRAME_MS = 33.3;

        const callRenderer = async (method, payload) => {
            if (armName === 'neo') {
                return window.CanvasGrid.canvas.Renderer[method](payload);
            }
            return window.__canvasBenchmark[method](payload);
        };

        const getScrollElements = () => {
            if (armName === 'neo') {
                const primary = document.querySelector('.neo-grid-view');
                return {primary, mirror: null, viewport: primary};
            }
            const gridVp  = document.querySelector('.ag-grid-viewport') || document.querySelector('.ag-body-viewport');
            const vScroll = document.querySelector('.ag-body-vertical-scroll-viewport') || gridVp;
            const clipper = document.querySelector('.ag-center-cols-viewport') ||
                document.querySelector('.ag-body-clipper') ||
                document.querySelector('.ag-body') ||
                vScroll;
            return {
                primary : vScroll,
                mirror  : gridVp && gridVp !== vScroll ? gridVp : null,
                viewport: clipper
            };
        };

        const setVerticalScroll = top => {
            const {primary, mirror} = getScrollElements();
            if (primary) primary.scrollTop = top;
            if (mirror) mirror.scrollTop = top;
        };

        const setFirstnameFilter = value => {
            if (armName === 'neo') {
                const input = document.querySelector('.cg-neo-filter-field input');
                if (!input) throw new Error('Neo firstname filter input not found');
                input.value = value;
                input.dispatchEvent(new Event('input',  {bubbles: true}));
                input.dispatchEvent(new Event('change', {bubbles: true}));
                return;
            }
            const input = document.querySelector('[data-testid="firstname-filter"]');
            if (!input) throw new Error('React firstname filter input not found');
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
            setter.call(input, value);
            input.dispatchEvent(new Event('input', {bubbles: true}));
        };

        const getAriaRowCount = () => {
            const grid = document.querySelector('[role="grid"]');
            return grid ? Number(grid.getAttribute('aria-rowcount')) : null;
        };

        const readVisibleRow = rowIndex => {
            const {viewport} = getScrollElements();
            if (!viewport) return null;

            const rowSelector = armName === 'neo'
                ? `.neo-grid-row[data-row-id="${rowIndex}"]`
                : `.ag-row[row-index="${rowIndex}"]`;
            const row = viewport.querySelector(rowSelector) || document.querySelector(rowSelector);
            if (!row) return null;

            const symbolSelector = armName === 'neo'
                ? '.neo-grid-cell[data-field="symbol"]'
                : '.ag-cell[col-id="symbol"]';
            const firstSelector = armName === 'neo'
                ? '.neo-grid-cell[data-field="firstname"]'
                : '.ag-cell[col-id="firstname"]';

            const symbolCell = row.querySelector(symbolSelector);
            const firstCell  = row.querySelector(firstSelector);
            if (!symbolCell || !firstCell) return null;

            const viewRect   = viewport.getBoundingClientRect();
            const headerRect = armName === 'react' ? document.querySelector('.ag-header')?.getBoundingClientRect() : null;
            const bodyTop    = headerRect ? Math.max(viewRect.top, headerRect.bottom) : viewRect.top;
            const bodyBottom = viewRect.top + viewport.clientHeight;
            const rowRect    = row.getBoundingClientRect();
            const visibleH   = Math.min(rowRect.bottom, bodyBottom) - Math.max(rowRect.top, bodyTop);
            if (visibleH < Math.min(8, rowRect.height * 0.25)) {
                return null;
            }

            return {
                symbol   : symbolCell.textContent.trim(),
                firstname: firstCell.textContent.trim()
            };
        };

        const waitForValidState = (label, trigger, predicate, timeoutMs = 15000) => {
            return new Promise((resolve, reject) => {
                let settled = false;
                let rafId   = 0;

                const finish = () => {
                    if (settled) return;
                    settled = true;
                    const tvsMs = performance.now() - start;
                    observer.disconnect();
                    cancelAnimationFrame(rafId);
                    clearTimeout(timeoutId);
                    resolve(tvsMs);
                };

                const check = () => {
                    if (settled) return;
                    try {
                        if (predicate()) {
                            finish();
                            return;
                        }
                    } catch (err) {
                        settled = true;
                        observer.disconnect();
                        cancelAnimationFrame(rafId);
                        clearTimeout(timeoutId);
                        reject(err);
                        return;
                    }
                    rafId = requestAnimationFrame(check);
                };

                const observer = new MutationObserver(() => {
                    if (!settled && predicate()) {
                        finish();
                    }
                });

                observer.observe(document.body, {attributes: true, childList: true, subtree: true, characterData: true});

                const timeoutId = setTimeout(() => {
                    if (settled) return;
                    settled = true;
                    observer.disconnect();
                    cancelAnimationFrame(rafId);
                    const {primary} = getScrollElements();
                    const ids = Array.from(document.querySelectorAll(
                        armName === 'neo' ? '.neo-grid-row[data-row-id]' : '.ag-row[row-index]'
                    )).slice(0, 6).map(el => armName === 'neo' ? el.getAttribute('data-row-id') : el.getAttribute('row-index'));
                    reject(new Error(
                        `Timed out waiting for valid state "${label}" (${armName}) after ${timeoutMs}ms ` +
                        `(scrollTop=${primary?.scrollTop}, sampleRows=${JSON.stringify(ids)})`
                    ));
                }, timeoutMs);

                const start = performance.now();
                try {
                    trigger();
                    if (predicate()) {
                        finish();
                        return;
                    }
                } catch (err) {
                    settled = true;
                    observer.disconnect();
                    clearTimeout(timeoutId);
                    reject(err);
                    return;
                }
                rafId = requestAnimationFrame(check);
            });
        };

        const stepScrollBurst = (startRow, endRow, frames) => {
            return new Promise(resolve => {
                let step = 0;
                const next = () => {
                    step++;
                    const u   = step / frames;
                    const row = Math.round(startRow + (endRow - startRow) * u);
                    setVerticalScroll(row * rowHeight);
                    if (step < frames) {
                        requestAnimationFrame(next);
                    } else {
                        resolve();
                    }
                };
                requestAnimationFrame(next);
            });
        };

        const longTaskSupported = typeof PerformanceObserver !== 'undefined' &&
            Array.isArray(PerformanceObserver.supportedEntryTypes) &&
            PerformanceObserver.supportedEntryTypes.includes('longtask');
        const longTaskDurations = [];
        let   longTaskObserver  = null;

        if (longTaskSupported) {
            longTaskObserver = new PerformanceObserver(list => {
                for (const entry of list.getEntries()) {
                    longTaskDurations.push(entry.duration);
                }
            });
            longTaskObserver.observe({type: 'longtask', buffered: false});
        }

        const mainRafIntervals = [];
        let   mainRafCount     = 0;
        let   lastMainRafTs    = null;
        let   monitorActive    = true;
        let   monitorRafId     = 0;

        const mainMonitorTick = ts => {
            if (!monitorActive) return;
            mainRafCount++;
            if (lastMainRafTs !== null) {
                mainRafIntervals.push(ts - lastMainRafTs);
            }
            lastMainRafTs = ts;
            monitorRafId  = requestAnimationFrame(mainMonitorTick);
        };

        await callRenderer('resetTelemetry');
        const windowStart = performance.now();
        monitorRafId      = requestAnimationFrame(mainMonitorTick);

        const scrollHopTvsMs      = [];
        const filterStepTvsMs     = [];
        let   verifiedScrollHops  = 0;
        let   verifiedFilterSteps = 0;

        try {
            // Rounds 1 & 2: Rapid continuous sweeps + render-gated TVS hops across 100,000 rows
            for (let s = 0; s < 2; s++) {
                const sweep = sweeps[s];
                for (const hop of sweep) {
                    const tvs = await waitForValidState(
                        `scroll-sweep-${s + 1}-row-${hop.rowIndex}`,
                        () => setVerticalScroll(hop.rowIndex * rowHeight),
                        () => {
                            const cell = readVisibleRow(hop.rowIndex);
                            return Boolean(cell && cell.symbol === hop.symbol && cell.firstname === hop.firstname);
                        }
                    );
                    scrollHopTvsMs.push(tvs);
                    verifiedScrollHops++;
                }
                await stepScrollBurst(0, 42000, 14);
                await stepScrollBurst(42000, 0, 14);
            }

            // Deterministic 100k Grid filtering + filtered-scroll contention (3 filter/scroll/clear cycles)
            for (const plan of filterPlans) {
                const applyTvs = await waitForValidState(
                    `filter-apply-${plan.query}`,
                    () => setFirstnameFilter(plan.query),
                    () => {
                        const row0 = readVisibleRow(0);
                        return getAriaRowCount() === plan.expectedCount + 1 &&
                            Boolean(row0 && row0.symbol === plan.firstMatch.symbol && row0.firstname === plan.firstMatch.firstname);
                    }
                );
                filterStepTvsMs.push({step: `apply:${plan.query}`, tvsMs: applyTvs});
                verifiedFilterSteps++;

                const filteredHopTvs = await waitForValidState(
                    `filter-scroll-${plan.query}-row-500`,
                    () => setVerticalScroll(500 * rowHeight),
                    () => {
                        const row500 = readVisibleRow(500);
                        return Boolean(row500 && row500.symbol === plan.matchAt500.symbol && row500.firstname === plan.matchAt500.firstname);
                    }
                );
                scrollHopTvsMs.push(filteredHopTvs);
                verifiedScrollHops++;

                const clearTvs = await waitForValidState(
                    `filter-clear-${plan.query}`,
                    () => {
                        setVerticalScroll(0);
                        setFirstnameFilter('');
                    },
                    () => {
                        const row0 = readVisibleRow(0);
                        return getAriaRowCount() === rowCount + 1 &&
                            Boolean(row0 && row0.symbol === initialRow0.symbol && row0.firstname === initialRow0.firstname);
                    }
                );
                filterStepTvsMs.push({step: `clear:${plan.query}`, tvsMs: clearTvs});
                verifiedFilterSteps++;
            }

            // Round 3: Final rapid 100k vertical scroll sweep + continuous glide
            for (const hop of sweeps[2]) {
                const tvs = await waitForValidState(
                    `scroll-sweep-3-row-${hop.rowIndex}`,
                    () => setVerticalScroll(hop.rowIndex * rowHeight),
                    () => {
                        const cell = readVisibleRow(hop.rowIndex);
                        return Boolean(cell && cell.symbol === hop.symbol && cell.firstname === hop.firstname);
                    }
                );
                scrollHopTvsMs.push(tvs);
                verifiedScrollHops++;
            }
            await stepScrollBurst(0, 60000, 18);
            await stepScrollBurst(60000, 0, 18);
        } finally {
            monitorActive = false;
            cancelAnimationFrame(monitorRafId);
            if (longTaskObserver) {
                for (const entry of longTaskObserver.takeRecords()) {
                    longTaskDurations.push(entry.duration);
                }
                longTaskObserver.disconnect();
            }
        }

        const windowDurationMs  = performance.now() - windowStart;
        const rendererTelemetry = await callRenderer('getTelemetry');

        return {
            durationMs                  : windowDurationMs,
            screenshotsDuringTimedWindow: 0,
            renderer                    : rendererTelemetry,
            mainThreadRaw               : {
                longTaskSupported,
                longTaskDurations,
                mainRafCount,
                mainRafIntervals,
                mainDroppedFrames: mainRafIntervals.filter(d => d > DROPPED_FRAME_MS).length
            },
            gridRaw                     : {
                scrollHopTvsMs,
                filterStepTvsMs,
                verifiedScrollHops,
                verifiedFilterSteps
            }
        };
    }, {
        armName    : arm,
        sweeps     : workload.sweeps,
        filterPlans: workload.filterPlans,
        initialRow0: workload.initialRow0,
        rowCount   : DATASET_CONTRACT.rowCount,
        rowHeight  : DATASET_CONTRACT.rowHeight
    });
}

/**
 * @summary Summarizes numeric series with `tests/utils/stats.mjs` into rounded p50/p95/max/mean metrics.
 * @param {Number[]} values
 * @returns {{count: Number, p50: Number|null, p95: Number|null, max: Number|null, mean: Number|null}}
 */
function summarizeRounded(values) {
    const summary = summarizeSamples(values);
    return {
        count: summary.count,
        p50  : round2(summary.median),
        p95  : round2(summary.p95),
        max  : round2(summary.max),
        mean : round2(summary.mean)
    };
}

/**
 * @summary Normalizes raw in-browser contention measurements into structured metrics backed by shared stats primitives.
 * @param {Object} raw
 * @returns {Object}
 */
function formatContentionMetrics(raw) {
    const ltDurations             = raw.mainThreadRaw.longTaskDurations || [];
    const totalBlockingMs         = ltDurations.reduce((sum, d) => sum + Math.max(0, d - 50), 0);
    const totalLongTaskDurationMs = ltDurations.reduce((sum, d) => sum + d, 0);
    const maxLongTaskMs           = ltDurations.length > 0 ? Math.max(...ltDurations) : 0;

    const scrollSummary  = summarizeRounded(raw.gridRaw.scrollHopTvsMs);
    const filterValues   = raw.gridRaw.filterStepTvsMs.map(s => s.tvsMs);
    const filterSummary  = summarizeRounded(filterValues);
    const mainRafSummary = summarizeRounded(raw.mainThreadRaw.mainRafIntervals);

    return {
        durationMs                  : round2(raw.durationMs),
        screenshotsDuringTimedWindow: raw.screenshotsDuringTimedWindow,
        renderer                    : raw.renderer,
        mainThread                  : {
            longTaskSupported      : raw.mainThreadRaw.longTaskSupported,
            longTaskCount          : raw.mainThreadRaw.longTaskSupported ? ltDurations.length : null,
            maxLongTaskMs          : raw.mainThreadRaw.longTaskSupported ? round2(maxLongTaskMs) : null,
            totalLongTaskDurationMs: raw.mainThreadRaw.longTaskSupported ? round2(totalLongTaskDurationMs) : null,
            totalBlockingMs        : raw.mainThreadRaw.longTaskSupported ? round2(totalBlockingMs) : null,
            mainRafCount           : raw.mainThreadRaw.mainRafCount,
            mainEffectiveRafFps    : round2(raw.mainThreadRaw.mainRafCount / (Math.max(1, raw.durationMs) / 1000)),
            mainDroppedFrames      : raw.mainThreadRaw.mainDroppedFrames,
            mainFrameIntervalMs    : mainRafSummary
        },
        grid                        : {
            verifiedScrollHops : raw.gridRaw.verifiedScrollHops,
            verifiedFilterSteps: raw.gridRaw.verifiedFilterSteps,
            scrollTvsMs        : {
                ...scrollSummary,
                totalMs: round2(raw.gridRaw.scrollHopTvsMs.reduce((sum, v) => sum + v, 0))
            },
            filterTvsMs        : {
                ...filterSummary,
                totalMs: round2(filterValues.reduce((sum, v) => sum + v, 0)),
                steps  : raw.gridRaw.filterStepTvsMs.map(s => ({step: s.step, tvsMs: round2(s.tvsMs)}))
            }
        }
    };
}

/**
 * @summary Boots one arm in a brand-new Chromium browser process, verifies contract/topology/versions/DOM parity,
 * optionally runs a discarded warm-up pass, and executes preflight visibility + screenshot-disabled contention + postflight visibility.
 * @param {Object} options
 * @returns {Promise<Object>}
 */
async function executeFreshBrowserArm({
    arm,
    url,
    warmup,
    workload,
    expectedDatasetContract,
    expectedVersions
}) {
    const browser = await chromium.launch({headless: true});
    const browserVersion = `Chromium Headless Shell ${browser.version()}`;
    const pageErrors     = [];

    try {
        const context = await browser.newContext({
            viewport         : VIEWPORT,
            deviceScaleFactor: 1
        });
        const page = await context.newPage();
        page.on('pageerror', err => pageErrors.push(err.message));

        await page.goto(url, {waitUntil: 'domcontentloaded'});

        if (arm === 'neo') {
            await page.waitForFunction(expectedRow0 => {
                const grid       = document.querySelector('[role="grid"]');
                const canvas     = document.querySelector('canvas[data-benchmark-canvas="true"][data-drawn="true"]');
                const row0Symbol = document.querySelector('.neo-grid-row[data-row-id="0"] .neo-grid-cell[data-field="symbol"]');
                const remote     = window.CanvasGrid?.canvas?.Renderer;
                return Boolean(
                    grid &&
                    grid.getAttribute('aria-rowcount') === '100001' &&
                    canvas &&
                    row0Symbol &&
                    row0Symbol.textContent.trim() === expectedRow0.symbol &&
                    remote?.getTelemetry &&
                    remote?.resetTelemetry &&
                    remote?.getContract
                );
            }, workload.initialRow0, {timeout: 30000});
        } else {
            await page.waitForFunction(expectedRow0 => {
                const grid       = document.querySelector('[role="grid"]');
                const canvas     = document.querySelector('canvas[data-benchmark-canvas="true"][data-drawn="true"]');
                const row0Symbol = document.querySelector('.ag-row[row-index="0"] .ag-cell[col-id="symbol"]');
                return Boolean(
                    grid &&
                    grid.getAttribute('aria-rowcount') === '100001' &&
                    canvas &&
                    row0Symbol &&
                    row0Symbol.textContent.trim() === expectedRow0.symbol &&
                    window.__canvasBenchmark?.getTelemetry
                );
            }, workload.initialRow0, {timeout: 30000});
        }

        const topology = arm === 'neo'
            ? await page.evaluate(() => ({
                environment    : window.Neo?.config?.environment || null,
                useCanvasWorker: Boolean(window.Neo?.config?.useCanvasWorker),
                hasCanvasWorker: Boolean(
                    window.Neo?.worker?.Manager?.getWorker?.('canvas') ||
                    window.Neo?.worker?.Manager?.workers?.canvas?.worker
                ),
                neoVersion     : window.Neo?.config?.version || null
            }))
            : await page.evaluate(() => ({
                environment   : 'production',
                isViteDev     : Boolean(document.querySelector('script[src*="/@vite/client"]')),
                rendererThread: 'main-thread'
            }));

        if (arm === 'neo') {
            expect(topology.environment).toBe('dist/production');
            expect(topology.useCanvasWorker).toBe(true);
            expect(topology.hasCanvasWorker).toBe(true);
        } else {
            expect(topology.isViteDev).toBe(false);
        }

        const contract = arm === 'neo'
            ? await page.evaluate(() => window.CanvasGrid.canvas.Renderer.getContract())
            : await page.evaluate(() => window.__canvasBenchmark.getContract());

        expect(contract.thread).toBe(arm === 'neo' ? 'canvas-worker' : 'main-thread');
        expect(contract.scene).toEqual(SCENE_CONTRACT);
        expect(contract.dataset).toEqual(expectedDatasetContract);
        if (arm === 'react') {
            expect(contract.label).toBe('React main-thread Canvas + AG Grid');
        }

        const observedSideVersions = arm === 'neo'
            ? {'neo.mjs': topology.neoVersion ?? contract.versions?.['neo.mjs'] ?? null}
            : {
                react              : contract.versions?.react ?? null,
                'ag-grid-community': contract.versions?.['ag-grid-community'] ?? null
            };

        assertMatchingFrameworkVersions(expectedVersions, {[arm]: observedSideVersions});

        const domParity = await measureDomParity(page, arm);
        expect(domParity.rowHeightPx).toBe(DATASET_CONTRACT.rowHeight);

        const resetRenderer = () => arm === 'neo'
            ? page.evaluate(() => window.CanvasGrid.canvas.Renderer.resetTelemetry())
            : page.evaluate(() => window.__canvasBenchmark.resetTelemetry());
        const readRenderer  = () => arm === 'neo'
            ? page.evaluate(() => window.CanvasGrid.canvas.Renderer.getTelemetry())
            : page.evaluate(() => window.__canvasBenchmark.getTelemetry());

        // Optional discarded warm-up pass on the fresh browser context
        if (warmup) {
            await runScreenshotDisabledContentionWindow(page, arm, workload);
        }

        // Untimed preflight visible presentation check (outside timed contention window)
        await resetRenderer();
        const preflightVisibility = await captureVisiblePresentation(page);
        const preflightRenderer   = await readRenderer();
        const preflightGate       = evaluateVisibilityMotionGate({visibility: preflightVisibility, renderer: preflightRenderer});
        expect(preflightGate.passed, preflightGate.reasons.join('; ')).toBe(true);
        expect(preflightVisibility.clip.width).toBe(SCENE_CONTRACT.width);
        expect(preflightVisibility.clip.height).toBe(SCENE_CONTRACT.height);

        // Timed contention window (100% screenshot-disabled)
        const rawContention = await runScreenshotDisabledContentionWindow(page, arm, workload);
        const contention    = formatContentionMetrics(rawContention);

        expect(contention.screenshotsDuringTimedWindow).toBe(0);
        expect(contention.renderer.thread).toBe(arm === 'neo' ? 'canvas-worker' : 'main-thread');
        expect(contention.renderer.drawCount).toBeGreaterThan(20);
        expect(contention.renderer.phaseAdvanceCount).toBe(contention.renderer.drawCount);
        expect(contention.grid.verifiedScrollHops).toBe(workload.expectedScrollHops);
        expect(contention.grid.verifiedFilterSteps).toBe(workload.expectedFilterSteps);

        // Untimed postflight visible presentation check (outside timed contention window)
        await resetRenderer();
        const postflightVisibility = await captureVisiblePresentation(page);
        const postflightRenderer   = await readRenderer();
        const postflightGate       = evaluateVisibilityMotionGate({visibility: postflightVisibility, renderer: postflightRenderer});
        expect(postflightGate.passed, postflightGate.reasons.join('; ')).toBe(true);

        expect(pageErrors).toEqual([]);

        return {
            arm,
            label                     : contract.label,
            browserVersion,
            topology,
            observedVersions          : observedSideVersions,
            domParity,
            preflightVisibility       : {...preflightVisibility, gatePassed: preflightGate.passed},
            contention,
            postflightVisibility      : {...postflightVisibility, gatePassed: postflightGate.passed},
            visibilityMotionGatePassed: preflightGate.passed && postflightGate.passed
        };
    } finally {
        await browser.close();
    }
}

test.describe.serial('Concurrent OffscreenCanvas + 100k Grid contention benchmark (shared floor)', () => {
    const workload                = buildDeterministicWorkload();
    const expectedDatasetContract = getDatasetContractSummary();
    const runConfig               = resolveRunConfig();

    let neoServer;
    let reactServer;
    const detailsPath = path.join(OUTPUT_DIR, 'canvas-grid-details.json');
    const details     = {
        schema          : 1,
        suite           : 'canvas-grid',
        generatedAt     : null,
        runConfig,
        contract        : {
            dataset: expectedDatasetContract,
            scene  : SCENE_CONTRACT
        },
        pairs           : [],
        negativeControls: null,
        receiptFiles    : null
    };

    test.beforeAll(async () => {
        if (!fs.existsSync(NEO_PROD_INDEX)) {
            throw new Error(`Missing Neo production build at ${NEO_PROD_INDEX}. Run "npm run build:suites:neo" first.`);
        }
        if (!fs.existsSync(REACT_INDEX)) {
            throw new Error(`Missing React production build at ${REACT_INDEX}. Run "npm run build:suites:react" first.`);
        }

        neoServer   = await createStaticServer({rootDir: NEO_SUITE_ROOT, coopCoep: true}).start();
        reactServer = await createStaticServer({rootDir: REACT_DIST_DIR}).start();
    });

    test.afterAll(async () => {
        if (neoServer)   await neoServer.close();
        if (reactServer) await reactServer.close();

        details.generatedAt = new Date().toISOString();
        fs.mkdirSync(OUTPUT_DIR, {recursive: true});
        fs.writeFileSync(detailsPath, `${JSON.stringify(details, null, 2)}\n`, 'utf8');
    });

    test('Paired alternating Neo OffscreenCanvas Worker vs React main-thread Canvas + AG Grid contention', async () => {
        test.setTimeout(Math.max(180000, runConfig.pairs * 60000));

        const loadBefore = os.loadavg();
        const quietCheck = assertQuietHost({
            maxLoad      : runConfig.maxLoad,
            allowBusyHost: runConfig.allowBusyHost,
            loadavg      : loadBefore
        });
        const versions   = collectFrameworkVersions();
        const schedule   = buildAlternatingOrder(runConfig.pairs, {warmup: runConfig.warmup});
        const pairData   = Array.from({length: runConfig.pairs}, (_, idx) => ({
            pair : idx + 1,
            order: [],
            neo  : null,
            react: null
        }));

        let browserVersion = null;
        const observedVersions = {neo: {}, react: {}};

        for (const step of schedule) {
            const url = step.arm === 'neo'
                ? `${neoServer.url}/dist/production/apps/canvasGrid/`
                : `${reactServer.url}/apps/canvasGrid/index.html`;

            const runResult = await executeFreshBrowserArm({
                arm                    : step.arm,
                url,
                warmup                 : step.warmup,
                workload,
                expectedDatasetContract,
                expectedVersions       : versions
            });

            browserVersion = runResult.browserVersion;
            Object.assign(observedVersions[step.arm], runResult.observedVersions);

            const bucket = pairData[step.pair - 1];
            bucket.order.push(step.arm);
            bucket[step.arm] = runResult;

            const c = runResult.contention;
            console.log(
                `[CanvasGrid][Pair ${step.pair}/${runConfig.pairs} #${step.position}][${step.arm}] ` +
                `drawFPS=${c.renderer.effectiveDrawFps} (p95=${c.renderer.drawIntervalMs.p95}ms, max=${c.renderer.drawIntervalMs.max}ms, draws=${c.renderer.drawCount}) ` +
                `longTasks=${c.mainThread.longTaskCount} blocking=${c.mainThread.totalBlockingMs}ms mainDropped=${c.mainThread.mainDroppedFrames} ` +
                `scrollTotal=${c.grid.scrollTvsMs.totalMs}ms filterTotal=${c.grid.filterTvsMs.totalMs}ms ` +
                `parity=(rowH=${runResult.domParity.rowHeightPx}px, visibleRows=${runResult.domParity.visibleRows})`
            );
        }

        const loadAfter = os.loadavg();
        assertMatchingFrameworkVersions(versions, observedVersions);

        const metricSpecs = [
            {
                label        : 'Canvas draw FPS',
                unit         : 'fps',
                lowerIsBetter: false,
                extract      : r => r.contention.renderer.effectiveDrawFps
            },
            {
                label        : 'Canvas draw interval p95',
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : r => r.contention.renderer.drawIntervalMs.p95
            },
            {
                label        : 'Canvas draw interval max',
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : r => r.contention.renderer.drawIntervalMs.max
            },
            {
                label        : 'Canvas dropped draw frames (>33.3ms)',
                unit         : 'frames',
                lowerIsBetter: true,
                extract      : r => r.contention.renderer.droppedDrawFrames
            },
            {
                label        : 'Main-thread Long Tasks (>50ms)',
                unit         : 'tasks',
                lowerIsBetter: true,
                extract      : r => r.contention.mainThread.longTaskCount
            },
            {
                label        : 'Main-thread total blocking',
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : r => r.contention.mainThread.totalBlockingMs
            },
            {
                label        : 'Main-thread dropped frames (>33.3ms)',
                unit         : 'frames',
                lowerIsBetter: true,
                extract      : r => r.contention.mainThread.mainDroppedFrames
            },
            {
                label        : 'Grid scroll TVS total',
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : r => r.contention.grid.scrollTvsMs.totalMs
            },
            {
                label        : 'Grid scroll TVS p95',
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : r => r.contention.grid.scrollTvsMs.p95
            },
            {
                label        : 'Grid filter TVS total',
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : r => r.contention.grid.filterTvsMs.totalMs
            }
        ];

        const metrics = metricSpecs.map(spec => pairedComparisonSummary(
            pairData.map(pair => ({
                neo  : pair.neo ? spec.extract(pair.neo) : null,
                react: pair.react ? spec.extract(pair.react) : null
            })),
            {
                plannedPairs : runConfig.pairs,
                lowerIsBetter: spec.lowerIsBetter,
                unit         : spec.unit,
                label        : spec.label
            }
        ));

        const neoParity   = pairData[0].neo.domParity;
        const reactParity = pairData[0].react.domParity;
        for (const pair of pairData) {
            expect(pair.neo.domParity.rowHeightPx).toBe(neoParity.rowHeightPx);
            expect(pair.neo.domParity.visibleRows).toBe(neoParity.visibleRows);
            expect(pair.react.domParity.rowHeightPx).toBe(reactParity.rowHeightPx);
            expect(pair.react.domParity.visibleRows).toBe(reactParity.visibleRows);
        }
        const parity = {
            neoRowHeightPx  : neoParity.rowHeightPx,
            reactRowHeightPx: reactParity.rowHeightPx,
            neoVisibleRows  : neoParity.visibleRows,
            reactVisibleRows: reactParity.visibleRows
        };

        expect(parity.neoRowHeightPx).toBe(parity.reactRowHeightPx);
        expect(parity.neoVisibleRows).toBe(parity.reactVisibleRows);

        const host = collectHostMetadata({
            browser   : browserVersion,
            loadBefore,
            loadAfter,
            cwd       : repoRoot
        });

        const receipt = buildReceipt({
            suite           : 'canvas-grid',
            pairs           : runConfig.pairs,
            warmup          : runConfig.warmup,
            parity,
            metrics,
            host,
            quietCheck,
            versions,
            observedVersions,
            notes           : [
                'Comparator scope: Neo.mjs OffscreenCanvas Worker + Neo.grid.Container vs React main-thread Canvas + AG Grid (idiomatic main-thread React; React can also offload to OffscreenCanvas manually).',
                `Fresh Chromium browser launched per scheduled arm step (${VIEWPORT.width}x${VIEWPORT.height}, deviceScaleFactor=1).`,
                'Timed contention window captures 0 screenshots; untimed composited viewport crop-hash visibility checks (9 crops x 65ms, animations: disabled) run strictly before and after.'
            ]
        });

        const receiptFiles = writeReceipt(OUTPUT_DIR, receipt, {basename: 'canvas-grid-receipt'});
        details.pairs        = pairData;
        details.receiptFiles = receiptFiles;

        console.log(
            `[CanvasGrid] Receipt written: ${receiptFiles.jsonPath} & ${receiptFiles.mdPath} ` +
            `(publishable=${receipt.publishable}, neoWins=${receipt.summary.neoWins.length}, reactWins=${receipt.summary.reactWins.length}, ties=${receipt.summary.ties.length})`
        );
    });

    test('Negative controls: opaque cover and frozen draw state fail visible presentation gate even while worker rAF ticks at ~60 Hz', async () => {
        test.setTimeout(60000);

        const browser = await chromium.launch({headless: true});
        try {
            const context = await browser.newContext({
                viewport         : VIEWPORT,
                deviceScaleFactor: 1
            });
            const page = await context.newPage();

            await page.goto(`${neoServer.url}/dist/production/apps/canvasGrid/`, {waitUntil: 'domcontentloaded'});
            await page.waitForFunction(() => Boolean(
                document.querySelector('canvas[data-benchmark-canvas="true"][data-drawn="true"]') &&
                window.CanvasGrid?.canvas?.Renderer?.setFrozen
            ), {timeout: 30000});

            // 1. Opaque cover negative control: worker rAF + draws continue at ~60 Hz, but visible composited canvas pixels stay constant
            await page.evaluate(() => {
                const canvas = document.querySelector('canvas[data-benchmark-canvas="true"]');
                const rect   = canvas.getBoundingClientRect();
                const cover  = document.createElement('div');
                cover.id     = 'cg-negative-control-cover';
                cover.style.cssText = `position:fixed;left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px;background:#1e293b;z-index:2147483647;pointer-events:none;`;
                document.body.appendChild(cover);
            });

            await page.evaluate(() => window.CanvasGrid.canvas.Renderer.resetTelemetry());
            const coveredVisibility = await captureVisiblePresentation(page);
            const coveredTelemetry  = await page.evaluate(() => window.CanvasGrid.canvas.Renderer.getTelemetry());
            const coveredGate       = evaluateVisibilityMotionGate({visibility: coveredVisibility, renderer: coveredTelemetry});

            expect(coveredTelemetry.effectiveRafFps).toBeGreaterThanOrEqual(30);
            expect(coveredTelemetry.drawCount).toBeGreaterThan(10);
            expect(coveredVisibility.distinctVisibleHashes).toBe(1);
            expect(coveredGate.passed).toBe(false);

            await page.evaluate(() => document.getElementById('cg-negative-control-cover')?.remove());

            // 2. Frozen draw-state negative control: worker rAF continues at ~60 Hz while draw submissions and phase progression halt
            await page.evaluate(() => window.CanvasGrid.canvas.Renderer.setFrozen({frozen: true}));
            await page.waitForTimeout(80);
            await page.evaluate(() => window.CanvasGrid.canvas.Renderer.resetTelemetry());

            const frozenVisibility = await captureVisiblePresentation(page);
            const frozenTelemetry  = await page.evaluate(() => window.CanvasGrid.canvas.Renderer.getTelemetry());
            const frozenGate       = evaluateVisibilityMotionGate({visibility: frozenVisibility, renderer: frozenTelemetry});

            expect(frozenTelemetry.frozen).toBe(true);
            expect(frozenTelemetry.rafCount).toBeGreaterThan(15);
            expect(frozenTelemetry.effectiveRafFps).toBeGreaterThanOrEqual(30);
            expect(frozenTelemetry.drawCount).toBe(0);
            expect(frozenTelemetry.phaseAdvanceCount).toBe(0);
            expect(frozenVisibility.distinctVisibleHashes).toBe(1);
            expect(frozenGate.passed).toBe(false);

            // Confirm recovery after unfreezing
            await page.evaluate(() => window.CanvasGrid.canvas.Renderer.setFrozen({frozen: false}));
            await page.evaluate(() => window.CanvasGrid.canvas.Renderer.resetTelemetry());
            const recoveredVisibility = await captureVisiblePresentation(page, {samples: 5, intervalMs: 65});
            const recoveredTelemetry  = await page.evaluate(() => window.CanvasGrid.canvas.Renderer.getTelemetry());
            const recoveredGate       = evaluateVisibilityMotionGate({visibility: recoveredVisibility, renderer: recoveredTelemetry});

            expect(recoveredVisibility.distinctVisibleHashes).toBeGreaterThan(1);
            expect(recoveredTelemetry.drawCount).toBeGreaterThan(0);
            expect(recoveredGate.passed).toBe(true);

            details.negativeControls = {
                opaqueCover: {
                    workerRafCount       : coveredTelemetry.rafCount,
                    workerEffectiveRafFps: coveredTelemetry.effectiveRafFps,
                    workerDrawCount      : coveredTelemetry.drawCount,
                    distinctVisibleHashes: coveredVisibility.distinctVisibleHashes,
                    gatePassed           : coveredGate.passed,
                    reasons              : coveredGate.reasons
                },
                frozenDrawState: {
                    workerRafCount         : frozenTelemetry.rafCount,
                    workerEffectiveRafFps  : frozenTelemetry.effectiveRafFps,
                    workerDrawCount        : frozenTelemetry.drawCount,
                    workerPhaseAdvanceCount: frozenTelemetry.phaseAdvanceCount,
                    distinctVisibleHashes  : frozenVisibility.distinctVisibleHashes,
                    gatePassed             : frozenGate.passed,
                    reasons                : frozenGate.reasons
                },
                postControlRecovery: {
                    distinctVisibleHashes: recoveredVisibility.distinctVisibleHashes,
                    workerDrawCount      : recoveredTelemetry.drawCount,
                    gatePassed           : recoveredGate.passed
                }
            };

            console.log(
                `[CanvasGrid][NegativeControls] opaqueCover(rafFPS=${coveredTelemetry.effectiveRafFps}, draws=${coveredTelemetry.drawCount}, distinctHashes=${coveredVisibility.distinctVisibleHashes}, gatePassed=${coveredGate.passed}) ` +
                `frozenDraw(rafFPS=${frozenTelemetry.effectiveRafFps}, draws=${frozenTelemetry.drawCount}, distinctHashes=${frozenVisibility.distinctVisibleHashes}, gatePassed=${frozenGate.passed})`
            );
        } finally {
            await browser.close();
        }
    });
});
