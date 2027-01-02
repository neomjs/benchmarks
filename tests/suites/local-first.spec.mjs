/**
 * @summary Paired alternating Local-First Cold-Restart & Offline IndexedDB benchmark comparing
 * Neo.mjs Data-Worker IndexedDB (`apps/suites/neo/apps/localfirst`) against React + AG Grid + Main-Thread IndexedDB
 * (`apps/suites/react/apps/localFirst`) on the shared benchmark floor (shared static server, alternating fresh
 * persistent Chromium profiles with isolated warm-up, genuine origin shutdown + TCP/HTTP unreachability check,
 * matched explicit precache Service Workers, untimed negative uncached probes across Document and all worker
 * globals, identical screen-verified sequential edit timing, live DOM parity, runtime framework version verification,
 * separate post-reconnect durable recovery control, and honest JSON + Markdown receipts under `test-results/`).
 */
import {chromium, expect, test} from '@playwright/test';
import crypto                   from 'node:crypto';
import fs                       from 'node:fs';
import os                       from 'node:os';
import path                     from 'node:path';
import {fileURLToPath}          from 'node:url';
import {
    GRID_LAYOUT,
    applyEditToRow,
    createRow,
    datasetSize,
    initialKeyedEdits,
    rapidOfflineEdits,
    warmupOfflineEdits
} from '../../apps/suites/shared/localFirst/dataset.mjs';
import {
    LOCAL_FIRST_MANIFEST_FILENAME,
    LOCAL_FIRST_ONLINE_CONTROL_FILENAME,
    LOCAL_FIRST_PROBE_WORKER_FILENAME,
    LOCAL_FIRST_SW_FILENAME
} from '../../apps/suites/shared/localFirst/generatePrecache.mjs';
import {
    assertMatchingFrameworkVersions,
    collectFrameworkVersions,
    collectHostMetadata,
    writeReceipt
} from '../utils/receipt-writer.mjs';
import {createStaticServer} from '../utils/static-server.mjs';
import {
    buildAlternatingOrder,
    pairedComparisonSummary,
    summarizeSamples
} from '../utils/stats.mjs';
import {
    buildLocalFirstReceipt,
    checkLocalFirstQuietHost,
    resolveLocalFirstRunConfig
} from './local-first-receipt.mjs';

const __filename     = fileURLToPath(import.meta.url);
const __dirname      = path.dirname(__filename);
const repoRoot       = path.resolve(__dirname, '../..');
const NEO_SUITE_ROOT = path.join(repoRoot, 'apps/suites/neo');
const NEO_DIST_DIR   = path.join(NEO_SUITE_ROOT, 'dist/production');
const REACT_DIST_DIR = path.join(repoRoot, 'apps/suites/react/dist');
const VIEWPORT       = GRID_LAYOUT.viewport;

const round2 = value => (typeof value === 'number' && Number.isFinite(value)
    ? Math.round(value * 100) / 100
    : null);

const comparators = {
    neo: {
        arm                : 'neo',
        distDir            : NEO_DIST_DIR,
        entryFile          : path.join(NEO_DIST_DIR, 'apps/localfirst/index.html'),
        entryPath          : '/dist/production/apps/localfirst/index.html',
        expectedProbes     : ['document', 'serviceWorker', 'dedicatedWorker', 'sharedWorker', 'neoAppWorker', 'neoDataWorker'],
        gridScrollSelectors: ['.neo-grid-view'],
        label              : 'Neo.mjs (Data Worker IndexedDB)',
        onlineControlPath  : `/dist/production/${LOCAL_FIRST_ONLINE_CONTROL_FILENAME}`,
        serverRootDir      : NEO_SUITE_ROOT
    },
    react: {
        arm                : 'react',
        distDir            : REACT_DIST_DIR,
        entryFile          : path.join(REACT_DIST_DIR, 'apps/localFirst/index.html'),
        entryPath          : '/apps/localFirst/index.html',
        expectedProbes     : ['document', 'serviceWorker', 'dedicatedWorker', 'sharedWorker'],
        gridScrollSelectors: ['.ag-body-vertical-scroll-viewport', '.ag-body-viewport'],
        label              : 'React 19 + AG Grid (Main-Thread IndexedDB)',
        onlineControlPath  : `/${LOCAL_FIRST_ONLINE_CONTROL_FILENAME}`,
        serverRootDir      : REACT_DIST_DIR
    }
};

/**
 * @summary Independently verifies from Node that the stopped fixture origin refuses connections.
 * @param {String} origin
 * @param {String} onlineControlPath
 * @returns {Promise<{error: String|null, status: Number|null, unreachable: Boolean}>}
 */
async function verifyOriginUnreachable(origin, onlineControlPath) {
    const nonce = crypto.randomUUID();
    const url   = `${origin}${onlineControlPath}?nonce=${nonce}&global=nodeCheck`;

    try {
        const response = await fetch(url, {cache: 'no-store'});
        return {error: null, status: response.status, unreachable: false};
    } catch (error) {
        return {error: error?.cause?.code || error?.message || String(error), status: null, unreachable: true};
    }
}

/**
 * @summary Builds the expected final row map after combining initial edits and optional rapid offline edits.
 * @param {ReadonlyArray<Object>} initialEdits
 * @param {ReadonlyArray<Object>} [rapidEdits=[]]
 * @returns {Map<Number, Object>}
 */
