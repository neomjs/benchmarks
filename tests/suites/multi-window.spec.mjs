/**
 * @summary Paired alternating Multi-Window Shared-State Sync benchmark comparing
 * Neo.mjs SharedWorker (`apps/suites/neo/apps/multiwindow`) against React + AG Grid + delta-batched BroadcastChannel
 * (`apps/suites/react/apps/multiWindow`) on the shared benchmark floor (static server, paired stats,
 * quiet-host guard, measured DOM parity on both windows, runtime framework version verification,
 * isolate-deduplicated CDP JS heap sampling, and honest JSON + Markdown receipts under `test-results/`).
 */
import {chromium, expect, test} from '@playwright/test';
import fs                       from 'node:fs';
import os                       from 'node:os';
import path                     from 'node:path';
import {fileURLToPath}          from 'node:url';
import {
    GRID_LAYOUT,
    bulkBatchSize,
    computeSummary,
    createBulkBatchEdits,
    createSingleRowEdit,
    defaultRowCount,
    defaultSeed,
    generateDataset
} from '../../apps/suites/shared/multiWindow/dataset.mjs';
import {installAfterPaintStampInBrowser} from '../utils/browser-test-helpers.mjs';
import {sampleContextJsHeap}             from '../utils/cdp-heap-helpers.mjs';
import {
    assertMatchingFrameworkVersions,
    collectFrameworkVersions,
    collectHostMetadata,
    writeReceipt
} from '../utils/receipt-writer.mjs';
import {createStaticServer} from '../utils/static-server.mjs';
import {
    buildAlternatingOrder,
    summarizeSamples
} from '../utils/stats.mjs';
import {
    MULTI_WINDOW_WINDOW_ARRANGEMENTS,
    buildMultiWindowMetrics,
    buildMultiWindowReceipt,
    buildMultiWindowSecondaryMetrics,
    checkMultiWindowQuietHost,
    resolveMultiWindowRunConfig
} from './multi-window-receipt.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);
const repoRoot   = path.resolve(__dirname, '../..');

const NEO_SUITE_ROOT = path.join(repoRoot, 'apps/suites/neo');
const NEO_PROD_INDEX = path.join(NEO_SUITE_ROOT, 'dist/production/apps/multiwindow/index.html');
const REACT_DIST_DIR = path.join(repoRoot, 'apps/suites/react/dist');
const REACT_INDEX    = path.join(REACT_DIST_DIR, 'apps/multiWindow/index.html');
const VIEWPORT       = GRID_LAYOUT.viewport;

const round2 = value => (typeof value === 'number' && Number.isFinite(value)
    ? Math.round(value * 100) / 100
    : null);

/**
 * @summary Installs race-free Window 1/Window 2 DOM MutationObserver waiters, W3C Long Task observers, and RAF cadence
 * probes inside a browser page without polluting application state.
 */
function installMultiWindowProbesInBrowser() {
    let activityState = null;

    window.__mwStartActivityProbe = () => {
        if (activityState) {
            activityState.cleanup()
        }

        const longTaskSupported = typeof PerformanceObserver !== 'undefined' &&
            Array.isArray(PerformanceObserver.supportedEntryTypes) &&
            PerformanceObserver.supportedEntryTypes.includes('longtask');

        let longTaskCount           = longTaskSupported ? 0 : null,
            longTaskTotalBlockingMs = longTaskSupported ? 0 : null,
            observer                = null,
            rafId                   = 0,
            lastFrameTime           = performance.now(),
            active                  = true;

        const frameDeltas = [];

        if (longTaskSupported) {
            observer = new PerformanceObserver(list => {
                for (const entry of list.getEntries()) {
                    longTaskCount++;
                    longTaskTotalBlockingMs += Math.max(0, entry.duration - 50)
                }
            });
            observer.observe({buffered: false, type: 'longtask'})
        }

        const tick = now => {
            if (!active) return;
            frameDeltas.push(now - lastFrameTime);
            lastFrameTime = now;
            rafId = requestAnimationFrame(tick)
        };
        rafId = requestAnimationFrame(tick);

        const cleanup = () => {
            active = false;
            cancelAnimationFrame(rafId);
            observer?.disconnect()
        };

        activityState = {
            cleanup,
            stop() {
                if (observer) {
                    for (const entry of observer.takeRecords()) {
                        longTaskCount++;
                        longTaskTotalBlockingMs += Math.max(0, entry.duration - 50)
                    }
                }
                const finalGap = performance.now() - lastFrameTime;
                if (finalGap > 0) {
                    frameDeltas.push(finalGap)
                }
                cleanup();
                activityState = null;

                const maxRafDeltaMs  = frameDeltas.length ? Math.max(...frameDeltas) : 0,
                      longFrameCount = frameDeltas.filter(delta => delta > 50).length;

                return {
                    frameCount             : frameDeltas.length,
                    longFrameCount,
                    longTaskCount,
                    longTaskTotalBlockingMs: longTaskTotalBlockingMs !== null
                        ? Math.round(longTaskTotalBlockingMs * 100) / 100
                        : null,
                    maxRafDeltaMs          : Math.round(maxRafDeltaMs * 100) / 100
                }
            }
        }
    };

    window.__mwStopActivityProbe = () => {
        if (!activityState) {
            return {
                frameCount             : 0,
                longFrameCount         : 0,
                longTaskCount          : null,
                longTaskTotalBlockingMs: null,
                maxRafDeltaMs          : 0
            }
        }
        return activityState.stop()
    };

    window.__mwReadGridCellText = (framework, rowIndex, field) => {
        const selector = framework === 'neo'
            ? `.neo-grid-row[data-row-id="${rowIndex}"] .neo-grid-cell[data-field="${field}"]`
            : `.ag-row[row-index="${rowIndex}"] .ag-cell[col-id="${field}"]`;
        const cell = document.querySelector(selector);
        return cell ? cell.textContent.trim() : null
    };

    window.__mwReadAllCodeCells = (framework) => {
        const selector = framework === 'neo'
            ? '.neo-grid-cell[data-field="code"]'
            : '.ag-cell[col-id="code"]';
        return Array.from(document.querySelectorAll(selector)).map(el => el.textContent.trim())
    };

    window.__mwArmWaiter = (expected, framework, timeoutMs = 15000) => {
        const checkCondition = () => {
            if (expected.summaryChecks) {
                for (const [testId, expectedText] of Object.entries(expected.summaryChecks)) {
                    const el = document.querySelector(`[data-testid="${testId}"]`);
                    if (!el || el.textContent.trim() !== String(expectedText)) {
                        return false
                    }
                }
            }

            if (expected.cellChecks) {
                for (const check of expected.cellChecks) {
                    const actual = window.__mwReadGridCellText(framework, check.rowIndex, check.field);
                    if (actual !== String(check.text)) {
                        return false
                    }
                }
            }

            if (expected.absentCodes?.length) {
                const visibleCodes = window.__mwReadAllCodeCells(framework);
                for (const forbidden of expected.absentCodes) {
                    if (visibleCodes.includes(forbidden)) {
                        return false
                    }
                }
            }

            return true
        };

        window.__mwPendingWaiter = new Promise((resolve, reject) => {
            let settled = false,
                rafId   = 0;

            const cleanup = () => {
                observer.disconnect();
                cancelAnimationFrame(rafId);
                clearTimeout(timer)
            };

            const finish = () => {
                if (settled) return;
                settled = true;
                const domValidEpochMs = performance.timeOrigin + performance.now();
                cleanup();
                if (typeof window.stampAfterPaint !== 'function') {
                    reject(new Error('Frame-end paint tracker (window.stampAfterPaint) is not installed.'));
                    return
                }
                window.stampAfterPaint(domValidEpochMs).then(resolve, reject)
            };

            const observer = new MutationObserver(() => {
                if (checkCondition()) {
                    finish()
                }
            });

            observer.observe(document.body, {
                attributes   : true,
                characterData: true,
                childList    : true,
                subtree      : true
            });

            const pollFrame = () => {
                if (settled) return;
                if (checkCondition()) {
                    finish();
                    return
                }
                rafId = requestAnimationFrame(pollFrame)
            };
            rafId = requestAnimationFrame(pollFrame);

            const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                cleanup();
                const snapshot = {};
                if (expected.summaryChecks) {
                    for (const testId of Object.keys(expected.summaryChecks)) {
                        snapshot[testId] = document.querySelector(`[data-testid="${testId}"]`)?.textContent?.trim() ?? null
                    }
                }
                const cells = (expected.cellChecks || []).map(c => ({
                    ...c,
                    actual: window.__mwReadGridCellText(framework, c.rowIndex, c.field)
                }));
                reject(new Error(
                    `Timed out waiting for Window 2 valid state (${framework}). Expected=${JSON.stringify(expected)} ObservedSummary=${JSON.stringify(snapshot)} ObservedCells=${JSON.stringify(cells)}`
                ))
            }, timeoutMs);

            if (checkCondition()) {
                finish()
            }
        });

        return true
    }
}

