/**
 * @summary Paired alternating 60 Hz Live-Stream Ticker + Concurrent Scroll benchmark comparing
 * production-built Neo.mjs (`apps/suites/neo/apps/livestream`) against React 19 + AG Grid Community
 * (`apps/suites/react/apps/liveStream`) on the shared benchmark floor (self-managed static servers,
 * paired alternating fresh browsers, warm-up per arm, quiet-host guard, measured DOM parity,
 * runtime framework version verification, and honest JSON + Markdown receipts under `test-results/live-stream/`).
 *
 * Includes strictly separated empirical correctness controls (queued unmounted writes + negative stale-node
 * control, and 4-arm delivery-vs-supersession replay) that never mix into timed throughput measurements.
 */
import {chromium, expect, test} from '@playwright/test';
import fs                       from 'node:fs';
import os                       from 'node:os';
import path                     from 'node:path';
import {fileURLToPath}          from 'node:url';
import {
    GRID_LAYOUT,
    datasetRecipeVersion,
    decodeStreamTickFromNumber7,
    defaultColumns,
    defaultPinnedTargetIds,
    defaultRows,
    defaultSeedOffset,
    queuedWriteControl,
    replayInterventions
} from '../../apps/suites/shared/liveStream/streamGenerator.mjs';
import {
    assertMatchingFrameworkVersions,
    collectFrameworkVersions,
    collectHostMetadata,
    writeReceipt
} from '../utils/receipt-writer.mjs';
import {createStaticServer} from '../utils/static-server.mjs';
import {buildAlternatingOrder} from '../utils/stats.mjs';
import {
    LIVE_STREAM_PHASE_NAMES,
    buildLiveStreamMetrics,
    buildLiveStreamPhaseSchedule,
    buildLiveStreamReceipt,
    buildStreamPhaseOffsets,
    checkLiveStreamQuietHost,
    computeTickToPaintLatencies,
    computeVisibleRowUpdateStats,
    evaluatePhaseStepParity,
    evaluateThroughputCheck,
    resolveLiveStreamRunConfig,
    summarizeStreamAccounting,
    summarizeStreamMetrics
} from './live-stream-receipt.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);
const repoRoot   = path.resolve(__dirname, '../..');

const NEO_SUITE_ROOT = path.join(repoRoot, 'apps/suites/neo');
const NEO_PROD_INDEX = path.join(NEO_SUITE_ROOT, 'dist/production/apps/livestream/index.html');
const REACT_DIST_DIR = path.join(repoRoot, 'apps/suites/react/dist');
const REACT_INDEX    = path.join(REACT_DIST_DIR, 'apps/liveStream/index.html');
const VIEWPORT       = GRID_LAYOUT.viewport;
const TARGET_FIELDS  = ['number7', 'number8', 'number9'];

/**
 * @summary Waits for `count` animation frames in the browser context.
 * @param {import('@playwright/test').Page} page
 * @param {Number} [count=2]
 */