function buildExpectedRowMap(initialEdits, rapidEdits = []) {
    const map = new Map();

    for (const edit of initialEdits) {
        map.set(edit.id, applyEditToRow(createRow(edit.id), edit));
    }

    for (const edit of rapidEdits) {
        const base = map.get(edit.id) || createRow(edit.id);
        map.set(edit.id, applyEditToRow(base, edit));
    }

    return map;
}

/**
 * @summary Browser-injected performance observer collecting W3C Long Tasks and continuous rAF intervals.
 */
function installMainThreadMetricsInBrowser() {
    const longTasks = [];
    const rafDeltas = [];
    const phases    = {};
    let lastFrameTs = null;
    let observer    = null;
    let longTaskObserverSupported = false;

    function pushLongTaskEntries(entries) {
        for (const entry of entries) {
            longTasks.push({
                duration : entry.duration,
                startTime: entry.startTime
            });
        }
    }

    if (typeof PerformanceObserver !== 'undefined') {
        try {
            observer = new PerformanceObserver(list => pushLongTaskEntries(list.getEntries()));
            observer.observe({buffered: true, type: 'longtask'});
            longTaskObserverSupported = true;
        } catch {
            observer = null;
            longTaskObserverSupported = false;
        }
    }

    function onFrame(ts) {
        if (lastFrameTs !== null) {
            rafDeltas.push({
                delta: ts - lastFrameTs,
                ts
            });
        }
        lastFrameTs = ts;
        requestAnimationFrame(onFrame);
    }

    requestAnimationFrame(onFrame);

    function calcPercentile(values, p) {
        if (!values.length) {
            return 0;
        }
        const sorted = [...values].sort((a, b) => a - b);
        if (sorted.length === 1) {
            return Number(sorted[0].toFixed(2));
        }
        const rank   = (p / 100) * (sorted.length - 1);
        const lower  = Math.floor(rank);
        const upper  = Math.ceil(rank);
        const weight = rank - lower;
        const val    = lower === upper ? sorted[lower] : sorted[lower] + (sorted[upper] - sorted[lower]) * weight;
        return Number(val.toFixed(2));
    }

    function summarize(startTime, endTime) {
        if (observer?.takeRecords) {
            pushLongTaskEntries(observer.takeRecords());
        }

        const phaseTasks = longTasks.filter(task => task.startTime + task.duration >= startTime && task.startTime <= endTime);
        const phaseRafs  = rafDeltas.filter(sample => sample.ts >= startTime && sample.ts <= endTime).map(sample => sample.delta);

        let totalDurationMs = 0;
        let totalBlockingMs = 0;
        let maxDurationMs   = 0;

        for (const task of phaseTasks) {
            totalDurationMs += task.duration;
            totalBlockingMs += Math.max(0, task.duration - 50);
            if (task.duration > maxDurationMs) {
                maxDurationMs = task.duration;
            }
        }

        let framesOver20ms = 0;
        let framesOver50ms = 0;

        for (const delta of phaseRafs) {
            if (delta > 20) framesOver20ms++;
            if (delta > 50) framesOver50ms++;
        }

        return {
            longTasks: {
                count          : phaseTasks.length,
                maxDurationMs  : Number(maxDurationMs.toFixed(2)),
                observerActive : longTaskObserverSupported,
                totalBlockingMs: Number(totalBlockingMs.toFixed(2)),
                totalDurationMs: Number(totalDurationMs.toFixed(2))
            },
            raf: {
                framesOver20ms,
                framesOver50ms,
                maxMs      : phaseRafs.length ? Number(Math.max(...phaseRafs).toFixed(2)) : 0,
                p50Ms      : calcPercentile(phaseRafs, 50),
                p95Ms      : calcPercentile(phaseRafs, 95),
                sampleCount: phaseRafs.length
            }
        };
    }

    window.__localFirstMetrics = {
        startPhase(name) {
            phases[name] = performance.now();
        },
        snapshotFromNavigation() {
            const now = performance.now();
            return {
                elapsedMs: Number(now.toFixed(2)),
                ...summarize(0, now)
            };
        },
        snapshotPhase(name) {
            const start = phases[name] ?? 0;
            const now   = performance.now();
            return {
                elapsedMs: Number((now - start).toFixed(2)),
                ...summarize(start, now)
            };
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
 * @summary Verifies production build topology and runtime framework versions for either comparator arm.
 * @param {import('@playwright/test').Page} page
 * @param {'neo'|'react'} arm
 * @param {Object} expectedVersions
 * @returns {Promise<{topology: Object, observedVersions: Object}>}
 */
async function verifyRuntimeTopologyAndVersions(page, arm, expectedVersions) {
    let topology         = null;
    let observedVersions = null;

    if (arm === 'neo') {
        const neoTopology = await page.evaluate(() => ({
            environment  : window.Neo?.config?.environment || null,
            hasDataWorker: Boolean(
                window.Neo?.worker?.Manager?.getWorker?.('data') ||
                window.Neo?.worker?.Manager?.workers?.data?.worker
            ),
            hasVdomWorker: Boolean(
                window.Neo?.worker?.Manager?.getWorker?.('vdom') ||
                window.Neo?.worker?.Manager?.workers?.vdom?.worker
            ),
            neoVersion   : window.Neo?.config?.version || null,
            useVdomWorker: Boolean(window.Neo?.config?.useVdomWorker)
        }));

        expect(neoTopology.environment).toBe('dist/production');
        expect(neoTopology.useVdomWorker).toBe(false);
        expect(neoTopology.hasVdomWorker).toBe(false);
        expect(neoTopology.hasDataWorker).toBe(true);

        topology         = neoTopology;
        observedVersions = {'neo.mjs': neoTopology.neoVersion};
    } else {
        const reactMeta = await page.evaluate(() => ({
            isViteDev: Boolean(document.querySelector('script[src*="/@vite/client"]')),
            runtime  : window.__localFirstRuntime || null
        }));

        expect(reactMeta.isViteDev).toBe(false);

        topology = {
            environment  : 'production',
            storageThread: 'main',
            useDataWorker: false
        };
        observedVersions = {
            react              : reactMeta.runtime?.react ?? null,
            'ag-grid-community': reactMeta.runtime?.['ag-grid-community'] ?? null
        };
    }

    assertMatchingFrameworkVersions(expectedVersions, {[arm]: observedVersions});
    return {topology, observedVersions};
}

/**
 * @summary Waits until the app finishes hydrating and renders the expected top edited row text in the grid DOM.
 * @param {import('@playwright/test').Page} page
 * @param {Object} expectations
 * @returns {Promise<void>}
 */
async function waitForHydratedInteractiveFrame(page, {arm, expectedEditCount, expectedRowCount, expectedVisibleTexts}) {
    await page.waitForFunction(
        ({armName, editCount, rowCount, texts}) => {
            const root = document.querySelector(`[data-local-first-app="${armName}"]`);
            if (!root) return false;
            if (root.getAttribute('data-hydrated') !== 'true') return false;
            if (root.getAttribute('data-storage-state') !== 'hydrated') return false;
            if (Number(root.getAttribute('data-row-count')) !== rowCount) return false;
            if (Number(root.getAttribute('data-edit-count')) < editCount) return false;

            const bodyText = document.body?.textContent || '';
            return texts.every(text => bodyText.includes(text));
        },
        {
            armName  : arm,
            editCount: expectedEditCount,
            rowCount : expectedRowCount,
            texts    : expectedVisibleTexts
        },
        {polling: 'raf', timeout: 60000}
    );

    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve())));
}