/**
 * @summary Measures live DOM row height, header height, body viewport height, and visible row count for either arm.
 * @param {import('@playwright/test').Page} page
 * @param {'neo'|'react'} arm
 * @returns {Promise<{rowHeightPx: Number, visibleRows: Number, headerHeightPx: Number|null, viewportHeightPx: Number, mountedDomRows: Number}>}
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
            viewportHeightPx: Math.round(bodyBottom - bodyTop),
            mountedDomRows  : rows.length
        };
    }, arm);
}

/**
 * @summary Estimates high-resolution epoch clock alignment between Window 1 and Window 2 in milliseconds.
 * @param {import('@playwright/test').Page} page1
 * @param {import('@playwright/test').Page} page2
 * @returns {Promise<{offsetMs: Number, rttMs: Number}>}
 */
async function measureCrossWindowClockAlignment(page1, page2) {
    const t1a = await page1.evaluate(() => performance.timeOrigin + performance.now()),
          t2  = await page2.evaluate(() => performance.timeOrigin + performance.now()),
          t1b = await page1.evaluate(() => performance.timeOrigin + performance.now());

    return {
        offsetMs: round2(t2 - (t1a + t1b) / 2),
        rttMs   : round2(t1b - t1a)
    }
}

/**
 * @summary Executes one timed cross-window action: arms probes in both windows and a race-free MutationObserver
 * waiter in Window 2 before dispatching the click in Window 1, then collects latency and Long Task metrics.
 * @param {Object} options
 * @param {import('@playwright/test').Page} options.page1
 * @param {import('@playwright/test').Page} options.page2
 * @param {'neo'|'react'} options.framework
 * @param {String} options.buttonTestId
 * @param {Object} options.expected
 * @returns {Promise<Object>}
 */
async function runCrossWindowOperation({buttonTestId, expected, framework, page1, page2}) {
    await page1.evaluate(() => window.__mwStartActivityProbe());
    await page2.evaluate(() => window.__mwStartActivityProbe());
    await page2.evaluate(({expectedSpec, fw}) => window.__mwArmWaiter(expectedSpec, fw), {
        expectedSpec: expected,
        fw          : framework
    });

    const startEpochMs = await page1.evaluate(testId => {
        const button = document.querySelector(`[data-testid="${testId}"]`);
        if (!button) {
            throw new Error(`Master control [data-testid="${testId}"] not found`)
        }
        const t0 = performance.timeOrigin + performance.now();
        button.click();
        return t0
    }, buttonTestId);

    const timing = await page2.evaluate(() => window.__mwPendingWaiter);

    await Promise.all([
        page1.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve()))),
        page2.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve())))
    ]);

    const [window1Activity, window2Activity] = await Promise.all([
        page1.evaluate(() => window.__mwStopActivityProbe()),
        page2.evaluate(() => window.__mwStopActivityProbe())
    ]);

    const syncLatencyMs  = round2(Math.max(0, timing.domValidEpochMs - startEpochMs)),
          paintLatencyMs = round2(Math.max(0, timing.paintEpochMs - startEpochMs)),
          combinedBlock  = (window1Activity.longTaskTotalBlockingMs ?? 0) + (window2Activity.longTaskTotalBlockingMs ?? 0);

    return {
        combinedLongTaskBlockingMs: round2(combinedBlock),
        paintLatencyMs,
        paintStampInFrame         : Boolean(timing.wasInFrame),
        syncLatencyMs,
        window1                   : window1Activity,
        window2                   : window2Activity
    }
}