async function waitAnimationFrames(page, count = 2) {
    await page.evaluate((frames) => new Promise((resolve) => {
        let remaining = frames;
        const step = () => {
            if (--remaining <= 0) resolve();
            else requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
    }), count);
}

/**
 * @summary Navigates to the production Neo or React live-stream app and waits for full grid + data readiness.
 * @param {import('@playwright/test').Page} page
 * @param {'neo'|'react'} arm
 * @param {String} baseUrl
 * @param {Object} [options]
 * @param {String} [options.query='']
 * @returns {Promise<{url: String, config: Object, topology: Object, observedVersions: Object}>}
 */
async function openLiveStreamPage(page, arm, baseUrl, {query = ''} = {}) {
    const url = `${baseUrl}${query}`;
    await page.goto(url, {waitUntil: 'domcontentloaded'});

    if (arm === 'neo') {
        await page.waitForFunction(() => {
            const ctrl = window.LiveStream?.StreamController;
            if (!ctrl || typeof ctrl.isStreamReady !== 'function') return false;
            const cell = document.querySelector('.neo-grid-row[data-row-id="0"] .neo-grid-cell[data-field="number7"]');
            return Boolean(cell && cell.textContent.trim().length > 0);
        }, null, {timeout: 45000});

        for (let attempt = 0; attempt < 100; attempt++) {
            const ready = await page.evaluate(() => window.LiveStream.StreamController.isStreamReady({}));
            if (ready) break;
            await page.waitForTimeout(50);
        }

        const config = await page.evaluate(() => window.LiveStream.StreamController.getStreamConfig({}));
        const topology = await page.evaluate(() => ({
            environment  : window.Neo?.config?.environment || null,
            hasVdomWorker: Boolean(
                window.Neo?.worker?.Manager?.getWorker?.('vdom') ||
                window.Neo?.worker?.Manager?.workers?.vdom?.worker
            ),
            neoVersion   : window.Neo?.config?.version || null,
            useVdomWorker: Boolean(window.Neo?.config?.useVdomWorker)
        }));

        expect(topology.environment).toBe('dist/production');

        return {
            url,
            config,
            topology,
            observedVersions: {'neo.mjs': topology.neoVersion ?? config.neoVersion ?? null}
        };
    }

    await page.waitForFunction(() => {
        const harness = window.__liveStreamHarness;
        if (!harness || !harness.isStreamReady()) return false;
        const cell = document.querySelector('.ag-row[row-index="0"] .ag-cell[col-id="number7"]');
        return Boolean(cell && cell.textContent.trim().length > 0);
    }, null, {timeout: 45000});

    const config    = await page.evaluate(() => window.__liveStreamHarness.getStreamConfig());
    const reactMeta = await page.evaluate(() => ({
        isViteDev: Boolean(document.querySelector('script[src*="/@vite/client"]')),
        runtime  : window.__liveStreamRuntime || null
    }));

    expect(reactMeta.isViteDev).toBe(false);

    return {
        url,
        config,
        topology: {
            environment: 'production',
            adapterMode: config.adapterMode
        },
        observedVersions: {
            react              : reactMeta.runtime?.react ?? null,
            'ag-grid-community': reactMeta.runtime?.['ag-grid-community'] ?? null
        }
    };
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
                document.querySelector('.ag-body-viewport') ||
                document.querySelector('.ag-grid-viewport') ||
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
 * @summary Reads rendered DOM cell values for a target row index and optional identity on either arm.
 * @param {import('@playwright/test').Page} page
 * @param {'neo'|'react'} arm
 * @param {Number} rowIndex
 * @param {String[]} fields
 * @param {String|null} [expectedRecordId=null]
 * @returns {Promise<Object>}
 */
async function readRenderedRowCells(page, arm, rowIndex, fields, expectedRecordId = null) {
    return page.evaluate(({arm, rowIndex, fields, expectedRecordId}) => {
        const rowSelector = arm === 'neo'
            ? `.neo-grid-row[data-row-id="${rowIndex}"]`
            : `.ag-row[row-index="${rowIndex}"]`;

        const rowEl = document.querySelector(rowSelector);
        if (!rowEl) {
            return {present: false, domIdentity: null, identityMatches: false, values: {}};
        }

        const domIdentity = arm === 'neo'
            ? rowEl.getAttribute('data-record-id')
            : rowEl.getAttribute('row-id');

        const values = {};
        for (const field of fields) {
            const cellSelector = arm === 'neo'
                ? `.neo-grid-cell[data-field="${field}"]`
                : `.ag-cell[col-id="${field}"]`;
            const cell = rowEl.querySelector(cellSelector);
            const raw  = cell ? cell.textContent.trim() : null;
            values[field] = raw !== null && /^-?\d+$/.test(raw) ? Number(raw) : raw;
        }

        return {
            present        : true,
            domIdentity,
            identityMatches: expectedRecordId === null ? true : domIdentity === String(expectedRecordId),
            values
        };
    }, {arm, rowIndex, fields, expectedRecordId});
}

/**
 * @summary Reads the vertical scroll viewport metrics (`scrollTop`, `rowHeight`, bounding box center) for either arm.
 * @param {import('@playwright/test').Page} page
 * @param {'neo'|'react'} arm
 * @returns {Promise<Object>}
 */
async function getScrollViewportMetrics(page, arm) {
    return page.evaluate((arm) => {
        const scroller = arm === 'neo'
            ? document.querySelector('.neo-grid-view')
            : (document.querySelector('.ag-body-viewport') ||
               document.querySelector('.ag-grid-viewport') ||
               document.querySelector('.ag-body-vertical-scroll-viewport'));
        const rowSelector = arm === 'neo' ? '.neo-grid-row[data-row-id]' : '.ag-row[row-index]';
        const sampleRow   = document.querySelector(rowSelector);

        if (!scroller) {
            throw new Error(`Scroll viewport not found for arm "${arm}".`);
        }

        const rect      = scroller.getBoundingClientRect(),
              rowHeight = sampleRow
                  ? (parseFloat(sampleRow.style.height) || sampleRow.getBoundingClientRect().height || 32)
                  : 32;

        return {
            scrollTop   : scroller.scrollTop,
            scrollHeight: scroller.scrollHeight,
            clientHeight: scroller.clientHeight,
            rowHeight,
            centerX     : rect.left + rect.width / 2,
            centerY     : rect.top + rect.height / 2
        };
    }, arm);
}

/**
 * @summary Scrolls directly to a target zero-based row index and waits until the row and target field render in view.
 * @param {import('@playwright/test').Page} page
 * @param {'neo'|'react'} arm
 * @param {Number} rowIndex
 * @param {String} [field='number7']
 */
async function scrollToRowAndWait(page, arm, rowIndex, field = 'number7') {
    await page.evaluate(({arm, rowIndex}) => {
        const rowSelector = arm === 'neo' ? '.neo-grid-row[data-row-id]' : '.ag-row[row-index]',
              sampleRow   = document.querySelector(rowSelector),
              rowHeight   = sampleRow
                  ? (parseFloat(sampleRow.style.height) || sampleRow.getBoundingClientRect().height || 32)
                  : 32,
              targetTop   = Math.max(0, rowIndex * rowHeight - rowHeight * 2);

        if (arm === 'neo') {
            const scroller = document.querySelector('.neo-grid-view');
            if (!scroller) throw new Error('Neo scroll viewport (.neo-grid-view) not found.');
            scroller.scrollTop = targetTop;
            return;
        }

        const bodyViewport = document.querySelector('.ag-body-viewport') || document.querySelector('.ag-grid-viewport'),
              vScroller    = document.querySelector('.ag-body-vertical-scroll-viewport');

        if (!bodyViewport && !vScroller) {
            throw new Error('AG Grid scroll viewport not found.');
        }
        if (bodyViewport) bodyViewport.scrollTop = targetTop;
        if (vScroller && vScroller !== bodyViewport) vScroller.scrollTop = targetTop;
    }, {arm, rowIndex});

    await page.waitForFunction(({arm, rowIndex, field}) => {
        const scroller = arm === 'neo'
            ? document.querySelector('.neo-grid-view')
            : (document.querySelector('.ag-body-viewport') ||
               document.querySelector('.ag-grid-viewport') ||
               document.querySelector('.ag-body-vertical-scroll-viewport'));
        const cellSelector = arm === 'neo'
            ? `.neo-grid-row[data-row-id="${rowIndex}"] .neo-grid-cell[data-field="${field}"]`
            : `.ag-row[row-index="${rowIndex}"] .ag-cell[col-id="${field}"]`;
        const cell = document.querySelector(cellSelector);

        if (!scroller || !cell || cell.textContent.trim().length === 0) return false;

        const vr = scroller.getBoundingClientRect(),
              cr = cell.getBoundingClientRect();

        const visibleH = Math.min(cr.bottom, vr.bottom) - Math.max(cr.top, vr.top),
              visibleW = Math.min(cr.right, vr.right) - Math.max(cr.left, vr.left);

        return visibleH >= 8 && visibleW >= 8;
    }, {arm, rowIndex, field}, {timeout: 15000});
}

/**
 * @summary Checks whether a target row is completely unmounted from the DOM and mounted virtual range.
 * @param {import('@playwright/test').Page} page
 * @param {'neo'|'react'} arm
 * @param {Number} rowIndex
 * @param {Number} id
 * @param {String|null} [recordId=null]
 * @returns {Promise<{unmountedInDom: Boolean, unmountedInRange: Boolean, scrollTop: Number}>}
 */
async function checkRowUnmounted(page, arm, rowIndex, id, recordId = null) {
    const domState = await page.evaluate(({arm, rowIndex, id, recordId}) => {
        const scroller = arm === 'neo'
            ? document.querySelector('.neo-grid-view')
            : (document.querySelector('.ag-body-viewport') ||
               document.querySelector('.ag-grid-viewport') ||
               document.querySelector('.ag-body-vertical-scroll-viewport'));

        if (arm === 'neo') {
            const byIndex  = document.querySelector(`.neo-grid-row[data-row-id="${rowIndex}"]`),
                  byRecord = recordId ? document.querySelector(`.neo-grid-row[data-record-id="${recordId}"]`) : null;
            return {
                unmountedInDom: !byIndex && !byRecord,
                scrollTop     : scroller?.scrollTop ?? 0
            };
        }

        const byIndex = document.querySelector(`.ag-row[row-index="${rowIndex}"]`),
              byId    = document.querySelector(`.ag-row[row-id="${id}"]`);
        return {
            unmountedInDom: !byIndex && !byId,
            scrollTop     : scroller?.scrollTop ?? 0
        };
    }, {arm, rowIndex, id, recordId});

    let unmountedInRange = domState.unmountedInDom;
    if (arm === 'neo') {
        const inspection = await page.evaluate(
            (targetId) => window.LiveStream.StreamController.getRowInspection({id: targetId}),
            id
        );
        if (Array.isArray(inspection.mountedRows) && inspection.mountedRows.length === 2) {
            const [start, end] = inspection.mountedRows;
            unmountedInRange = rowIndex < start || rowIndex >= end;
        }
    }

    return {
        ...domState,
        unmountedInRange
    };
}

/**
 * @summary Installs a lightweight Main-Thread telemetry probe capturing RAF frame intervals (`ms`),
 * W3C Long Tasks, live viewport visible row-ID snapshots, and pre-paint DOM sentinel tick observations
 * triggered via a `ResizeObserver` pulse element that runs after all `requestAnimationFrame` callbacks
 * and layout for each frame, right before paint.
 * @param {{arm: 'neo'|'react', sentinelIds: String[]}} config
 */
function installLiveStreamProbeInBrowser({arm, sentinelIds}) {
    const sentinelRowIds      = new Set(sentinelIds);
    const frameIntervalsMs    = [];
    const longTaskDurationsMs = [];
    const shownFrames         = [];
    const visibleRowSnapshots = [];
    const seenTicks           = new Set();
    const observedSentinels   = new Set();

    let rafId            = null,
        lastRafMs        = null,
        frameAt          = 0,
        running          = false,
        highestShownTick = 0,
        lastVisibleSig   = '',
        pulseEl          = null,
        resizeObserver   = null,
        observer         = null,
        ltObs            = null;

    const parseTick = (text) => {
        const value = Number(text);
        if (!Number.isFinite(value) || value < 10100) return null;
        return Math.floor((value - 10000) / 100);
    };

    const findScroller = () => arm === 'neo'
        ? document.querySelector('.neo-grid-view')
        : (document.querySelector('.ag-body-viewport') ||
           document.querySelector('.ag-grid-viewport') ||
           document.querySelector('.ag-body-vertical-scroll-viewport'));

    const sampleVisibleFrame = (paintEpochMs, {recordTicks = true} = {}) => {
        const scroller = findScroller();
        if (!scroller) return;

        const vr                 = scroller.getBoundingClientRect(),
              rows               = arm === 'neo'
                  ? document.querySelectorAll('.neo-grid-row[data-row-id]')
                  : document.querySelectorAll('.ag-row[row-index]'),
              visibleIds         = [],
              frameSentinelTicks = [];

        for (const row of rows) {
            const rr       = row.getBoundingClientRect(),
                  visibleH = Math.min(rr.bottom, vr.bottom) - Math.max(rr.top, vr.top);

            if (visibleH < 8) continue;

            const idCell = arm === 'neo'
                ? row.querySelector('.neo-grid-cell[data-field="id"]')
                : row.querySelector('.ag-cell[col-id="id"]');

            const rowKey = arm === 'react'
                ? (row.getAttribute('row-id') || idCell?.textContent.trim() || null)
                : (idCell ? idCell.textContent.trim() : null);

            if (!rowKey) continue;

            const numericId = Number(rowKey);
            if (Number.isInteger(numericId)) {
                visibleIds.push(numericId);
            }

            if (!recordTicks || !sentinelRowIds.has(rowKey)) continue;

            const n7Cell = arm === 'neo'
                ? row.querySelector('.neo-grid-cell[data-field="number7"]')
                : row.querySelector('.ag-cell[col-id="number7"]');

            if (!n7Cell) continue;

            const cr        = n7Cell.getBoundingClientRect(),
                  cellVisH  = Math.min(cr.bottom, vr.bottom) - Math.max(cr.top, vr.top),
                  cellVisW  = Math.min(cr.right, vr.right) - Math.max(cr.left, vr.left);

            if (cellVisH < 8 || cellVisW < 8) continue;

            const tickId = parseTick(n7Cell.textContent.trim());
            if (tickId === null) continue;

            observedSentinels.add(rowKey);
            seenTicks.add(tickId);
            frameSentinelTicks.push(tickId);
        }

        if (visibleIds.length > 0) {
            visibleIds.sort((a, b) => a - b);
            const sig = visibleIds.join(',');
            if (sig !== lastVisibleSig) {
                lastVisibleSig = sig;
                visibleRowSnapshots.push({
                    at : Math.round(paintEpochMs * 1000) / 1000,
                    ids: visibleIds
                });
            }
        }

        if (recordTicks && frameSentinelTicks.length > 0) {
            let minTick = frameSentinelTicks[0];
            for (let i = 1; i < frameSentinelTicks.length; i++) {
                if (frameSentinelTicks[i] < minTick) {
                    minTick = frameSentinelTicks[i];
                }
            }

            if (minTick > highestShownTick) {
                highestShownTick = minTick;
                shownFrames.push({
                    tickId: minTick,
                    at    : Math.round(paintEpochMs * 1000) / 1000
                });
            }
        }
    };

    const rafLoop = (now) => {
        if (!running) return;
        if (lastRafMs !== null) {
            frameIntervalsMs.push(Math.round((now - lastRafMs) * 1000) / 1000);
        }
        lastRafMs = now;
        frameAt   = performance.timeOrigin + performance.now();
        if (pulseEl) {
            pulseEl.style.width = pulseEl.style.width === '1px' ? '2px' : '1px';
        }
        rafId = requestAnimationFrame(rafLoop);
    };

    window.__liveStreamBenchmarkProbe = {
        start() {
            running   = true;
            lastRafMs = null;
            frameAt   = 0;

            sampleVisibleFrame(performance.timeOrigin + performance.now(), {recordTicks: false});

            pulseEl = document.body.appendChild(document.createElement('div'));
            pulseEl.style.cssText = 'position:fixed;left:0;top:0;height:1px;width:1px;visibility:hidden';
            resizeObserver = new ResizeObserver(() => {
                if (!running || !frameAt) return;
                frameAt = 0;
                sampleVisibleFrame(performance.timeOrigin + performance.now(), {recordTicks: true});
            });
            resizeObserver.observe(pulseEl);

            if (typeof PerformanceObserver !== 'undefined' &&
                PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
                ltObs = new PerformanceObserver((list) => {
                    for (const entry of list.getEntries()) {
                        longTaskDurationsMs.push(Math.round(entry.duration * 1000) / 1000);
                    }
                });
                ltObs.observe({type: 'longtask'});
            }

            const target = findScroller();
            if (target) {
                observer = new MutationObserver(() => {
                    window.__liveStreamBenchmarkProbe.domMutationCallbacks++;
                });
                observer.observe(target, {characterData: true, childList: true, subtree: true});
            }

            rafId = requestAnimationFrame(rafLoop);
        },

        stop() {
            running = false;
            frameAt = 0;

            if (rafId !== null) {
                cancelAnimationFrame(rafId);
                rafId = null;
            }
            if (resizeObserver) {
                resizeObserver.disconnect();
                resizeObserver = null;
            }
            if (pulseEl) {
                pulseEl.remove();
                pulseEl = null;
            }
            if (ltObs) {
                for (const entry of ltObs.takeRecords()) {
                    longTaskDurationsMs.push(Math.round(entry.duration * 1000) / 1000);
                }
                ltObs.disconnect();
                ltObs = null;
            }
            if (observer) {
                observer.disconnect();
                observer = null;
            }

            return {
                frameIntervalsMs,
                longTaskDurationsMs,
                shownFrames,
                visibleRowSnapshots,
                distinctVisibleTicksObserved: seenTicks.size,
                observedSentinelRowKeys     : Array.from(observedSentinels),
                domMutationCallbacks        : window.__liveStreamBenchmarkProbe.domMutationCallbacks
            };
        },

        domMutationCallbacks: 0
    };
}

/**
 * @summary Executes the empirical queued unmounted writes control on a single page.
 * @param {import('@playwright/test').Page} page
 * @param {'neo'|'react'} arm
 * @param {String} baseUrl
 * @param {Object} [options]
 * @param {'queued-state'|'stale-node'} [options.adapterMode='queued-state']
 * @returns {Promise<Object>}
 */
async function runQueuedUnmountedWriteControl(page, arm, baseUrl, {adapterMode = 'queued-state'} = {}) {
    await page.setViewportSize(VIEWPORT);

    const query = arm === 'react' && adapterMode === 'stale-node' ? '?adapterMode=stale-node' : '';
    await openLiveStreamPage(page, arm, baseUrl, {query});

    const {
        targetRowIndex,
        targetId,
        expectedBaseline,
        write1,
        write2,
        wheelStepsToUnmount,
        concurrentWheelCount,
        concurrentWheelDeltaY,
        settleCheckDelayMs
    } = queuedWriteControl;

    // 1. Visit zero-based row 15000 (key 15001) and verify baseline number7, number8, number9 together
    await scrollToRowAndWait(page, arm, targetRowIndex, 'number9');
    await waitAnimationFrames(page, 2);

    const baselineInspection = arm === 'neo'
        ? await page.evaluate((id) => window.LiveStream.StreamController.getRowInspection({id}), targetId)
        : await page.evaluate((id) => window.__liveStreamHarness.getRowInspection({id}), targetId);

    const expectedDomId = arm === 'neo' ? baselineInspection.recordId : String(targetId);
    const baselineDom   = await readRenderedRowCells(page, arm, targetRowIndex, TARGET_FIELDS, expectedDomId);

    expect(baselineInspection.backingRow.number7).toBe(expectedBaseline.number7);
    expect(baselineInspection.backingRow.number8).toBe(expectedBaseline.number8);
    expect(baselineInspection.backingRow.number9).toBe(expectedBaseline.number9);
    expect(baselineDom.present).toBe(true);
    expect(baselineDom.identityMatches).toBe(true);
    expect(baselineDom.values).toEqual(expectedBaseline);

    // 2. Wheel down 90 row heights until row 15000 is confirmed unmounted
    const viewportMetrics = await getScrollViewportMetrics(page, arm);
    await page.mouse.move(viewportMetrics.centerX, viewportMetrics.centerY);

    const totalUnmountDelta = wheelStepsToUnmount * viewportMetrics.rowHeight,
          unmountChunks     = 10,
          chunkDelta        = Math.ceil(totalUnmountDelta / unmountChunks);

    for (let i = 0; i < unmountChunks; i++) {
        await page.mouse.wheel(0, chunkDelta);
        await waitAnimationFrames(page, 1);
    }

    await page.waitForFunction(({arm, rowIndex, id, recordId}) => {
        if (arm === 'neo') {
            return !document.querySelector(`.neo-grid-row[data-row-id="${rowIndex}"]`) &&
                (!recordId || !document.querySelector(`.neo-grid-row[data-record-id="${recordId}"]`));
        }
        return !document.querySelector(`.ag-row[row-index="${rowIndex}"]`) &&
            !document.querySelector(`.ag-row[row-id="${id}"]`);
    }, {arm, rowIndex: targetRowIndex, id: targetId, recordId: expectedDomId}, {timeout: 10000});

    const unmountedBeforeBurst = await checkRowUnmounted(page, arm, targetRowIndex, targetId, expectedDomId);
    expect(unmountedBeforeBurst.unmountedInDom).toBe(true);
    expect(unmountedBeforeBurst.unmountedInRange).toBe(true);
    expect(unmountedBeforeBurst.scrollTop).toBeGreaterThan(viewportMetrics.scrollTop);

    // 3. Send 9 × 160 px wheel inputs; between first and last input submit BOTH writes without yielding
    const preWriteWheels  = 2,
          postWriteWheels = concurrentWheelCount - preWriteWheels;

    for (let i = 0; i < preWriteWheels; i++) {
        await page.mouse.wheel(0, concurrentWheelDeltaY);
        await waitAnimationFrames(page, 1);
    }

    const unmountedBeforeWrites = await checkRowUnmounted(page, arm, targetRowIndex, targetId, expectedDomId);
    expect(unmountedBeforeWrites.unmountedInDom).toBe(true);
    expect(unmountedBeforeWrites.scrollTop).toBeGreaterThan(unmountedBeforeBurst.scrollTop);

    const writeReceipt = arm === 'neo'
        ? await page.evaluate((writes) => window.LiveStream.StreamController.submitQueuedWritePair({writes}), [write1, write2])
        : await page.evaluate(({writes, adapterMode}) => window.__liveStreamHarness.submitQueuedWritePair({writes, adapterMode}), {
            writes     : [write1, write2],
            adapterMode
        });

    for (let i = 0; i < postWriteWheels; i++) {
        await page.mouse.wheel(0, concurrentWheelDeltaY);
        await waitAnimationFrames(page, 1);
    }

    const unmountedAfterWrites = await checkRowUnmounted(page, arm, targetRowIndex, targetId, expectedDomId);
    expect(unmountedAfterWrites.unmountedInDom).toBe(true);
    expect(unmountedAfterWrites.scrollTop).toBeGreaterThan(unmountedBeforeWrites.scrollTop);

    // 4. Scroll back to row 15000 and verify immediately AND 350 ms later
    await scrollToRowAndWait(page, arm, targetRowIndex, 'number9');
    await waitAnimationFrames(page, 2);

    const immediateInspection = arm === 'neo'
        ? await page.evaluate((id) => window.LiveStream.StreamController.getRowInspection({id}), targetId)
        : await page.evaluate((id) => window.__liveStreamHarness.getRowInspection({id}), targetId);

    const returnedDomId = arm === 'neo' ? immediateInspection.recordId : String(targetId);
    const immediateDom  = await readRenderedRowCells(page, arm, targetRowIndex, TARGET_FIELDS, returnedDomId);

    await page.waitForTimeout(settleCheckDelayMs);

    const settledInspection = arm === 'neo'
        ? await page.evaluate((id) => window.LiveStream.StreamController.getRowInspection({id}), targetId)
        : await page.evaluate((id) => window.__liveStreamHarness.getRowInspection({id}), targetId);

    const settledDom = await readRenderedRowCells(page, arm, targetRowIndex, TARGET_FIELDS, returnedDomId);

    return {
        arm,
        adapterMode,
        scrollOffsets: {
            initial     : viewportMetrics.scrollTop,
            afterUnmount: unmountedBeforeBurst.scrollTop,
            beforeWrites: unmountedBeforeWrites.scrollTop,
            afterWrites : unmountedAfterWrites.scrollTop
        },
        writeReceipt,
        immediate: {
            backingRow     : immediateInspection.backingRow,
            domValues      : immediateDom.values,
            identityMatches: immediateDom.identityMatches,
            domIdentity    : immediateDom.domIdentity,
            expectedDomId  : returnedDomId
        },
        settled350ms: {
            backingRow     : settledInspection.backingRow,
            domValues      : settledDom.values,
            identityMatches: settledDom.identityMatches,
            domIdentity    : settledDom.domIdentity
        }
    };
}

/**
 * @summary Runs a short discarded warm-up stream + scroll + filter burst inside the fresh browser context
 * before reloading the page for the measured timed run.
 * @param {import('@playwright/test').Page} page
 * @param {'neo'|'react'} arm
 * @param {{hz: Number, updatesPerSec: Number, warmupMs: Number}} runConfig
 */
async function runDiscardedWarmup(page, arm, runConfig) {
    const viewport = await getScrollViewportMetrics(page, arm);
    await page.mouse.move(viewport.centerX, viewport.centerY);

    if (arm === 'neo') {
        await page.evaluate(({hz, updatesPerSec}) => window.LiveStream.StreamController.startStream({hz, updatesPerSec}), {
            hz           : runConfig.hz,
            updatesPerSec: runConfig.updatesPerSec
        });
    } else {
        await page.evaluate(({hz, updatesPerSec}) => window.__liveStreamHarness.startStream({hz, updatesPerSec}), {
            hz           : runConfig.hz,
            updatesPerSec: runConfig.updatesPerSec
        });
    }

    const halfWarmup = Math.max(200, Math.round(runConfig.warmupMs / 2));
    await page.mouse.wheel(0, 240);
    await page.waitForTimeout(halfWarmup);

    if (arm === 'neo') {
        await page.evaluate(() => window.LiveStream.StreamController.setFilter({firstname: 'Amanda'}));
        await page.waitForTimeout(Math.max(150, runConfig.warmupMs - halfWarmup));
        await page.evaluate(() => window.LiveStream.StreamController.setFilter({firstname: ''}));
        await page.evaluate(() => window.LiveStream.StreamController.stopStream({}));
    } else {
        await page.evaluate(() => window.__liveStreamHarness.setFilter({firstname: 'Amanda'}));
        await page.waitForTimeout(Math.max(150, runConfig.warmupMs - halfWarmup));
        await page.evaluate(() => window.__liveStreamHarness.setFilter({firstname: ''}));
        await page.evaluate(() => window.__liveStreamHarness.stopStream());
    }
}

/**
 * @summary Runs the fixed four-phase concurrent scroll and live filter schedule while the 60 Hz / 1,000 updates/sec
 * stream is active on a production-built comparator inside a fresh Chromium browser process.
 * @param {Object} options
 * @param {'neo'|'react'} options.arm
 * @param {String} options.entryUrl
 * @param {Boolean} options.warmup
 * @param {Object} options.runConfig
 * @param {Object} options.phaseSchedule
 * @param {Number} options.startOffsetMs
 * @param {Object} options.expectedVersions
 * @returns {Promise<Object>}
 */
async function executeFreshBrowserArm({
    arm,
    entryUrl,
    warmup,
    runConfig,
    phaseSchedule,
    startOffsetMs,
    expectedVersions
}) {
    const browser        = await chromium.launch({headless: true});
    const browserVersion = `Chromium Headless Shell ${browser.version()}`;
    const errors         = [];

    let context = null;
    let page    = null;

    try {
        context = await browser.newContext({
            viewport         : VIEWPORT,
            deviceScaleFactor: 1
        });
        page = await context.newPage();
        page.on('pageerror', err => errors.push(`[${arm}:pageerror] ${err.message}`));
        page.on('console', msg => {
            if (msg.type() === 'error') {
                const url = msg.location()?.url ? ` (${msg.location().url})` : '';
                errors.push(`[${arm}:console.error] ${msg.text()}${url}`);
            }
        });

        let opened = await openLiveStreamPage(page, arm, entryUrl);
        assertMatchingFrameworkVersions(expectedVersions, {[arm]: opened.observedVersions});

        if (warmup) {
            await runDiscardedWarmup(page, arm, runConfig);
            opened = await openLiveStreamPage(page, arm, entryUrl);
        }

        const domParity = await measureDomParity(page, arm);
        expect(domParity.mountedDomRows).toBeGreaterThan(0);
        expect(domParity.mountedDomRows).toBeLessThan(250);
        expect(domParity.rowHeightPx).toBe(GRID_LAYOUT.rowHeight);

        const viewport = await getScrollViewportMetrics(page, arm);
        await page.evaluate(installLiveStreamProbeInBrowser, {
            arm,
            sentinelIds: defaultPinnedTargetIds.map(String)
        });
        await page.mouse.move(viewport.centerX, viewport.centerY);

        await page.evaluate(() => window.__liveStreamBenchmarkProbe.start());

        // Anchor tick 1 to a live display frame boundary + deterministic per-pair phase offset
        const framePeriodMs      = 1000 / runConfig.hz;
        const targetStartEpochMs = await page.evaluate(({offsetMs, periodMs}) => new Promise(resolve => {
            requestAnimationFrame(() => {
                const anchor = performance.timeOrigin + performance.now();
                resolve(anchor + 2 * periodMs + offsetMs);
            });
        }), {offsetMs: startOffsetMs, periodMs: framePeriodMs});

        if (arm === 'neo') {
            await page.evaluate(
                ({hz, updatesPerSec, targetStartEpochMs: originMs}) => window.LiveStream.StreamController.startStream({
                    hz,
                    updatesPerSec,
                    targetStartEpochMs: originMs
                }),
                {hz: runConfig.hz, updatesPerSec: runConfig.updatesPerSec, targetStartEpochMs}
            );
        } else {
            await page.evaluate(
                ({hz, updatesPerSec, targetStartEpochMs: originMs}) => window.__liveStreamHarness.startStream({
                    hz,
                    updatesPerSec,
                    targetStartEpochMs: originMs
                }),
                {hz: runConfig.hz, updatesPerSec: runConfig.updatesPerSec, targetStartEpochMs}
            );
        }

        // Wait until the aligned start timestamp arrives before launching Phase 1
        await page.evaluate((originMs) => new Promise(resolve => {
            const waitMs = originMs - (performance.timeOrigin + performance.now());
            if (waitMs <= 0) resolve();
            else setTimeout(resolve, Math.ceil(waitMs));
        }), targetStartEpochMs);

        const startWallMs = Date.now();

        const setScrollRow = async (rowIndex) => {
            await page.evaluate(({arm, rowIndex, rowHeight}) => {
                const top = Math.max(0, rowIndex * rowHeight);
                if (arm === 'neo') {
                    const scroller = document.querySelector('.neo-grid-view');
                    if (scroller) scroller.scrollTop = top;
                    return;
                }
                const bodyViewport = document.querySelector('.ag-body-viewport') || document.querySelector('.ag-grid-viewport'),
                      vScroller    = document.querySelector('.ag-body-vertical-scroll-viewport');
                if (bodyViewport) bodyViewport.scrollTop = top;
                if (vScroller && vScroller !== bodyViewport) vScroller.scrollTop = top;
            }, {arm, rowIndex, rowHeight: viewport.rowHeight});
        };

        const setFilter = async (firstname) => {
            if (arm === 'neo') {
                return page.evaluate((value) => window.LiveStream.StreamController.setFilter({firstname: value}), firstname);
            }
            return page.evaluate((value) => window.__liveStreamHarness.setFilter({firstname: value}), firstname);
        };

        const sampleFilteredRow0 = async () => page.evaluate((armName) => {
            const rowSelector = armName === 'neo' ? '.neo-grid-row[data-row-id="0"]' : '.ag-row[row-index="0"]',
                  row         = document.querySelector(rowSelector);
            if (!row) return null;
            const fnCell = row.querySelector(armName === 'neo' ? '.neo-grid-cell[data-field="firstname"]' : '.ag-cell[col-id="firstname"]'),
                  idCell = row.querySelector(armName === 'neo' ? '.neo-grid-cell[data-field="id"]' : '.ag-cell[col-id="id"]'),
                  n7Cell = row.querySelector(armName === 'neo' ? '.neo-grid-cell[data-field="number7"]' : '.ag-cell[col-id="number7"]');
            return {
                id       : idCell ? Number(idCell.textContent.trim()) : null,
                firstname: fnCell ? fnCell.textContent.trim() : null,
                number7  : n7Cell ? Number(n7Cell.textContent.trim()) : null
            };
        }, arm);

        const phaseStepCounts = {
            steadyTop      : 0,
            rapidScrollDown: 0,
            rapidScrollUp  : 0,
            filterAndSettle: 0
        };

        let filterApplied          = null,
            filterCleared          = null,
            filteredRenderedSample = null,
            steadyTopEndEpochMs    = null;

        for (const phaseName of LIVE_STREAM_PHASE_NAMES) {
            const steps = phaseSchedule.phases[phaseName];

            for (const step of steps) {
                if (step.type === 'scrollToRow') {
                    await setScrollRow(step.rowIndex);
                } else if (step.type === 'wheel') {
                    await page.mouse.wheel(0, step.deltaY);
                } else if (step.type === 'setFilter') {
                    const filterRes = await setFilter(step.firstname);
                    if (step.firstname) {
                        filterApplied = filterRes;
                    } else {
                        filterCleared = filterRes;
                    }
                    if (typeof step.scrollToRow === 'number') {
                        await setScrollRow(step.scrollToRow);
                    }
                }

                await page.waitForTimeout(step.pauseMs);

                if (step.sampleFilteredRow && !filteredRenderedSample) {
                    filteredRenderedSample = await sampleFilteredRow0();
                }

                phaseStepCounts[phaseName]++;
            }

            if (phaseName === 'steadyTop') {
                steadyTopEndEpochMs = await page.evaluate(() => performance.timeOrigin + performance.now());
            }
        }

        // Stop stream, drain pending writes, allow final painted frames to land, then stop probe
        const streamTelemetry = arm === 'neo'
            ? await page.evaluate(() => window.LiveStream.StreamController.stopStream({}))
            : await page.evaluate(() => window.__liveStreamHarness.stopStream());

        await waitAnimationFrames(page, 3);
        const elapsedWallMs = Date.now() - startWallMs;
        const probe         = await page.evaluate(() => window.__liveStreamBenchmarkProbe.stop());

        const tickAccounting = computeTickToPaintLatencies(
            probe.shownFrames,
            streamTelemetry.tickTimestamps || []
        );

        const visibleRowUpdates = computeVisibleRowUpdateStats({
            tickTimestamps     : streamTelemetry.tickTimestamps || [],
            visibleRowSnapshots: probe.visibleRowSnapshots || [],
            amountRows         : defaultRows,
            hz                 : runConfig.hz,
            updatesPerSec      : runConfig.updatesPerSec,
            seedOffset         : defaultSeedOffset,
            pinnedTargetIds    : defaultPinnedTargetIds,
            steadyTopEndEpochMs
        });

        const metrics = summarizeStreamMetrics({
            frameIntervalsMs        : probe.frameIntervalsMs,
            longTaskDurationsMs     : probe.longTaskDurationsMs,
            updateToPaintLatenciesMs: tickAccounting.latenciesMs,
            droppedFrameThresholdMs : 33.3
        });

        const sampledDomVisibility = {
            distinctVisibleTicksObserved: probe.distinctVisibleTicksObserved,
            shownFrameCount             : probe.shownFrames.length,
            observedSentinelRowKeys     : probe.observedSentinelRowKeys,
            domMutationCallbacks        : probe.domMutationCallbacks,
            filteredRowSample           : filteredRenderedSample,
            filteredRowTickDecoded      : filteredRenderedSample ? decodeStreamTickFromNumber7(filteredRenderedSample.number7) : null
        };

        const streamActiveMs = Math.max(1, streamTelemetry.streamActiveMs ?? elapsedWallMs);
        const streamDelivery = {
            expectedTickCount     : streamTelemetry.expectedTickCount,
            expectedUpdates       : streamTelemetry.expectedUpdates,
            delivered             : streamTelemetry.delivered,
            superseded            : streamTelemetry.superseded,
            applied               : streamTelemetry.applied,
            storeEvents           : streamTelemetry.storeEvents,
            pendingAtStop         : streamTelemetry.pendingAtStop,
            pendingAfterDrain     : streamTelemetry.pendingAfterDrain,
            streamActiveMs,
            effectiveUpdatesPerSec: Math.round((streamTelemetry.applied / (streamActiveMs / 1000)) * 100) / 100
        };

        const totalStepsExecuted = LIVE_STREAM_PHASE_NAMES.reduce((sum, name) => sum + phaseStepCounts[name], 0);
        phaseStepCounts.total    = totalStepsExecuted;

        expect(errors).toEqual([]);

        for (const phaseName of LIVE_STREAM_PHASE_NAMES) {
            expect(phaseStepCounts[phaseName]).toBe(phaseSchedule.expectedStepCounts[phaseName]);
        }

        // Assert adapter delivery & drain accounting
        expect(streamDelivery.expectedUpdates).toBeGreaterThan(0);
        expect(streamDelivery.delivered).toBe(streamDelivery.expectedUpdates);
        expect(streamDelivery.applied).toBe(streamDelivery.delivered);
        expect(streamDelivery.pendingAfterDrain).toBe(0);

        // Assert emitted ticks visibly reached the screen and were counted across 1..lastShown
        expect(tickAccounting.renderedTicks).toBeGreaterThanOrEqual(5);
        expect(tickAccounting.countedTicks).toBeGreaterThanOrEqual(5);
        expect(sampledDomVisibility.observedSentinelRowKeys.length).toBeGreaterThanOrEqual(2);
        expect(visibleRowUpdates.visibleRowUpdateCount).toBeGreaterThan(0);

        // Assert live filter reduced and restored the 50,000-row dataset and rendered live filtered updates
        expect(filterApplied?.displayedRowCount).toBeGreaterThan(0);
        expect(filterApplied?.displayedRowCount).toBeLessThan(defaultRows);
        expect(filterCleared?.displayedRowCount).toBe(defaultRows);
        expect(sampledDomVisibility.filteredRowSample?.id).toBe(13);
        expect(sampledDomVisibility.filteredRowSample?.firstname).toBe('Amanda');
        expect(sampledDomVisibility.filteredRowTickDecoded).not.toBeNull();

        // Assert frame & latency metrics were recorded
        expect(metrics.frameCount).toBeGreaterThan(15);
        expect(metrics.p50RafIntervalMs).not.toBeNull();
        expect(metrics.p95RafIntervalMs).not.toBeNull();
        expect(metrics.maxRafIntervalMs).not.toBeNull();
        expect(metrics.updateToPaintSamples).toBeGreaterThan(0);
        expect(metrics.updateToPaintP50Ms).not.toBeNull();
        expect(metrics.updateToPaintP95Ms).not.toBeNull();

        return {
            arm,
            browserVersion,
            url             : opened.url,
            startOffsetMs,
            elapsedWallMs,
            config          : opened.config,
            topology        : opened.topology,
            observedVersions: opened.observedVersions,
            domParity,
            filterLifecycle : {
                filteredRowCount: filterApplied?.displayedRowCount ?? null,
                restoredRowCount: filterCleared?.displayedRowCount ?? null
            },
            phaseStepCounts,
            tickAccounting  : {
                emittedTicks   : tickAccounting.emittedTicks,
                lastShownTick  : tickAccounting.lastShownTick,
                renderedTicks  : tickAccounting.renderedTicks,
                renderedTickPct: tickAccounting.renderedTickPct,
                countedTicks   : tickAccounting.countedTicks
            },
            visibleRowUpdates,
            metrics,
            sampledDomVisibility,
            streamDelivery
        };
    } finally {
        if (page && !page.isClosed()) {
            await page.close().catch(() => {});
        }
        if (context) {
            await context.close().catch(() => {});
        }
        await browser.close().catch(() => {});
    }
}

test.describe('60 Hz Live-Stream Ticker + Concurrent Scroll Benchmark (shared floor)', () => {
    test.describe.configure({mode: 'serial'});

    const runConfig   = resolveLiveStreamRunConfig(process.env, {repoRoot});
    const detailsPath = path.join(runConfig.outputDir, 'live-stream-details.json');

    let neoServer   = null;
    let reactServer = null;

    const getArmUrl = (arm) => arm === 'neo'
        ? `${neoServer.url}/dist/production/apps/livestream/index.html`
        : `${reactServer.url}/apps/liveStream/index.html`;

    const details = {
        suite       : 'live-stream-ticker',
        generatedAt : null,
        config      : {
            pairs               : runConfig.pairs,
            durationMs          : runConfig.durationMs,
            warmup              : runConfig.warmup,
            warmupMs            : runConfig.warmupMs,
            hz                  : runConfig.hz,
            updatesPerSec       : runConfig.updatesPerSec,
            maxLoad             : runConfig.maxLoad,
            allowBusyHost       : runConfig.allowBusyHost,
            outputDir           : runConfig.outputDir,
            viewport            : VIEWPORT,
            gridLayout          : GRID_LAYOUT,
            datasetRecipeVersion,
            rows                : defaultRows,
            columns             : defaultColumns
        },
        pairs       : [],
        receiptFiles: null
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

        if (details.pairs.length > 0) {
            details.generatedAt = new Date().toISOString();
            fs.mkdirSync(runConfig.outputDir, {recursive: true});
            fs.writeFileSync(detailsPath, `${JSON.stringify(details, null, 2)}\n`, 'utf8');
        }
    });

    test.describe('Correctness Controls (strictly separate from timed benchmark)', () => {
        test('queued unmounted writes preserve number7=10003, number8=8036, number9=10004 across alternating Neo and React repetitions', async ({browser}) => {
            test.setTimeout(180000);

            for (let rep = 1; rep <= runConfig.controlReps; rep++) {
                const order = rep % 2 === 1 ? ['neo', 'react'] : ['react', 'neo'];

                for (const arm of order) {
                    const context = await browser.newContext({viewport: VIEWPORT, deviceScaleFactor: 1});
                    const page    = await context.newPage();

                    try {
                        const receipt = await runQueuedUnmountedWriteControl(page, arm, getArmUrl(arm), {
                            adapterMode: 'queued-state'
                        });

                        for (const phase of [receipt.immediate, receipt.settled350ms]) {
                            expect(phase.identityMatches).toBe(true);
                            expect(phase.backingRow.number7).toBe(queuedWriteControl.expectedFinal.number7);
                            expect(phase.backingRow.number8).toBe(queuedWriteControl.expectedFinal.number8);
                            expect(phase.backingRow.number9).toBe(queuedWriteControl.expectedFinal.number9);
                            expect(phase.domValues).toEqual(queuedWriteControl.expectedFinal);
                        }

                        if (arm === 'neo') {
                            expect(receipt.writeReceipt.rowsChangeEvents).toHaveLength(2);
                            expect(receipt.writeReceipt.rowsChangeEvents[0].snapshot.number7).toBe(10002);
                            expect(receipt.writeReceipt.rowsChangeEvents[0].snapshot.number9).toBe(10004);
                            expect(receipt.writeReceipt.rowsChangeEvents[1].snapshot.number7).toBe(10003);
                            expect(receipt.writeReceipt.rowsChangeEvents[1].snapshot.number9).toBe(10004);
                        } else {
                            expect(receipt.writeReceipt.callbacks).toHaveLength(2);
                            expect(receipt.writeReceipt.callbacks[0].updatedIds).toContain('15001');
                            expect(receipt.writeReceipt.callbacks[1].updatedIds).toContain('15001');
                        }
                    } finally {
                        await context.close();
                    }
                }
            }
        });

        test('negative control: stale getRowNode("15001").data adapter reverts number9 to 2405 while reporting number7=10003', async ({browser}) => {
            test.setTimeout(90000);

            const context = await browser.newContext({viewport: VIEWPORT, deviceScaleFactor: 1});
            const page    = await context.newPage();

            try {
                const receipt = await runQueuedUnmountedWriteControl(page, 'react', getArmUrl('react'), {
                    adapterMode: 'stale-node'
                });

                expect(receipt.writeReceipt.callbacks).toHaveLength(2);
                expect(receipt.writeReceipt.callbacks[0].updatedIds).toContain('15001');
                expect(receipt.writeReceipt.callbacks[1].updatedIds).toContain('15001');

                for (const phase of [receipt.immediate, receipt.settled350ms]) {
                    expect(phase.backingRow.number7).toBe(queuedWriteControl.staleNegativeExpected.number7);
                    expect(phase.backingRow.number8).toBe(queuedWriteControl.staleNegativeExpected.number8);
                    expect(phase.backingRow.number9).toBe(queuedWriteControl.staleNegativeExpected.number9);
                    expect(phase.domValues).toEqual(queuedWriteControl.staleNegativeExpected);
                }
            } finally {
                await context.close();
            }
        });

        test('4-arm delivery-vs-supersession replay proves drop-tick-31 vs fold-31-into-32 separation on Neo and React', async ({browser}) => {
            test.setTimeout(240000);

            const expectedTable = {
                'intact'         : {delivered: 1000, superseded: 0,  applied: 1000, storeEvents: 60, finalRowsWrong: 0,  key1Dom: 16000, key15001Dom: 16001},
                'drop-tick-31'   : {delivered: 983,  superseded: 0,  applied: 983,  storeEvents: 59, finalRowsWrong: 0,  key1Dom: 16000, key15001Dom: 16001},
                'fold-31-into-32': {delivered: 1000, superseded: 17, applied: 983,  storeEvents: 59, finalRowsWrong: 0,  key1Dom: 16000, key15001Dom: 16001},
                'drop-tick-60'   : {delivered: 984,  superseded: 0,  applied: 984,  storeEvents: 59, finalRowsWrong: 16, key1Dom: 15900, key15001Dom: 15901}
            };

            for (const arm of ['neo', 'react']) {
                const armResults = {};

                for (const intervention of replayInterventions) {
                    const context = await browser.newContext({viewport: {width: 1440, height: 900}, deviceScaleFactor: 1});
                    const page    = await context.newPage();

                    try {
                        await openLiveStreamPage(page, arm, getArmUrl(arm));

                        const receipt = arm === 'neo'
                            ? await page.evaluate((mode) => window.LiveStream.StreamController.runReplayControl({
                                intervention: mode,
                                ticks       : 60,
                                durationMs  : 1000,
                                realtime    : false
                            }), intervention)
                            : await page.evaluate((mode) => window.__liveStreamHarness.runReplayControl({
                                intervention: mode,
                                ticks       : 60,
                                durationMs  : 1000,
                                realtime    : false
                            }), intervention);

                        await scrollToRowAndWait(page, arm, 0, 'number7');
                        await waitAnimationFrames(page, 2);
                        const domKey1 = await readRenderedRowCells(
                            page,
                            arm,
                            0,
                            ['number7'],
                            arm === 'neo' ? receipt.recordIds?.['1'] ?? null : '1'
                        );

                        await scrollToRowAndWait(page, arm, 15000, 'number7');
                        await waitAnimationFrames(page, 2);
                        const domKey15001 = await readRenderedRowCells(
                            page,
                            arm,
                            15000,
                            ['number7'],
                            arm === 'neo' ? receipt.recordIds?.['15001'] ?? null : '15001'
                        );

                        const exp = expectedTable[intervention];

                        expect(receipt.expectedTicks).toHaveLength(60);
                        expect(receipt.deliveryAcks).toHaveLength(60);
                        expect(receipt.expectedUpdates).toBe(1000);
                        expect(receipt.delivered).toBe(exp.delivered);
                        expect(receipt.superseded).toBe(exp.superseded);
                        expect(receipt.applied).toBe(exp.applied);
                        expect(receipt.storeEvents).toBe(exp.storeEvents);
                        expect(receipt.pendingAtStop).toBe(0);
                        expect(receipt.pendingAfterDrain).toBe(0);
                        expect(receipt.finalRowsWrong).toBe(exp.finalRowsWrong);

                        expect(domKey1.present).toBe(true);
                        expect(domKey1.identityMatches).toBe(true);
                        expect(domKey1.values.number7).toBe(exp.key1Dom);

                        expect(domKey15001.present).toBe(true);
                        expect(domKey15001.identityMatches).toBe(true);
                        expect(domKey15001.values.number7).toBe(exp.key15001Dom);

                        armResults[intervention] = {
                            ...receipt,
                            settledDomKey1    : domKey1.values.number7,
                            settledDomKey15001: domKey15001.values.number7
                        };
                    } finally {
                        await context.close();
                    }
                }

                expect(armResults['drop-tick-31'].keyValues).toEqual(armResults['fold-31-into-32'].keyValues);
                expect(armResults['drop-tick-31'].settledDomKey1).toBe(armResults['fold-31-into-32'].settledDomKey1);
                expect(armResults['drop-tick-31'].settledDomKey15001).toBe(armResults['fold-31-into-32'].settledDomKey15001);
                expect(armResults['drop-tick-31'].rowsChangeSnapshots.map(s => s.firstRowNumber7))
                    .toEqual(armResults['fold-31-into-32'].rowsChangeSnapshots.map(s => s.firstRowNumber7));

                expect(armResults['drop-tick-31'].deliveryAcks.find(a => a.tickId === 31)?.status).toBe('dropped');
                expect(armResults['drop-tick-31'].supersededBy).toHaveLength(0);

                expect(armResults['fold-31-into-32'].deliveryAcks.find(a => a.tickId === 31)?.status).toBe('delivered-folded');
                expect(armResults['fold-31-into-32'].supersededBy).toHaveLength(17);
            }
        });
    });

    test('Paired alternating 60 Hz live-stream ticker + concurrent scroll (Neo.mjs vs React + AG Grid)', async () => {
        test.setTimeout(Math.max(180000, runConfig.pairs * (runConfig.durationMs * 4 + 60000)));

        const loadBefore       = os.loadavg();
        const quietCheck       = checkLiveStreamQuietHost({runConfig, loadavg: loadBefore});
        const versions         = collectFrameworkVersions();
        const phaseSchedule    = buildLiveStreamPhaseSchedule({durationMs: runConfig.durationMs});
        const phaseOffsetsMs   = buildStreamPhaseOffsets(runConfig.pairs, runConfig.hz);
        const schedule         = buildAlternatingOrder(runConfig.pairs, {warmup: runConfig.warmup});
        const pairData         = Array.from({length: runConfig.pairs}, (_, idx) => ({
            pair         : idx + 1,
            startOffsetMs: phaseOffsetsMs[idx],
            order        : [],
            neo          : null,
            react        : null
        }));
        const observedVersions = {neo: {}, react: {}};

        let browserVersion = null;

        for (const step of schedule) {
            const startOffsetMs = phaseOffsetsMs[step.pair - 1];
            const runResult     = await executeFreshBrowserArm({
                arm             : step.arm,
                entryUrl        : getArmUrl(step.arm),
                warmup          : step.warmup,
                runConfig,
                phaseSchedule,
                startOffsetMs,
                expectedVersions: versions
            });

            browserVersion = runResult.browserVersion;
            Object.assign(observedVersions[step.arm], runResult.observedVersions);

            const bucket = pairData[step.pair - 1];
            bucket.order.push(step.arm);
            bucket[step.arm] = runResult;

            console.log(
                `[LiveStream][Pair ${step.pair}/${runConfig.pairs} #${step.runIndex} offset=${startOffsetMs}ms][${step.arm}] ` +
                `TBT=${runResult.metrics.longTaskTotalBlockMs}ms ` +
                `LT=${runResult.metrics.longTaskCount} ` +
                `RAF(p50=${runResult.metrics.p50RafIntervalMs}ms, p95=${runResult.metrics.p95RafIntervalMs}ms, max=${runResult.metrics.maxRafIntervalMs}ms) ` +
                `FPS=${runResult.metrics.averageFps} ` +
                `tick2paint(p50=${runResult.metrics.updateToPaintP50Ms}ms, p95=${runResult.metrics.updateToPaintP95Ms}ms) ` +
                `rendered=${runResult.tickAccounting.renderedTicks}/${runResult.tickAccounting.emittedTicks}(${runResult.tickAccounting.renderedTickPct}%) ` +
                `visRowUpd=${runResult.visibleRowUpdates.visibleRowUpdatePct}%(top=${runResult.visibleRowUpdates.steadyTopVisibleRowUpdatePct}%) ` +
                `steps=[${LIVE_STREAM_PHASE_NAMES.map(n => runResult.phaseStepCounts[n]).join(',')}] ` +
                `parity=(rowH=${runResult.domParity.rowHeightPx}px, headerH=${runResult.domParity.headerHeightPx}px, visibleRows=${runResult.domParity.visibleRows})`
            );
        }

        const loadAfter = os.loadavg();
        assertMatchingFrameworkVersions(versions, observedVersions);

        const phaseSummary     = evaluatePhaseStepParity(pairData, phaseSchedule.expectedStepCounts);
        const throughputCheck  = evaluateThroughputCheck(pairData, {targetUpdatesPerSec: runConfig.updatesPerSec});
        const streamAccounting = summarizeStreamAccounting(pairData, phaseOffsetsMs);
        const metrics          = buildLiveStreamMetrics(pairData, runConfig.pairs);

        const neoParity   = pairData[0].neo.domParity;
        const reactParity = pairData[0].react.domParity;

        for (const p of pairData) {
            expect(p.neo.domParity.rowHeightPx).toBe(neoParity.rowHeightPx);
            expect(p.neo.domParity.visibleRows).toBe(neoParity.visibleRows);
            expect(p.react.domParity.rowHeightPx).toBe(reactParity.rowHeightPx);
            expect(p.react.domParity.visibleRows).toBe(reactParity.visibleRows);
        }

        const host = collectHostMetadata({
            browser   : browserVersion,
            loadBefore,
            loadAfter,
            cwd       : repoRoot
        });

        const phaseStepSummaryLine = LIVE_STREAM_PHASE_NAMES
            .map(name => `${name}=${phaseSchedule.expectedStepCounts[name]}`)
            .join(', ');

        const receipt = buildLiveStreamReceipt({
            pairs           : runConfig.pairs,
            warmup          : runConfig.warmup,
            durationMs      : runConfig.durationMs,
            parity          : {
                neoRowHeightPx  : neoParity.rowHeightPx,
                reactRowHeightPx: reactParity.rowHeightPx,
                neoVisibleRows  : neoParity.visibleRows,
                reactVisibleRows: reactParity.visibleRows
            },
            metrics,
            host,
            quietCheck,
            versions,
            observedVersions,
            phaseSummary,
            throughputCheck,
            streamAccounting,
            notes           : [
                `Dataset: ${defaultRows.toLocaleString('en-US')} × ${defaultColumns} deterministic rows (${datasetRecipeVersion}), ${runConfig.hz} Hz / ${runConfig.updatesPerSec.toLocaleString('en-US')} updates/sec across ${runConfig.pairs} alternating fresh-browser pairs (warmup=${runConfig.warmup}, frame phase offsets=[${phaseOffsetsMs.join(', ')}] ms, identical for Neo and React in each pair).`,
                `Deterministic four-phase scroll schedule (${phaseSchedule.expectedStepCounts.total} steps, ${phaseSchedule.nominalDurationMs}ms nominal pauses): ${phaseStepSummaryLine}; Neo vs React step-count parity=${phaseSummary.matched ? 'MATCHED' : `MISMATCH (${phaseSummary.mismatches.join('; ')})`}.`,
                `Tick-to-paint measurement: ResizeObserver pulse reads visible sentinel cells after all rAF callbacks and layout right before paint, counting every emitted tick 1..lastShown from scheduled due(id) to the first painted frame with tickId >= id. Emitted ticks reaching screen (median): Neo ${streamAccounting.neo.renderedTicksMedian}/${streamAccounting.neo.emittedTicksMedian} (${streamAccounting.neo.renderedTickPctMedian}%), React ${streamAccounting.react.renderedTicksMedian}/${streamAccounting.react.emittedTicksMedian} (${streamAccounting.react.renderedTickPctMedian}%).`,
                `Visible-row update share (median): Neo ${streamAccounting.neo.visibleRowUpdateCountMedian} updates on visible rows (${streamAccounting.neo.visibleRowUpdatePctMedian}% overall, ${streamAccounting.neo.steadyTopVisibleRowUpdatePctMedian}% at steady top); React ${streamAccounting.react.visibleRowUpdateCountMedian} updates on visible rows (${streamAccounting.react.visibleRowUpdatePctMedian}% overall, ${streamAccounting.react.steadyTopVisibleRowUpdatePctMedian}% at steady top).`,
                `Fixed-rate throughput check (pass/fail, not scored): ${throughputCheck.passed ? 'PASS' : 'FAIL'} (target ${throughputCheck.targetUpdatesPerSec} updates/s, floor >= ${throughputCheck.minRequiredUpdatesPerSec} updates/s; Neo ${throughputCheck.neo.passed ? 'PASS' : 'FAIL'} at median ${throughputCheck.neo.medianUpdatesPerSec} updates/s, React ${throughputCheck.react.passed ? 'PASS' : 'FAIL'} at median ${throughputCheck.react.medianUpdatesPerSec} updates/s).`,
                `Viewport & DOM parity (${VIEWPORT.width}x${VIEWPORT.height}): Neo rowHeight=${neoParity.rowHeightPx}px, headerHeight=${neoParity.headerHeightPx}px, visibleRows=${neoParity.visibleRows}; React rowHeight=${reactParity.rowHeightPx}px, headerHeight=${reactParity.headerHeightPx}px, visibleRows=${reactParity.visibleRows}.`,
                'Correctness controls (queued unmounted writes + negative stale-node control + 4-arm delivery-vs-supersession replay) execute in a strictly separated test block and never contribute to timed benchmark metrics.'
            ]
        });

        const written = writeReceipt(runConfig.outputDir, receipt, {basename: 'live-stream-receipt'});

        details.phaseSummary     = phaseSummary;
        details.throughputCheck  = throughputCheck;
        details.streamAccounting = streamAccounting;
        details.pairs            = pairData;
        details.receiptFiles     = {
            ...written,
            detailsPath
        };

        test.info().annotations.push(
            {description: written.jsonPath, type: 'liveStreamReceiptJson'},
            {description: written.mdPath,   type: 'liveStreamReceiptMarkdown'},
            {description: detailsPath,      type: 'liveStreamDetailsJson'}
        );

        for (const p of pairData) {
            for (const phaseName of LIVE_STREAM_PHASE_NAMES) {
                expect(p.neo.phaseStepCounts[phaseName]).toBe(phaseSchedule.expectedStepCounts[phaseName]);
                expect(p.react.phaseStepCounts[phaseName]).toBe(phaseSchedule.expectedStepCounts[phaseName]);
                expect(p.neo.phaseStepCounts[phaseName]).toBe(p.react.phaseStepCounts[phaseName]);
            }
        }
        expect(phaseSummary.matched).toBe(true);
        expect(throughputCheck.passed).toBe(true);
        expect(receipt.parity.rowHeightMatched).toBe(true);
        expect(receipt.parity.visibleRowsMatched).toBe(true);
        expect(receipt.parity.parityMatched).toBe(true);

        console.log(
            `\n[LiveStream] Receipt written (publishable=${receipt.publishable}):\n` +
            `  JSON:    ${written.jsonPath}\n` +
            `  MD:      ${written.mdPath}\n` +
            `  Details: ${detailsPath}`
        );
    });
});