/**
 * @summary Verifies that an array of rows matches the expected edited row map field-for-field.
 * @param {Object[]} actualRows
 * @param {Map<Number, Object>} expectedMap
 * @param {String} label
 */
function assertRowsMatchExpected(actualRows, expectedMap, label) {
    expect(actualRows.length, `${label} row count`).toBe(expectedMap.size);

    for (const actual of actualRows) {
        expect(actual, `${label} missing row`).toBeTruthy();
        const expected = expectedMap.get(actual.id);
        expect(expected, `${label} unexpected id ${actual.id}`).toBeTruthy();
        expect(actual.quantity, `${label} row ${actual.id} quantity`).toBe(expected.quantity);
        expect(actual.status,   `${label} row ${actual.id} status`).toBe(expected.status);
        expect(actual.notes,    `${label} row ${actual.id} notes`).toBe(expected.notes);
        expect(actual.revision, `${label} row ${actual.id} revision`).toBe(expected.revision);
        expect(actual.sku,      `${label} row ${actual.id} sku`).toBe(expected.sku);
    }
}

/**
 * @summary Ensures the production precache service worker is installed, active, controlling, and complete.
 * @param {import('@playwright/test').Page} page
 * @param {String} entryUrl
 * @returns {Promise<Object>}
 */
async function ensurePrecacheControllerReady(page, entryUrl) {
    const deadline = Date.now() + 30000;

    while (Date.now() < deadline) {
        try {
            const state = await page.evaluate(async () => {
                if (!('serviceWorker' in navigator)) {
                    throw new Error('ServiceWorker API unavailable');
                }
                if (window.__localFirstSwReady) {
                    await window.__localFirstSwReady;
                }
                await navigator.serviceWorker.ready;

                if (!navigator.serviceWorker.controller) {
                    await new Promise(resolve => {
                        const timer = setTimeout(resolve, 1000);
                        navigator.serviceWorker.addEventListener('controllerchange', () => {
                            clearTimeout(timer);
                            resolve();
                        }, {once: true});
                    });
                }

                return {
                    hasApi       : Boolean(window.__localFirstApi?.getPrecacheStatus),
                    hasController: Boolean(navigator.serviceWorker.controller)
                };
            });

            if (!state.hasController) {
                await page.goto(entryUrl, {waitUntil: 'domcontentloaded', timeout: 30000});
                continue;
            }

            if (!state.hasApi) {
                await page.waitForTimeout(50);
                continue;
            }

            const status = await page.evaluate(() => window.__localFirstApi.getPrecacheStatus());
            expect(status.complete, `Precache status incomplete: ${JSON.stringify(status)}`).toBe(true);
            expect(status.cachedCount).toBeGreaterThan(0);
            expect(status.cachedCount).toBe(status.expectedCount);
            return status;
        } catch (error) {
            const message = error?.message || String(error);
            if (
                message.includes('Execution context was destroyed') ||
                message.includes('navigation') ||
                message.includes('ERR_ABORTED')
            ) {
                await page.waitForLoadState('domcontentloaded', {timeout: 15000}).catch(() => {});
                await page.waitForTimeout(100);
                continue;
            }
            throw error;
        }
    }

    throw new Error(`Timed out waiting for explicit precache service worker controller at ${entryUrl}`);
}