/**
 * @summary In-Node reference dataset oracle keeping exact ground-truth expectations in lockstep with every UI action.
 */
class ReferenceOracle {
    /**
     * @summary Initializes the reference 50,000-row dataset matching both browser comparators.
     */
    constructor() {
        this.rows           = generateDataset(defaultRowCount, defaultSeed);
        this.rowMap         = new Map(this.rows.map(row => [row.id, row]));
        this.singleRevision = 0;
        this.bulkRevision   = 0;
        this.activeRegion   = 'ALL';
        this.activeSortMode = 'id:ASC';
        this.revisionTag    = 'initial'
    }

    /**
     * @summary Applies the next deterministic single-row edit and returns the updated row plus summary.
     * @returns {{patch: Object, row: Object, revisionTag: String, summary: Object}}
     */
    applySingleRowEdit() {
        const patch = createSingleRowEdit(++this.singleRevision),
              row   = this.rowMap.get(patch.id);

        Object.assign(row, patch);
        this.revisionTag = `single:${this.singleRevision}`;

        return {
            patch,
            revisionTag: this.revisionTag,
            row        : {...row},
            summary    : this.getSummary()
        }
    }

    /**
     * @summary Applies the next deterministic 1,000-row bulk batch and returns key sample rows plus summary.
     * @returns {{patches: Object[], revisionTag: String, sampleRows: Object[], summary: Object}}
     */
    applyBulkBatchEdit() {
        const patches = createBulkBatchEdits(bulkBatchSize, ++this.bulkRevision, 1);

        for (const patch of patches) {
            const row = this.rowMap.get(patch.id);
            if (row) {
                Object.assign(row, patch)
            }
        }

        this.revisionTag = `bulk:${this.bulkRevision}`;

        return {
            patches,
            revisionTag: this.revisionTag,
            sampleRows : [this.rowMap.get(1), this.rowMap.get(5), this.rowMap.get(10)].map(r => ({...r})),
            summary    : this.getSummary()
        }
    }

    /**
     * @summary Updates the oracle's active region filter and returns the filtered summary.
     * @param {String} region
     * @returns {Object}
     */
    setRegionFilter(region) {
        this.activeRegion = region;
        return this.getSummary()
    }

    /**
     * @summary Updates the oracle's active sort mode.
     * @param {'id:ASC'|'notional:DESC'} sortMode
     */
    setSortMode(sortMode) {
        this.activeSortMode = sortMode
    }

    /**
     * @summary Returns exact ground-truth summary totals for the active filter.
     * @returns {{rowCount: Number, revisedCount: Number, totalNotional: Number}}
     */
    getSummary() {
        return computeSummary(this.rows, this.activeRegion)
    }

    /**
     * @summary Returns a shallow copy of a specific row by 1-based id.
     * @param {Number} id
     * @returns {Object}
     */
    getRow(id) {
        return {...this.rowMap.get(id)}
    }
}

/**
 * @summary Summarizes numeric series with `tests/utils/stats.mjs` into rounded descriptive statistics.
 * @param {Number[]} values
 * @returns {{count: Number, min: Number|null, median: Number|null, mean: Number|null, p95: Number|null, max: Number|null}}
 */
function summarizeRounded(values) {
    const s = summarizeSamples(values);
    return {
        count : s.count,
        min   : round2(s.min),
        median: round2(s.median),
        mean  : round2(s.mean),
        p95   : round2(s.p95),
        max   : round2(s.max)
    };
}

/**
 * @summary Boots one comparator arm in a brand-new Chromium browser process under a specific two-window arrangement
 * (`'popup'` via `window.open()` or `'independent'` via direct URL navigation in `context.newPage()`), verifies
 * two-window parity, visibility, isolate topology, runtime versions, optional warm-up, all 4 sync scenarios with
 * unified frame-end post-paint timing, combined filter+sort parity, and 3 isolate-deduplicated CDP JS heap checkpoints.
 * @param {Object} options
 * @param {'neo'|'react'} options.arm
 * @param {String} options.entryUrl
 * @param {String} options.detailUrl
 * @param {String} options.origin
 * @param {'popup'|'independent'} options.windowArrangement
 * @param {Boolean} options.warmup
 * @param {Number} options.samplesPerArm
 * @param {Object} options.expectedVersions
 * @returns {Promise<Object>}
 */