/**
 * @summary Executes one discarded warm-up cold-offline cycle inside an isolated temporary Chromium profile
 * so V8/Chromium/OS caches are warm without contaminating the measured persistent profile.
 * @param {Object} comparator
 * @returns {Promise<void>}
 */
async function runDiscardedWarmupCycle(comparator) {
    const warmupDir = fs.mkdtempSync(path.join(os.tmpdir(), `neo-lf-warmup-${comparator.arm}-`));
    let server      = null;
    let context     = null;

    try {
        server         = await createStaticServer({rootDir: comparator.serverRootDir}).start();
        const entryUrl = `${server.url}${comparator.entryPath}`;

        context = await chromium.launchPersistentContext(warmupDir, {
            deviceScaleFactor: 1,
            headless         : true,
            serviceWorkers   : 'allow',
            viewport         : VIEWPORT
        });

        const seedPage = context.pages()[0] || await context.newPage();
        await seedPage.goto(entryUrl, {waitUntil: 'domcontentloaded', timeout: 30000});
        await ensurePrecacheControllerReady(seedPage, entryUrl);

        await seedPage.waitForFunction(
            armName => document.querySelector(`[data-local-first-app="${armName}"]`)?.getAttribute('data-hydrated') === 'true',
            comparator.arm,
            {timeout: 30000}
        );

        await seedPage.evaluate(count => window.__localFirstApi.seedDataset(count), datasetSize);
        await seedPage.evaluate(edits => window.__localFirstApi.applyEdits(edits), initialKeyedEdits);
        await waitForHydratedInteractiveFrame(seedPage, {
            arm                 : comparator.arm,
            expectedEditCount   : initialKeyedEdits.length,
            expectedRowCount    : datasetSize,
            expectedVisibleTexts: initialKeyedEdits.slice(0, 3).map(edit => edit.notes)
        });

        await context.close();
        context = null;
        await server.close();
        server = null;

        context = await chromium.launchPersistentContext(warmupDir, {
            deviceScaleFactor: 1,
            headless         : true,
            serviceWorkers   : 'allow',
            viewport         : VIEWPORT
        });
        await context.setOffline(true);

        const offlinePage = context.pages()[0] || await context.newPage();
        await offlinePage.goto(entryUrl, {waitUntil: 'domcontentloaded', timeout: 30000});
        await waitForHydratedInteractiveFrame(offlinePage, {
            arm                 : comparator.arm,
            expectedEditCount   : initialKeyedEdits.length,
            expectedRowCount    : datasetSize,
            expectedVisibleTexts: initialKeyedEdits.slice(0, 3).map(edit => edit.notes)
        });
        await offlinePage.evaluate(edits => window.__localFirstApi.applySequentialEdits(edits), warmupOfflineEdits);
    } finally {
        if (context) await context.close().catch(() => {});
        if (server) await server.close().catch(() => {});
        fs.rmSync(warmupDir, {force: true, recursive: true});
    }
}

/**
 * @summary Executes one full measured origin-stopped persistent-profile cold-restart cycle for either arm.
 * @param {Object} options
 * @param {'neo'|'react'} options.arm
 * @param {Boolean} options.warmup
 * @param {Object} options.expectedVersions
 * @returns {Promise<Object>}
 */