async function executeFreshBrowserArm({
    arm,
    detailUrl,
    entryUrl,
    origin,
    windowArrangement,
    warmup,
    samplesPerArm,
    expectedVersions
}) {
    const browser        = await chromium.launch({headless: true});
    const browserVersion = `Chromium Headless Shell ${browser.version()}`;
    const label          = arm === 'neo'
        ? `Neo.mjs SharedWorker (${windowArrangement})`
        : `React + AG Grid + BroadcastChannel (${windowArrangement})`;
    const errors         = [];
    const oracle         = new ReferenceOracle();

    let context = null;
    let page1   = null;
    let page2   = null;

    const attachErrorListeners = (targetPage, windowLabel) => {
        targetPage.on('pageerror', err => errors.push(`[${label}:${windowLabel}:pageerror] ${err.message}`));
        targetPage.on('console', msg => {
            if (msg.type() === 'error') {
                const url = msg.location()?.url ? ` (${msg.location().url})` : '';
                errors.push(`[${label}:${windowLabel}:console.error] ${msg.text()}${url}`)
            }
        })
    };

    try {
        context = await browser.newContext({
            viewport         : VIEWPORT,
            deviceScaleFactor: 1
        });
        await context.addInitScript(installAfterPaintStampInBrowser);

        page1 = await context.newPage();
        attachErrorListeners(page1, 'master');

        await page1.goto(entryUrl, {waitUntil: 'domcontentloaded'});

        // Wait for Master window to finish rendering all 50,000 rows in its virtualized grid
        await expect(page1.getByTestId('master-row-count')).toHaveText(String(defaultRowCount), {timeout: 20000});
        await page1.waitForFunction(fw => {
            const selector = fw === 'neo'
                ? '.neo-grid-row[data-row-id="0"] .neo-grid-cell[data-field="code"]'
                : '.ag-row[row-index="0"] .ag-cell[col-id="code"]';
            return document.querySelector(selector)?.textContent?.trim() === 'ORD-00001'
        }, arm, {timeout: 20000});

        // Open Window 2 either as a same-process popup (`window.open`) or as an independent separate-process window
        if (windowArrangement === 'popup') {
            const detailPagePromise = context.waitForEvent('page', {timeout: 15000});
            await page1.getByTestId('open-detail-window').click();
            page2 = await detailPagePromise;
            attachErrorListeners(page2, 'detail');
            await page2.setViewportSize(VIEWPORT);
            await page2.waitForLoadState('domcontentloaded');
        } else {
            page2 = await context.newPage();
            attachErrorListeners(page2, 'detail');
            await page2.setViewportSize(VIEWPORT);
            await page2.goto(detailUrl, {waitUntil: 'domcontentloaded'});
        }

        const initialSummary = oracle.getSummary();

        await expect(page2.getByTestId('detail-row-count')).toHaveText(String(initialSummary.rowCount), {timeout: 20000});
        await expect(page2.getByTestId('detail-total-notional')).toHaveText(String(initialSummary.totalNotional), {timeout: 20000});
        await page2.waitForFunction(fw => {
            const selector = fw === 'neo'
                ? '.neo-grid-row[data-row-id="0"] .neo-grid-cell[data-field="code"]'
                : '.ag-row[row-index="0"] .ag-cell[col-id="code"]';
            return document.querySelector(selector)?.textContent?.trim() === 'ORD-00001'
        }, arm, {timeout: 20000});

        // Confirm neither window is background-throttled (`document.hidden === false`)
        expect(await page1.evaluate(() => document.hidden)).toBe(false);
        expect(await page2.evaluate(() => document.hidden)).toBe(false);

        // Measure DOM row height and visible row count parity on BOTH windows
        const masterDomParity = await measureDomParity(page1, arm);
        const detailDomParity = await measureDomParity(page2, arm);

        expect(masterDomParity.mountedDomRows).toBeGreaterThan(0);
        expect(masterDomParity.mountedDomRows).toBeLessThan(250);
        expect(detailDomParity.mountedDomRows).toBeGreaterThan(0);
        expect(detailDomParity.mountedDomRows).toBeLessThan(250);
        expect(masterDomParity.rowHeightPx).toBe(GRID_LAYOUT.rowHeight);
        expect(detailDomParity.rowHeightPx).toBe(GRID_LAYOUT.rowHeight);
        expect(masterDomParity.visibleRows).toBe(detailDomParity.visibleRows);

        // Verify topology and runtime framework versions
        let topology         = null;
        let observedVersions = null;

        if (arm === 'neo') {
            const neoTopology = await page1.evaluate(() => ({
                environment     : window.Neo?.config?.environment || null,
                hasVdomWorker   : Boolean(
                    window.Neo?.worker?.Manager?.getWorker?.('vdom') ||
                    window.Neo?.worker?.Manager?.workers?.vdom?.worker
                ),
                neoVersion      : window.Neo?.config?.version || null,
                useSharedWorkers: Boolean(window.Neo?.config?.useSharedWorkers),
                useVdomWorker   : Boolean(window.Neo?.config?.useVdomWorker),
                workerAppType   : window.Neo?.worker?.Manager?.workers?.app?.worker?.constructor?.name || null
            }));

            expect(neoTopology.environment).toBe('dist/production');
            expect(neoTopology.useVdomWorker).toBe(false);
            expect(neoTopology.hasVdomWorker).toBe(false);
            expect(neoTopology.useSharedWorkers).toBe(true);
            expect(neoTopology.workerAppType).toBe('SharedWorker');

            topology         = neoTopology;
            observedVersions = {'neo.mjs': neoTopology.neoVersion};
        } else {
            const reactMeta = await page1.evaluate(() => ({
                isViteDev: Boolean(document.querySelector('script[src*="/@vite/client"]')),
                runtime  : window.__multiWindowRuntime || null
            }));

            expect(reactMeta.isViteDev).toBe(false);

            topology = {
                environment     : 'production',
                syncTransport   : 'BroadcastChannel (delta-batched)',
                useSharedWorkers: false
            };
            observedVersions = {
                react              : reactMeta.runtime?.react ?? null,
                'ag-grid-community': reactMeta.runtime?.['ag-grid-community'] ?? null
            };
        }

        assertMatchingFrameworkVersions(expectedVersions, {[arm]: observedVersions});

        // Ensure frame-end paint tracker and browser-side probes are installed on both windows
        await page1.evaluate(installAfterPaintStampInBrowser);
        await page2.evaluate(installAfterPaintStampInBrowser);
        await page1.evaluate(installMultiWindowProbesInBrowser);
        await page2.evaluate(installMultiWindowProbesInBrowser);

        const clockAlignment = await measureCrossWindowClockAlignment(page1, page2);

        const expectedHeapTopology = arm === 'neo'
            ? {minPages: 2, minSharedWorkers: 1, requireSharedAppWorker: true}
            : {minPages: 2, minSharedWorkers: 0, requireSharedAppWorker: false};

        const labeledPages = [
            {page: page1, role: 'page-master'},
            {page: page2, role: 'page-detail'}
        ];

        // Checkpoint 1: Initial two-window unforced JS heap
        const initialHeapUnforced = await sampleContextJsHeap({
            browser,
            expectedOrigin  : origin,
            expectedTopology: expectedHeapTopology,
            forceGc         : false,
            labeledPages,
            phase           : 'initial_two_window_unforced'
        });
        expect(initialHeapUnforced.complete, JSON.stringify(initialHeapUnforced.incompleteReasons)).toBe(true);
        expect(initialHeapUnforced.diagnostics.pagesShareIsolate).toBe(windowArrangement === 'popup');
        if (windowArrangement === 'independent') {
            expect(initialHeapUnforced.diagnostics.distinctIsolateCount).toBeGreaterThanOrEqual(arm === 'neo' ? 3 : 2);
        }

        const warmupOffset = warmup ? 1 : 0;
        const totalIters   = warmupOffset + samplesPerArm;

        // Scenario 1: Single-Row Edit Propagation
        const singleRowSamples = [];
        for (let iter = 0; iter < totalIters; iter++) {
            const next   = oracle.applySingleRowEdit(),
                  result = await runCrossWindowOperation({
                      buttonTestId: 'edit-single-row',
                      expected    : {
                          cellChecks   : [
                              {field: 'code',     rowIndex: 0, text: next.row.code},
                              {field: 'price',    rowIndex: 0, text: String(next.row.price)},
                              {field: 'quantity', rowIndex: 0, text: String(next.row.quantity)},
                              {field: 'notional', rowIndex: 0, text: String(next.row.notional)},
                              {field: 'status',   rowIndex: 0, text: next.row.status},
                              {field: 'revision', rowIndex: 0, text: String(next.row.revision)}
                          ],
                          summaryChecks: {
                              'detail-revised-count' : String(next.summary.revisedCount),
                              'detail-revision'      : next.revisionTag,
                              'detail-row-count'     : String(next.summary.rowCount),
                              'detail-total-notional': String(next.summary.totalNotional)
                          }
                      },
                      framework   : arm,
                      page1,
                      page2
                  });

            if (iter >= warmupOffset) {
                singleRowSamples.push(result)
            }
        }

        // Scenario 2: Bulk 1,000-Row Batch Mutation
        const bulkBatchSamples = [];
        for (let iter = 0; iter < totalIters; iter++) {
            const next   = oracle.applyBulkBatchEdit(),
                  result = await runCrossWindowOperation({
                      buttonTestId: 'bulk-update-1000',
                      expected    : {
                          cellChecks   : next.sampleRows.flatMap(row => [
                              {field: 'notional', rowIndex: row.id - 1, text: String(row.notional)},
                              {field: 'revision', rowIndex: row.id - 1, text: String(row.revision)}
                          ]),
                          summaryChecks: {
                              'detail-revised-count' : String(next.summary.revisedCount),
                              'detail-revision'      : next.revisionTag,
                              'detail-row-count'     : String(next.summary.rowCount),
                              'detail-total-notional': String(next.summary.totalNotional)
                          }
                      },
                      framework   : arm,
                      page1,
                      page2
                  });

            if (iter >= warmupOffset) {
                bulkBatchSamples.push(result)
            }
        }

        // Scenario 3: Filter Cross-Window Sync (ALL -> EMEA)
        const filterSyncSamples = [];
        for (let iter = 0; iter < totalIters; iter++) {
            const emeaSummary = oracle.setRegionFilter('EMEA'),
                  result      = await runCrossWindowOperation({
                      buttonTestId: 'filter-region-emea',
                      expected    : {
                          absentCodes  : ['ORD-00002'],
                          cellChecks   : [
                              {field: 'code',   rowIndex: 0, text: 'ORD-00001'},
                              {field: 'region', rowIndex: 0, text: 'EMEA'},
                              {field: 'code',   rowIndex: 1, text: 'ORD-00003'},
                              {field: 'region', rowIndex: 1, text: 'EMEA'}
                          ],
                          summaryChecks: {
                              'detail-filter-state'  : 'EMEA',
                              'detail-row-count'     : String(emeaSummary.rowCount),
                              'detail-total-notional': String(emeaSummary.totalNotional)
                          }
                      },
                      framework   : arm,
                      page1,
                      page2
                  });

            if (iter >= warmupOffset) {
                filterSyncSamples.push(result)
            }
            await expect(page1.getByTestId('master-row-count')).toHaveText(String(emeaSummary.rowCount), {timeout: 5000});

            const allSummary = oracle.setRegionFilter('ALL');
            await runCrossWindowOperation({
                buttonTestId: 'filter-region-all',
                expected    : {
                    cellChecks   : [
                        {field: 'code', rowIndex: 0, text: 'ORD-00001'},
                        {field: 'code', rowIndex: 1, text: 'ORD-00002'}
                    ],
                    summaryChecks: {
                        'detail-filter-state'  : 'ALL',
                        'detail-row-count'     : String(allSummary.rowCount),
                        'detail-total-notional': String(allSummary.totalNotional)
                    }
                },
                framework   : arm,
                page1,
                page2
            });
            await expect(page1.getByTestId('master-row-count')).toHaveText(String(allSummary.rowCount), {timeout: 5000});
        }

        // Scenario 4: Sort Cross-Window Sync (id:ASC -> notional:DESC)
        const sortSyncSamples = [];
        for (let iter = 0; iter < totalIters; iter++) {
            oracle.setSortMode('notional:DESC');
            const row2   = oracle.getRow(2),
                  result = await runCrossWindowOperation({
                      buttonTestId: 'sort-notional-desc',
                      expected    : {
                          cellChecks   : [
                              {field: 'code',     rowIndex: 0, text: row2.code},
                              {field: 'notional', rowIndex: 0, text: String(row2.notional)}
                          ],
                          summaryChecks: {
                              'detail-sort-state': 'notional:DESC'
                          }
                      },
                      framework   : arm,
                      page1,
                      page2
                  });

            if (iter >= warmupOffset) {
                sortSyncSamples.push(result)
            }

            oracle.setSortMode('id:ASC');
            await runCrossWindowOperation({
                buttonTestId: 'sort-id-asc',
                expected    : {
                    cellChecks   : [{field: 'code', rowIndex: 0, text: 'ORD-00001'}],
                    summaryChecks: {'detail-sort-state': 'id:ASC'}
                },
                framework   : arm,
                page1,
                page2
            })
        }

        // Combined Filter + Sort functional parity verification (EMEA + notional:DESC -> ORD-00003 at top)
        const emeaCombinedSummary = oracle.setRegionFilter('EMEA');
        await runCrossWindowOperation({
            buttonTestId: 'filter-region-emea',
            expected    : {
                summaryChecks: {
                    'detail-filter-state': 'EMEA',
                    'detail-row-count'   : String(emeaCombinedSummary.rowCount)
                }
            },
            framework   : arm,
            page1,
            page2
        });

        oracle.setSortMode('notional:DESC');
        const row3 = oracle.getRow(3);
        await runCrossWindowOperation({
            buttonTestId: 'sort-notional-desc',
            expected    : {
                absentCodes  : ['ORD-00002'],
                cellChecks   : [
                    {field: 'code',     rowIndex: 0, text: row3.code},
                    {field: 'region',   rowIndex: 0, text: 'EMEA'},
                    {field: 'notional', rowIndex: 0, text: String(row3.notional)}
                ],
                summaryChecks: {
                    'detail-filter-state'  : 'EMEA',
                    'detail-row-count'     : String(emeaCombinedSummary.rowCount),
                    'detail-sort-state'    : 'notional:DESC',
                    'detail-total-notional': String(emeaCombinedSummary.totalNotional)
                }
            },
            framework   : arm,
            page1,
            page2
        });

        // Reset back to ALL + id:ASC before post-workload heap checkpoints
        const restoredSummary = oracle.setRegionFilter('ALL');
        await runCrossWindowOperation({
            buttonTestId: 'filter-region-all',
            expected    : {
                summaryChecks: {
                    'detail-filter-state': 'ALL',
                    'detail-row-count'   : String(restoredSummary.rowCount)
                }
            },
            framework   : arm,
            page1,
            page2
        });
        oracle.setSortMode('id:ASC');
        await runCrossWindowOperation({
            buttonTestId: 'sort-id-asc',
            expected    : {
                cellChecks   : [{field: 'code', rowIndex: 0, text: 'ORD-00001'}],
                summaryChecks: {'detail-sort-state': 'id:ASC'}
            },
            framework   : arm,
            page1,
            page2
        });

        // Checkpoint 2: Post-workload unforced JS heap
        const postWorkloadHeapUnforced = await sampleContextJsHeap({
            browser,
            expectedOrigin  : origin,
            expectedTopology: expectedHeapTopology,
            forceGc         : false,
            labeledPages,
            phase           : 'post_workload_unforced'
        });
        expect(postWorkloadHeapUnforced.complete, JSON.stringify(postWorkloadHeapUnforced.incompleteReasons)).toBe(true);

        // Checkpoint 3: Post-workload settled JS heap (2x HeapProfiler.collectGarbage per distinct isolate)
        const postWorkloadHeapSettled = await sampleContextJsHeap({
            browser,
            expectedOrigin  : origin,
            expectedTopology: expectedHeapTopology,
            forceGc         : true,
            labeledPages,
            phase           : 'post_workload_settled_gc'
        });
        expect(postWorkloadHeapSettled.complete, JSON.stringify(postWorkloadHeapSettled.incompleteReasons)).toBe(true);
        expect(postWorkloadHeapSettled.diagnostics.pagesShareIsolate).toBe(windowArrangement === 'popup');
        if (windowArrangement === 'independent') {
            expect(postWorkloadHeapSettled.diagnostics.distinctIsolateCount).toBeGreaterThanOrEqual(arm === 'neo' ? 3 : 2);
        }

        if (arm === 'neo') {
            const hasWorkerIsolate = postWorkloadHeapSettled.isolates.some(
                iso => iso.roles.includes('shared-app-worker')
            );
            expect(hasWorkerIsolate).toBe(true)
        }

        expect(errors).toEqual([]);

        const aggregateScenario = samples => ({
            combinedLongTaskBlockingMs: summarizeRounded(samples.map(s => s.combinedLongTaskBlockingMs)),
            paintLatencyMs            : summarizeRounded(samples.map(s => s.paintLatencyMs)),
            paintStampInFrameCount    : samples.filter(s => s.paintStampInFrame).length,
            samples,
            syncLatencyMs             : summarizeRounded(samples.map(s => s.syncLatencyMs)),
            window1LongTaskBlockingMs : summarizeRounded(samples.map(s => s.window1.longTaskTotalBlockingMs ?? 0)),
            window1LongTaskCount      : summarizeRounded(samples.map(s => s.window1.longTaskCount ?? 0)),
            window1MaxRafDeltaMs      : summarizeRounded(samples.map(s => s.window1.maxRafDeltaMs)),
            window2LongTaskBlockingMs : summarizeRounded(samples.map(s => s.window2.longTaskTotalBlockingMs ?? 0)),
            window2LongTaskCount      : summarizeRounded(samples.map(s => s.window2.longTaskCount ?? 0)),
            window2MaxRafDeltaMs      : summarizeRounded(samples.map(s => s.window2.maxRafDeltaMs))
        });

        return {
            arm,
            browserVersion,
            clockAlignment,
            domParity       : {
                detail: detailDomParity,
                master: masterDomParity
            },
            errors,
            heap            : {
                initialUnforced     : initialHeapUnforced,
                postWorkloadSettled : postWorkloadHeapSettled,
                postWorkloadUnforced: postWorkloadHeapUnforced
            },
            label,
            observedVersions,
            scenarios       : {
                bulkBatch1000: aggregateScenario(bulkBatchSamples),
                filterRegion : aggregateScenario(filterSyncSamples),
                singleRowEdit: aggregateScenario(singleRowSamples),
                sortNotional : aggregateScenario(sortSyncSamples)
            },
            topology,
            windowArrangement
        }
    } finally {
        if (page2 && !page2.isClosed()) {
            await page2.close().catch(() => {})
        }
        if (page1 && !page1.isClosed()) {
            await page1.close().catch(() => {})
        }
        if (context) {
            await context.close().catch(() => {})
        }
        await browser.close().catch(() => {})
    }
}

test.describe('Multi-Window Shared-State Sync Benchmark (SharedWorker vs BroadcastChannel)', () => {
    const runConfig   = resolveMultiWindowRunConfig(process.env, {repoRoot});
    const detailsPath = path.join(runConfig.outputDir, 'multi-window-details.json');

    let neoServer   = null;
    let reactServer = null;

    const details = {
        suite                : 'multi-window-sync',
        generatedAt          : null,
        config               : {
            pairs             : runConfig.pairs,
            samplesPerArm     : runConfig.samplesPerArm,
            warmup            : runConfig.warmup,
            maxLoad           : runConfig.maxLoad,
            allowBusyHost     : runConfig.allowBusyHost,
            outputDir         : runConfig.outputDir,
            windowArrangements: [...MULTI_WINDOW_WINDOW_ARRANGEMENTS],
            viewport          : VIEWPORT,
            gridLayout        : GRID_LAYOUT,
            dataset           : {
                bulkBatchSize,
                rowCount: defaultRowCount,
                seed    : defaultSeed
            }
        },
        arrangementComparison: null,
        secondaryMetrics     : [],
        pairs                : [],
        receiptFiles         : null
    };

    test.beforeAll(async () => {
        if (!fs.existsSync(NEO_PROD_INDEX)) {
            throw new Error(`Missing Neo production build at ${NEO_PROD_INDEX}. Run "npm run build:suites:neo" first.`);
        }
        if (!fs.existsSync(REACT_INDEX)) {
            throw new Error(`Missing React production build at ${REACT_INDEX}. Run "npm run build:suites:react" first.`);
        }

        neoServer   = await createStaticServer({rootDir: NEO_SUITE_ROOT}).start();
        reactServer = await createStaticServer({rootDir: REACT_DIST_DIR}).start();
    });

    test.afterAll(async () => {
        if (neoServer)   await neoServer.close();
        if (reactServer) await reactServer.close();

        details.generatedAt = new Date().toISOString();
        fs.mkdirSync(runConfig.outputDir, {recursive: true});
        fs.writeFileSync(detailsPath, `${JSON.stringify(details, null, 2)}\n`, 'utf8');
    });

    test('Paired alternating Neo.mjs SharedWorker vs React + AG Grid + BroadcastChannel (popup & independent)', async () => {
        test.setTimeout(Math.max(240000, runConfig.pairs * 150000));

        const loadBefore       = os.loadavg();
        const quietCheck       = checkMultiWindowQuietHost({runConfig, loadavg: loadBefore});
        const versions         = collectFrameworkVersions();
        const armSchedule      = buildAlternatingOrder(runConfig.pairs, {warmup: runConfig.warmup});
        const pairData         = Array.from({length: runConfig.pairs}, (_, idx) => ({
            pair        : idx + 1,
            arrangements: {
                popup      : {order: [], neo: null, react: null},
                independent: {order: [], neo: null, react: null}
            }
        }));
        const observedVersions = {neo: {}, react: {}};

        let browserVersion = null;

        for (let pairNum = 1; pairNum <= runConfig.pairs; pairNum++) {
            const pairSteps        = armSchedule.filter(step => step.pair === pairNum);
            const arrangementOrder = pairNum % 2 === 1
                ? [...MULTI_WINDOW_WINDOW_ARRANGEMENTS]
                : [...MULTI_WINDOW_WINDOW_ARRANGEMENTS].reverse();

            for (const arrangement of arrangementOrder) {
                for (const step of pairSteps) {
                    const entryUrl  = step.arm === 'neo'
                        ? `${neoServer.url}/dist/production/apps/multiwindow/index.html`
                        : `${reactServer.url}/apps/multiWindow/index.html`;
                    const detailUrl = step.arm === 'neo'
                        ? `${neoServer.url}/dist/production/apps/multiwindow/childapps/detail/index.html`
                        : `${reactServer.url}/apps/multiWindow/index.html?window=detail`;
                    const origin    = step.arm === 'neo' ? neoServer.url : reactServer.url;

                    const runResult = await executeFreshBrowserArm({
                        arm              : step.arm,
                        detailUrl,
                        entryUrl,
                        origin,
                        windowArrangement: arrangement,
                        warmup           : step.warmup,
                        samplesPerArm    : runConfig.samplesPerArm,
                        expectedVersions : versions
                    });

                    browserVersion = runResult.browserVersion;
                    Object.assign(observedVersions[step.arm], runResult.observedVersions);

                    const bucket = pairData[pairNum - 1].arrangements[arrangement];
                    bucket.order.push(step.arm);
                    bucket[step.arm] = runResult;

                    console.log(
                        `[MultiWindow][Pair ${pairNum}/${runConfig.pairs}][${arrangement}][${step.arm}] ` +
                        `singlePaint=${runResult.scenarios.singleRowEdit.paintLatencyMs.median}ms ` +
                        `bulkPaint=${runResult.scenarios.bulkBatch1000.paintLatencyMs.median}ms ` +
                        `filterPaint=${runResult.scenarios.filterRegion.paintLatencyMs.median}ms ` +
                        `sortPaint=${runResult.scenarios.sortNotional.paintLatencyMs.median}ms ` +
                        `heapSettled=${runResult.heap.postWorkloadSettled.deduplicatedUsedMiB}MiB ` +
                        `isolates=${runResult.heap.postWorkloadSettled.diagnostics.distinctIsolateCount} ` +
                        `sharedPageIso=${runResult.heap.postWorkloadSettled.diagnostics.pagesShareIsolate}`
                    );
                }
            }
        }

        const loadAfter = os.loadavg();
        assertMatchingFrameworkVersions(versions, observedVersions);

        const metrics          = buildMultiWindowMetrics(pairData, runConfig.pairs);
        const secondaryMetrics = buildMultiWindowSecondaryMetrics(pairData, runConfig.pairs);

        // Verify live DOM parity across every pair, both arrangements, and both windows
        const neoParity   = pairData[0].arrangements.popup.neo.domParity;
        const reactParity = pairData[0].arrangements.popup.react.domParity;

        for (const p of pairData) {
            for (const arrangement of MULTI_WINDOW_WINDOW_ARRANGEMENTS) {
                const neoRun   = p.arrangements[arrangement].neo;
                const reactRun = p.arrangements[arrangement].react;
                expect(neoRun.domParity.master.rowHeightPx).toBe(neoParity.master.rowHeightPx);
                expect(neoRun.domParity.detail.rowHeightPx).toBe(neoParity.master.rowHeightPx);
                expect(neoRun.domParity.master.visibleRows).toBe(neoParity.master.visibleRows);
                expect(neoRun.domParity.detail.visibleRows).toBe(neoParity.master.visibleRows);
                expect(reactRun.domParity.master.rowHeightPx).toBe(reactParity.master.rowHeightPx);
                expect(reactRun.domParity.detail.rowHeightPx).toBe(reactParity.master.rowHeightPx);
                expect(reactRun.domParity.master.visibleRows).toBe(reactParity.master.visibleRows);
                expect(reactRun.domParity.detail.visibleRows).toBe(reactParity.master.visibleRows);
            }
        }

        const summarizeArmArrangement = (arm, arrangement) => {
            const runs = pairData.map(p => p.arrangements[arrangement][arm]);
            return {
                distinctIsolateCounts: [...new Set(runs.map(r => r.heap.postWorkloadSettled.diagnostics.distinctIsolateCount))],
                pagesShareIsolate    : runs.every(r => r.heap.postWorkloadSettled.diagnostics.pagesShareIsolate),
                singleEditPaintMs    : summarizeRounded(runs.map(r => r.scenarios.singleRowEdit.paintLatencyMs.median)).median,
                bulkEditPaintMs      : summarizeRounded(runs.map(r => r.scenarios.bulkBatch1000.paintLatencyMs.median)).median,
                filterPaintMs        : summarizeRounded(runs.map(r => r.scenarios.filterRegion.paintLatencyMs.median)).median,
                sortPaintMs          : summarizeRounded(runs.map(r => r.scenarios.sortNotional.paintLatencyMs.median)).median,
                settledHeapMiB       : summarizeRounded(runs.map(r => r.heap.postWorkloadSettled.deduplicatedUsedMiB)).median
            };
        };

        const arrangementComparison = {
            neo  : {
                popup      : summarizeArmArrangement('neo', 'popup'),
                independent: summarizeArmArrangement('neo', 'independent')
            },
            react: {
                popup      : summarizeArmArrangement('react', 'popup'),
                independent: summarizeArmArrangement('react', 'independent')
            }
        };

        const host = collectHostMetadata({
            browser   : browserVersion,
            loadBefore,
            loadAfter,
            cwd       : repoRoot
        });

        const receipt = buildMultiWindowReceipt({
            pairs           : runConfig.pairs,
            warmup          : runConfig.warmup,
            parity          : {
                neoRowHeightPx  : neoParity.master.rowHeightPx,
                reactRowHeightPx: reactParity.master.rowHeightPx,
                neoVisibleRows  : neoParity.master.visibleRows,
                reactVisibleRows: reactParity.master.visibleRows
            },
            metrics,
            host,
            quietCheck,
            versions,
            observedVersions,
            notes           : [
                `Dataset: ${defaultRowCount.toLocaleString('en-US')} deterministic rows (seed ${defaultSeed}, bulk batch ${bulkBatchSize.toLocaleString('en-US')} rows), ${runConfig.samplesPerArm} measured samples per scenario inside each of ${runConfig.pairs} alternating fresh-browser pairs per arrangement (warmup=${runConfig.warmup}).`,
                'Unified end-of-clock: all four actions stamp post-paint completion via installAfterPaintStampInBrowser (tracking requestAnimationFrame inFrame state and stamping on a MessageChannel task after the frame paints, avoiding a +1 frame penalty when DOM updates flush inside rAF).',
                `Window arrangements verified on both arms: popup (window.open, pagesShareIsolate=true; distinct isolates Neo=${arrangementComparison.neo.popup.distinctIsolateCounts.join('/')}, React=${arrangementComparison.react.popup.distinctIsolateCounts.join('/')}) and independent (direct URL via context.newPage, pagesShareIsolate=false; distinct isolates Neo=${arrangementComparison.neo.independent.distinctIsolateCounts.join('/')}, React=${arrangementComparison.react.independent.distinctIsolateCounts.join('/')}).`,
                `Window parity verified on both Master and Detail across both arrangements (${VIEWPORT.width}x${VIEWPORT.height}): Neo rowHeight=${neoParity.master.rowHeightPx}px, headerHeight=${neoParity.master.headerHeightPx}px, visibleRows=${neoParity.master.visibleRows}; React rowHeight=${reactParity.master.rowHeightPx}px, headerHeight=${reactParity.master.headerHeightPx}px, visibleRows=${reactParity.master.visibleRows}.`,
                'Scope: compares Neo.mjs SharedWorker (single Turbo Mode Neo.data.Store, useVdomWorker: false) against React + AG Grid Community (animateRows={false}, explicit 32px rowHeight, getRowId, single batched applyTransaction, post-first BroadcastChannel handlers, api.getDisplayedRowCount() on filter).',
                'Primary receipt table counts each distinct question once per window arrangement (5 questions x 2 arrangements = 10 rows). Secondary diagnostics (DOM-valid sub-timings, Long Task blocking, per-window max RAF deltas, unforced heap checkpoints, and per-isolate breakdowns) are recorded in multi-window-details.json.'
            ]
        });

        const written = writeReceipt(runConfig.outputDir, receipt, {basename: 'multi-window-receipt'});

        details.arrangementComparison = arrangementComparison;
        details.secondaryMetrics      = secondaryMetrics;
        details.pairs                 = pairData;
        details.receiptFiles          = {
            ...written,
            detailsPath
        };

        test.info().annotations.push(
            {description: written.jsonPath, type: 'multiWindowReceiptJson'},
            {description: written.mdPath,   type: 'multiWindowReceiptMarkdown'},
            {description: detailsPath,      type: 'multiWindowDetailsJson'}
        );

        expect(receipt.parity.rowHeightMatched).toBe(true);
        expect(receipt.parity.visibleRowsMatched).toBe(true);
        expect(receipt.parity.parityMatched).toBe(true);

        console.log(
            `\n[MultiWindow] Receipt written (publishable=${receipt.publishable}):\n` +
            `  JSON:    ${written.jsonPath}\n` +
            `  MD:      ${written.mdPath}\n` +
            `  Details: ${detailsPath}`
        );
    });
});