async function executeFreshPersistentArm({arm, warmup, expectedVersions}) {
    const comparator       = comparators[arm];
    const manifest         = JSON.parse(fs.readFileSync(path.join(comparator.distDir, LOCAL_FIRST_MANIFEST_FILENAME), 'utf8'));
    const initialIds       = initialKeyedEdits.map(edit => edit.id);
    const expectedInitial  = buildExpectedRowMap(initialKeyedEdits);
    const expectedCombined = buildExpectedRowMap(initialKeyedEdits, rapidOfflineEdits);
    const combinedIds      = [...expectedCombined.keys()].sort((a, b) => a - b);

    if (warmup) {
        await runDiscardedWarmupCycle(comparator);
    }

    const userDataDir   = fs.mkdtempSync(path.join(os.tmpdir(), `neo-local-first-${arm}-`));
    let activeServer    = null;
    let activeContext   = null;
    let browserVersion  = null;

    try {
        // Phase 1: Online seed + explicit precache verification
        activeServer     = await createStaticServer({rootDir: comparator.serverRootDir}).start();
        const origin     = activeServer.url;
        const serverPort = activeServer.port;
        const entryUrl   = `${origin}${comparator.entryPath}`;

        activeContext  = await chromium.launchPersistentContext(userDataDir, {
            deviceScaleFactor: 1,
            headless         : true,
            serviceWorkers   : 'allow',
            viewport         : VIEWPORT
        });
        browserVersion = `Chromium Headless Shell ${activeContext.browser()?.version() ?? 'unknown'}`;

        const seedPage = activeContext.pages()[0] || await activeContext.newPage();
        await seedPage.goto(entryUrl, {waitUntil: 'domcontentloaded', timeout: 30000});

        const precacheStatus = await ensurePrecacheControllerReady(seedPage, entryUrl);

        await seedPage.waitForFunction(
            armName => document.querySelector(`[data-local-first-app="${armName}"]`)?.getAttribute('data-hydrated') === 'true',
            arm,
            {timeout: 30000}
        );

        const {topology, observedVersions} = await verifyRuntimeTopologyAndVersions(seedPage, arm, expectedVersions);

        const seedState = await seedPage.evaluate(
            count => window.__localFirstApi.seedDataset(count),
            datasetSize
        );
        expect(seedState.rowCount).toBe(datasetSize);

        const initialEditState = await seedPage.evaluate(
            edits => window.__localFirstApi.applyEdits(edits),
            initialKeyedEdits
        );
        expect(initialEditState.editCount).toBe(initialKeyedEdits.length);

        await waitForHydratedInteractiveFrame(seedPage, {
            arm,
            expectedEditCount   : initialKeyedEdits.length,
            expectedRowCount    : datasetSize,
            expectedVisibleTexts: initialKeyedEdits.slice(0, 3).map(edit => edit.notes)
        });

        const seededIdbRows = await seedPage.evaluate(
            ids => window.__localFirstApi.getRowsByIds(ids, {fromIndexedDb: true}),
            initialIds
        );
        assertRowsMatchExpected(seededIdbRows, expectedInitial, `${arm} online seeded IDB`);

        await activeContext.close();
        activeContext = null;

        // Phase 2: Stop fixture HTTP server completely and independently verify unreachability from Node
        await activeServer.close();
        activeServer = null;

        const originCheck = await verifyOriginUnreachable(origin, comparator.onlineControlPath);
        expect(originCheck.unreachable, `Fixture origin ${origin} remained reachable after stop`).toBe(true);

        // Phase 3: Relaunch persistent context offline with origin genuinely stopped (timed cold hydration)
        activeContext = await chromium.launchPersistentContext(userDataDir, {
            deviceScaleFactor: 1,
            headless         : true,
            serviceWorkers   : 'allow',
            viewport         : VIEWPORT
        });
        await activeContext.setOffline(true);
        await activeContext.addInitScript(installMainThreadMetricsInBrowser);

        const offlinePage = activeContext.pages()[0] || await activeContext.newPage();
        const pageErrors  = [];
        offlinePage.on('pageerror', err => pageErrors.push(err.message));

        await offlinePage.goto(entryUrl, {waitUntil: 'domcontentloaded', timeout: 30000});

        await waitForHydratedInteractiveFrame(offlinePage, {
            arm,
            expectedEditCount   : initialKeyedEdits.length,
            expectedRowCount    : datasetSize,
            expectedVisibleTexts: initialKeyedEdits.slice(0, 3).map(edit => edit.notes)
        });

        const hydrationMetrics = await offlinePage.evaluate(() => window.__localFirstMetrics.snapshotFromNavigation());
        const offlineState     = await offlinePage.evaluate(() => window.__localFirstApi.getState());
        const navigatorOnline  = await offlinePage.evaluate(() => navigator.onLine);
        const domParity        = await measureDomParity(offlinePage, arm);

        expect(pageErrors, `${arm} offline page errors`).toEqual([]);
        expect(navigatorOnline).toBe(false);
        expect(hydrationMetrics.longTasks.observerActive).toBe(true);
        expect(offlineState.rowCount).toBe(datasetSize);
        expect(offlineState.editCount).toBe(initialKeyedEdits.length);
        expect(domParity.mountedDomRows).toBeGreaterThan(0);
        expect(domParity.mountedDomRows).toBeLessThan(250);
        expect(domParity.rowHeightPx).toBe(GRID_LAYOUT.rowHeight);
        expect(Math.abs(domParity.headerHeightPx - GRID_LAYOUT.headerHeight)).toBeLessThanOrEqual(1);

        const recoveredMemRows = await offlinePage.evaluate(
            ids => window.__localFirstApi.getRowsByIds(ids, {fromIndexedDb: false}),
            initialIds
        );
        const recoveredIdbRows = await offlinePage.evaluate(
            ids => window.__localFirstApi.getRowsByIds(ids, {fromIndexedDb: true}),
            initialIds
        );
        assertRowsMatchExpected(recoveredMemRows, expectedInitial, `${arm} cold offline store`);
        assertRowsMatchExpected(recoveredIdbRows, expectedInitial, `${arm} cold offline IDB`);

        // Verify tail row (50,000) renders its durable edited note when scrolling the virtualized grid
        const tailExpectedNote = expectedInitial.get(50000).notes;
        await offlinePage.evaluate(selectors => {
            for (const selector of selectors) {
                const scroller = document.querySelector(selector);
                if (scroller) {
                    scroller.scrollTop = scroller.scrollHeight;
                }
            }
        }, comparator.gridScrollSelectors);

        await offlinePage.waitForFunction(
            expectedText => (document.body?.textContent || '').includes(expectedText),
            tailExpectedNote,
            {timeout: 15000}
        );

        // Scroll back to top before measuring rapid sequential offline edits
        await offlinePage.evaluate(selectors => {
            for (const selector of selectors) {
                const scroller = document.querySelector(selector);
                if (scroller) {
                    scroller.scrollTop = 0;
                }
            }
        }, comparator.gridScrollSelectors);

        await offlinePage.waitForFunction(
            expectedText => (document.body?.textContent || '').includes(expectedText),
            expectedInitial.get(1).notes,
            {timeout: 15000}
        );

        // Phase 4: Rapid sequential offline edits with identical screen-verified start/stop clock
        await offlinePage.evaluate(() => new Promise(resolve => {
            requestAnimationFrame(() => requestAnimationFrame(() => {
                window.__localFirstMetrics.startPhase('rapidEdits');
                resolve();
            }));
        }));

        const rapidEditRun = await offlinePage.evaluate(
            edits => window.__localFirstApi.applySequentialEdits(edits),
            rapidOfflineEdits
        );

        await offlinePage.evaluate(() => new Promise(resolve => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
        }));

        const rapidMetrics = await offlinePage.evaluate(() => window.__localFirstMetrics.snapshotPhase('rapidEdits'));
        expect(rapidMetrics.longTasks.observerActive).toBe(true);
        expect(rapidEditRun.perEditMs.length).toBe(rapidOfflineEdits.length);

        const postRapidMemRows = await offlinePage.evaluate(
            ids => window.__localFirstApi.getRowsByIds(ids, {fromIndexedDb: false}),
            combinedIds
        );
        const postRapidIdbRows = await offlinePage.evaluate(
            ids => window.__localFirstApi.getRowsByIds(ids, {fromIndexedDb: true}),
            combinedIds
        );
        assertRowsMatchExpected(postRapidMemRows, expectedCombined, `${arm} post-rapid-edit store`);
        assertRowsMatchExpected(postRapidIdbRows, expectedCombined, `${arm} post-rapid-edit IDB`);

        // Phase 5: Untimed negative uncached probes across Document and all active worker globals
        const probeNonce   = crypto.randomUUID();
        const baseProbeUrl = `${origin}${comparator.onlineControlPath}?nonce=${probeNonce}`;
        const probeResults = await offlinePage.evaluate(
            url => window.__localFirstApi.probeOfflineGlobals(url),
            baseProbeUrl
        );

        const probedGlobals = probeResults.map(result => result.global);
        for (const expectedGlobal of comparator.expectedProbes) {
            expect(probedGlobals, `Missing offline probe for ${expectedGlobal}`).toContain(expectedGlobal);
        }

        for (const probe of probeResults) {
            expect(probe.ok, `Uncached offline probe unexpectedly succeeded in ${probe.global}: ${JSON.stringify(probe)}`).toBe(false);
        }

        await activeContext.close();
        activeContext = null;

        // Phase 6: Separate post-reconnect durable recovery control (restart origin on exact same port)
        activeServer = await createStaticServer({
            port   : serverPort,
            rootDir: comparator.serverRootDir
        }).start();

        activeContext = await chromium.launchPersistentContext(userDataDir, {
            deviceScaleFactor: 1,
            headless         : true,
            serviceWorkers   : 'allow',
            viewport         : VIEWPORT
        });

        const reconnectPage = activeContext.pages()[0] || await activeContext.newPage();
        await reconnectPage.goto(entryUrl, {waitUntil: 'domcontentloaded', timeout: 30000});

        await waitForHydratedInteractiveFrame(reconnectPage, {
            arm,
            expectedEditCount   : combinedIds.length,
            expectedRowCount    : datasetSize,
            expectedVisibleTexts: rapidOfflineEdits.slice(0, 3).map(edit => edit.notes)
        });

        const reconnectMemRows = await reconnectPage.evaluate(
            ids => window.__localFirstApi.getRowsByIds(ids, {fromIndexedDb: false}),
            combinedIds
        );
        const reconnectIdbRows = await reconnectPage.evaluate(
            ids => window.__localFirstApi.getRowsByIds(ids, {fromIndexedDb: true}),
            combinedIds
        );
        assertRowsMatchExpected(reconnectMemRows, expectedCombined, `${arm} post-reconnect store`);
        assertRowsMatchExpected(reconnectIdbRows, expectedCombined, `${arm} post-reconnect IDB`);

        const onlineControlNonce = crypto.randomUUID();
        const onlineControlProbe = await reconnectPage.evaluate(async url => {
            const response = await fetch(url, {cache: 'no-store'});
            const body     = response.ok ? await response.json().catch(() => null) : null;
            return {body, ok: response.ok, status: response.status};
        }, `${origin}${comparator.onlineControlPath}?nonce=${onlineControlNonce}&global=onlineControl`);

        expect(onlineControlProbe.ok).toBe(true);
        expect(onlineControlProbe.status).toBe(200);
        expect(onlineControlProbe.body?.onlineControl).toBe(true);

        const editStats        = summarizeSamples(rapidEditRun.perEditMs);
        const visibleEditStats = summarizeSamples(rapidEditRun.visiblePerEditMs);

        return {
            arm,
            browserVersion,
            datasetSize,
            domParity,
            label           : comparator.label,
            observedVersions,
            topology,
            precache        : {
                assetCount: manifest.assets.length,
                cacheName : manifest.cacheName,
                verified  : precacheStatus.complete
            },
            originIsolation : {
                nodeOriginUnreachableBeforeLaunch: originCheck.unreachable,
                offlineNavigatorOnLine           : navigatorOnline,
                uncachedOfflineProbes            : probeResults
            },
            coldOfflineUsable: {
                passed              : true,
                timeToUsableMs      : hydrationMetrics.elapsedMs,
                storageReadMs       : offlineState.lastStorageMs,
                recoveredRowCount   : offlineState.rowCount,
                verifiedEdits       : initialKeyedEdits.length,
                expectedEdits       : initialKeyedEdits.length,
                tailRowRenderedInDom: true,
                longTasks           : hydrationMetrics.longTasks,
                raf                 : hydrationMetrics.raf
            },
            rapidOfflineEdits: {
                editCount           : rapidOfflineEdits.length,
                totalDurationMs     : rapidMetrics.elapsedMs,
                screenVerifiedSumMs : rapidEditRun.totalMs,
                medianEditMs        : round2(editStats.median),
                avgEditMs           : round2(editStats.mean),
                p95EditMs           : round2(editStats.p95),
                maxEditMs           : round2(editStats.max),
                visibleRowMedianMs  : round2(visibleEditStats.median),
                visibleRowP95Ms     : round2(visibleEditStats.p95),
                perEditMs           : rapidEditRun.perEditMs,
                longTasks           : rapidMetrics.longTasks,
                raf                 : rapidMetrics.raf
            },
            postReconnectDurableRecovery: {
                passed             : true,
                recoveredRowCount  : datasetSize,
                verifiedEditedRows : combinedIds.length,
                onlineControlStatus: onlineControlProbe.status
            }
        };
    } finally {
        if (activeContext) await activeContext.close().catch(() => {});
        if (activeServer) await activeServer.close().catch(() => {});
        fs.rmSync(userDataDir, {force: true, recursive: true});
    }
}

test.describe.configure({mode: 'serial'});

test.describe('Local-First Cold-Restart & Offline IndexedDB Benchmark (Shared Floor)', () => {
    const runConfig   = resolveLocalFirstRunConfig(process.env, {repoRoot});
    const detailsPath = path.join(runConfig.outputDir, 'local-first-details.json');

    const details = {
        generatedAt : null,
        runConfig   : {
            pairs        : runConfig.pairs,
            warmup       : runConfig.warmup,
            maxLoad      : runConfig.maxLoad,
            allowBusyHost: runConfig.allowBusyHost,
            outputDir    : runConfig.outputDir,
            viewport     : VIEWPORT,
            gridLayout   : GRID_LAYOUT,
            dataset      : {
                initialEdits: initialKeyedEdits.length,
                rapidEdits  : rapidOfflineEdits.length,
                rowCount    : datasetSize
            }
        },
        pairs       : [],
        receiptFiles: null
    };

    test.beforeAll(() => {
        for (const comparator of Object.values(comparators)) {
            const requiredFiles = [
                comparator.entryFile,
                path.join(comparator.distDir, LOCAL_FIRST_MANIFEST_FILENAME),
                path.join(comparator.distDir, LOCAL_FIRST_SW_FILENAME),
                path.join(comparator.distDir, LOCAL_FIRST_PROBE_WORKER_FILENAME),
                path.join(comparator.distDir, LOCAL_FIRST_ONLINE_CONTROL_FILENAME)
            ];

            for (const requiredFile of requiredFiles) {
                if (!fs.existsSync(requiredFile)) {
                    throw new Error(
                        `Missing Local-First production artifact ${requiredFile} for ${comparator.arm}. ` +
                        'Run "npm run build:local-first" first.'
                    );
                }
            }
        }
    });

    test.afterAll(() => {
        details.generatedAt = new Date().toISOString();
        fs.mkdirSync(runConfig.outputDir, {recursive: true});
        fs.writeFileSync(detailsPath, `${JSON.stringify(details, null, 2)}\n`, 'utf8');
    });

    test('Paired alternating Neo.mjs Data-Worker IDB vs React Main-Thread IDB cold offline restart', async () => {
        test.setTimeout(Math.max(240000, runConfig.pairs * 120000));

        const loadBefore       = os.loadavg();
        const quietCheck       = checkLocalFirstQuietHost({runConfig, loadavg: loadBefore});
        const versions         = collectFrameworkVersions();
        const schedule         = buildAlternatingOrder(runConfig.pairs, {warmup: runConfig.warmup});
        const pairData         = Array.from({length: runConfig.pairs}, (_, idx) => ({
            pair : idx + 1,
            order: [],
            neo  : null,
            react: null
        }));
        const observedVersions = {neo: {}, react: {}};
        let browserVersion     = null;

        for (const step of schedule) {
            const armResult = await executeFreshPersistentArm({
                arm             : step.arm,
                warmup          : step.warmup,
                expectedVersions: versions
            });

            browserVersion = armResult.browserVersion;
            Object.assign(observedVersions[step.arm], armResult.observedVersions);

            const pairBucket = pairData[step.pair - 1];
            pairBucket.order.push(step.arm);
            pairBucket[step.arm] = armResult;

            const cold  = armResult.coldOfflineUsable;
            const rapid = armResult.rapidOfflineEdits;
            console.log(
                `[LocalFirst pair ${step.pair}/${runConfig.pairs} #${step.position} ${step.arm}] ` +
                `Cold TTU=${cold.timeToUsableMs}ms (IDB=${cold.storageReadMs}ms, LT=${cold.longTasks.count}/${cold.longTasks.totalBlockingMs}ms, rAF=${cold.raf.p50Ms}/${cold.raf.p95Ms}/${cold.raf.maxMs}ms) | ` +
                `25 Screen-Verified Edits=${rapid.screenVerifiedSumMs}ms (med=${rapid.medianEditMs}ms, p95=${rapid.p95EditMs}ms, LT=${rapid.longTasks.count}, rAF=${rapid.raf.p50Ms}/${rapid.raf.p95Ms}/${rapid.raf.maxMs}ms) | ` +
                `DOM=${armResult.domParity.rowHeightPx}px x ${armResult.domParity.visibleRows} rows | ` +
                `Probes=${armResult.originIsolation.uncachedOfflineProbes.length}/${armResult.originIsolation.uncachedOfflineProbes.length} blocked | ` +
                `Reconnect=${armResult.postReconnectDurableRecovery.verifiedEditedRows} edits OK`
            );
        }

        const loadAfter = os.loadavg();

        const metricSpecs = [
            {
                label        : 'Cold offline Time-to-Usable (TTU)',
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : r => r.coldOfflineUsable.timeToUsableMs
            },
            {
                label        : 'Cold offline IDB read & merge',
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : r => r.coldOfflineUsable.storageReadMs
            },
            {
                label        : 'Hydration Long-Task blocking (TBT)',
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : r => r.coldOfflineUsable.longTasks.totalBlockingMs
            },
            {
                label        : 'Hydration p95 rAF frame interval',
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : r => r.coldOfflineUsable.raf.p95Ms
            },
            {
                label        : 'Hydration max rAF frame interval',
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : r => r.coldOfflineUsable.raf.maxMs
            },
            {
                label        : '25 sequential offline edits total (screen-verified)',
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : r => r.rapidOfflineEdits.screenVerifiedSumMs
            },
            {
                label        : 'Per-edit offline latency median (screen-verified)',
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : r => r.rapidOfflineEdits.medianEditMs
            },
            {
                label        : 'Per-edit offline latency p95 (screen-verified)',
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : r => r.rapidOfflineEdits.p95EditMs
            },
            {
                label        : 'Offline edits Long-Task blocking (TBT)',
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : r => r.rapidOfflineEdits.longTasks.totalBlockingMs
            },
            {
                label        : 'Offline edits max rAF frame interval',
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : r => r.rapidOfflineEdits.raf.maxMs
            }
        ];

        const metrics = metricSpecs.map(spec => pairedComparisonSummary(
            pairData.map(p => ({
                neo  : p.neo ? spec.extract(p.neo) : null,
                react: p.react ? spec.extract(p.react) : null
            })),
            {
                label        : spec.label,
                unit         : spec.unit,
                lowerIsBetter: spec.lowerIsBetter,
                plannedPairs : runConfig.pairs
            }
        ));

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

        const receipt = buildLocalFirstReceipt({
            pairs           : runConfig.pairs,
            warmup          : runConfig.warmup,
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
            notes           : [
                `Dataset: ${datasetSize.toLocaleString('en-US')} deterministic rows, ${initialKeyedEdits.length} online pre-restart keyed edits + ${rapidOfflineEdits.length} sequential offline keyed edits (38 distinct edited rows verified across both live store and IndexedDB) across ${runConfig.pairs} alternating fresh persistent-profile pairs (warmup=${runConfig.warmup}).`,
                `Origin-stopped offline isolation: fixture HTTP server stopped completely and independently verified TCP/HTTP unreachable from Node before every offline browser relaunch; untimed negative uncached probes failed 6/6 on Neo (Document, ServiceWorker, DedicatedWorker, SharedWorker, Neo.worker.App, Neo.worker.Data) and 4/4 on React (Document, ServiceWorker, DedicatedWorker, SharedWorker).`,
                `Separate post-reconnect durable recovery control: fixture origin restarted on the identical port after every offline phase; all 50,000 rows and 38 distinct edited rows recovered intact with HTTP 200 online control status, reported independently from coldOfflineUsable.`,
                `End-of-clock parity for sequential edits: both Neo and React share runSequentialScreenVerifiedEdits, arming a Main-Thread MutationObserver before dispatch and stopping each edit's clock only after durable IndexedDB commit and live DOM text verification (visible grid cell for rows 1..10 plus visible status bar for all 25 rows), followed by a final requestAnimationFrame paint after the 25-edit burst.`,
                `Viewport & DOM parity (${VIEWPORT.width}x${VIEWPORT.height}): Neo rowHeight=${neoParity.rowHeightPx}px, headerHeight=${neoParity.headerHeightPx}px, visibleRows=${neoParity.visibleRows}; React rowHeight=${reactParity.rowHeightPx}px, headerHeight=${reactParity.headerHeightPx}px, visibleRows=${reactParity.visibleRows}.`
            ]
        });

        const written = writeReceipt(runConfig.outputDir, receipt, {basename: 'local-first-receipt'});

        details.pairs        = pairData;
        details.receiptFiles = {
            ...written,
            detailsPath
        };

        test.info().annotations.push(
            {description: written.jsonPath, type: 'localFirstReceiptJson'},
            {description: written.mdPath,   type: 'localFirstReceiptMarkdown'},
            {description: detailsPath,      type: 'localFirstDetailsJson'}
        );

        expect(receipt.parity.rowHeightMatched).toBe(true);
        expect(receipt.parity.visibleRowsMatched).toBe(true);
        expect(receipt.parity.parityMatched).toBe(true);

        console.log(
            `\n[LocalFirst] Receipt written (publishable=${receipt.publishable}):\n` +
            `  JSON:    ${written.jsonPath}\n` +
            `  MD:      ${written.mdPath}\n` +
            `  Details: ${detailsPath}`
        );
    });
});
