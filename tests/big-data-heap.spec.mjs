/**
 * @module tests/big-data-heap.spec
 * @summary Opt-in paired production Big Data multi-isolate JS heap diagnostic across page and worker isolates.
 */
import {test, expect, chromium} from '@playwright/test';
import {spawnSync}              from 'node:child_process';
import path                     from 'node:path';
import BenchmarkSystemReporter  from '../custom-reporter.js';
import {
    neoPort,
    reactPreviewPort
} from '../playwright.config.mjs';
import {
    runWithPartialReport,
    verifyBuiltNeoVersion
} from '../scripts/run-big-data-heap.mjs';
import {
    assertNeoVdomWorkerTopology,
    configureNeoVdomWorker,
    parseNeoUseVdomWorkerEnv,
    selectBigDataComboboxItemInBrowser
} from './utils/browser-test-helpers.mjs';
import {
    buildPairedComparison,
    evaluateInTargetRole,
    sampleBigDataJsHeap,
    summarizeHeapPass
} from './utils/big-data-heap-helpers.mjs';

test.use({headless: true});

const steps = [
    {id: 'establish-1k-50',       rows: 1000,   cols: 50,  op: 'establish'},
    {id: 'establish-1k-200',      rows: 1000,   cols: 200, op: 'establish-columns'},
    {id: 'cycle1-large-100k-200', rows: 100000, cols: 200, op: 'grow-replace-data'},
    {id: 'cycle1-return-1k-200',  rows: 1000,   cols: 200, op: 'shrink-replace-data'},
    {id: 'cycle2-large-100k-200', rows: 100000, cols: 200, op: 'grow-replace-data'},
    {id: 'cycle2-return-1k-200',  rows: 1000,   cols: 200, op: 'shrink-replace-data'}
];

const neoAppExpr = [
    'const app = globalThis.Neo?.appsByName?.BigData?.[0]',
    '    || Object.values(globalThis.Neo?.apps || {}).find(a => a?.name === "BigData");'
].join('\n');

const neoStateExpr = `(() => {
    ${neoAppExpr}
    const vp    = app?.mainView;
    const grid  = vp?.getItem?.('grid') ?? null;
    const store = grid?.store ?? null;
    const items = store?.items ?? null;
    const first = Array.isArray(items) && items.length > 0 ? items[0] : null;
    const last  = Array.isArray(items) && items.length > 1 ? items[items.length - 1] : null;

    return {
        hasViewport  : Boolean(vp && !vp.isDestroyed),
        gridMounted  : Boolean(grid && !grid.isDestroyed && grid.mounted),
        gridIsLoading: Boolean(grid?.isLoading),
        heldRowCount : typeof store?.count === 'number' ? store.count : (items?.length ?? null),
        heldColCount : typeof grid?.amountColumns === 'number'
            ? grid.amountColumns
            : (store?.amountColumns ?? null),
        tailIsRecord : last ? Boolean(last.isRecord) : null,
        ownerFirstRow: first
            ? {
                id       : first.id ?? null,
                firstname: first.firstname ?? null,
                lastname : first.lastname ?? null,
                counter  : first.counter ?? null
            }
            : null
    };
})()`;

/**
 * @summary Waits for two animation frames in the target page so layout and paint settle.
 * @param {import('@playwright/test').Page} page
 * @returns {Promise<void>}
 */
function waitTwoFrames(page) {
    return page.evaluate(() => new Promise(resolve => {
        requestAnimationFrame(() => {
            requestAnimationFrame(resolve);
        });
    }));
}

/**
 * @summary Compares visible DOM row 0 fields against the owning store/state row 0.
 * @param {Object|null} domRow
 * @param {Object|null} ownerRow
 * @returns {Boolean}
 */
function rowsMatch(domRow, ownerRow) {
    if (!domRow || !ownerRow) {
        return false;
    }

    const fields = ['id', 'firstname', 'lastname', 'counter'];
    const allMatch = fields.every(key => String(domRow[key]) === String(ownerRow[key]));

    return allMatch && String(domRow.firstname).length > 0;
}

/**
 * @summary Reads bounded DOM and App Worker scalar state for the Neo Big Data Grid.
 * @param {import('@playwright/test').Page} page
 * @param {Object} cdpCtx
 * @param {Number} rows
 * @param {Number} cols
 * @returns {Promise<Object>}
 */
async function readNeoState(page, cdpCtx, rows, cols) {
    const dom = await page.evaluate(() => {
        const grid = document.querySelector('[role="grid"]');
        const row0 = document.querySelector('.neo-grid-row[data-row-id="0"]');
        const mask = document.querySelector('.neo-load-mask');

        const readCell = field => {
            const cell = row0?.querySelector(`.neo-grid-cell[data-field="${field}"]`);
            return cell?.textContent?.trim() ?? null;
        };

        return {
            mounted     : Boolean(grid),
            loading     : Boolean(mask && mask.getBoundingClientRect().height > 0),
            ariaRowCount: grid ? Number(grid.getAttribute('aria-rowcount')) : null,
            ariaColCount: grid ? Number(grid.getAttribute('aria-colcount')) : null,
            domFirstRow : row0
                ? {
                    id       : readCell('id'),
                    firstname: readCell('firstname'),
                    lastname : readCell('lastname'),
                    counter  : readCell('counter')
                }
                : null
        };
    });

    if (!dom.mounted || dom.loading || dom.ariaRowCount !== rows + 1 || dom.ariaColCount !== cols) {
        return dom;
    }

    const app = await evaluateInTargetRole({
        ...cdpCtx,
        role      : 'dedicated-app-worker',
        expression: neoStateExpr
    });

    return {
        ...dom,
        mounted      : dom.mounted && app.gridMounted,
        loading      : dom.loading || app.gridIsLoading,
        heldRowCount : app.heldRowCount,
        heldColCount : app.heldColCount,
        ownerFirstRow: app.ownerFirstRow,
        tailIsRecord : app.tailIsRecord
    };
}

/**
 * @summary Reads bounded DOM and React fiber props scalar state for the React Big Data Grid.
 * @param {import('@playwright/test').Page} page
 * @returns {Promise<Object>}
 */
function readReactState(page) {
    return page.evaluate(() => {
        const grid = document.querySelector('[role="grid"]');
        const row0 = document.querySelector('.ag-row[row-index="0"]');

        const readCell = colId => {
            const cell = row0?.querySelector(`.ag-cell[col-id="${colId}"]`);
            return cell?.textContent?.trim() ?? null;
        };

        const host     = document.querySelector('.grid-container') || document.getElementById('root');
        const fiberKey = host ? Object.keys(host).find(key => key.startsWith('__reactFiber$')) : null;

        let heldRowCount  = null;
        let heldColCount  = null;
        let ownerFirstRow = null;

        if (fiberKey) {
            const stack = [host[fiberKey]];
            const seen  = new Set();

            while (stack.length > 0 && seen.size < 250) {
                const node = stack.pop();

                if (!node || seen.has(node)) {
                    continue;
                }

                seen.add(node);

                const props = node.memoizedProps;

                if (props && Array.isArray(props.rowData) && Array.isArray(props.columnDefs)) {
                    heldRowCount = props.rowData.length;
                    heldColCount = props.columnDefs.length;

                    if (props.rowData[0]) {
                        ownerFirstRow = {
                            id       : props.rowData[0].id ?? null,
                            firstname: props.rowData[0].firstname ?? null,
                            lastname : props.rowData[0].lastname ?? null,
                            counter  : props.rowData[0].counter ?? null
                        };
                    }

                    break;
                }

                if (node.child) {
                    stack.push(node.child);
                }

                if (node.sibling) {
                    stack.push(node.sibling);
                }

                if (node.return) {
                    stack.push(node.return);
                }
            }
        }

        const isLoading = Boolean(window.appIsLoading)
            || Boolean(grid?.classList.contains('ag-root-wrapper-loading'));

        return {
            mounted     : Boolean(grid),
            loading     : isLoading,
            ariaRowCount: grid ? Number(grid.getAttribute('aria-rowcount')) : null,
            ariaColCount: grid ? Number(grid.getAttribute('aria-colcount')) : null,
            heldRowCount,
            heldColCount,
            ownerFirstRow,
            domFirstRow : row0
                ? {
                    id       : readCell('id'),
                    firstname: readCell('firstname'),
                    lastname : readCell('lastname'),
                    counter  : readCell('counter')
                }
                : null
        };
    });
}

/**
 * @summary Waits until ARIA counts, owning population, and visible row 0 settle on the expected dimensions.
 * @param {import('@playwright/test').Page} page
 * @param {Function} readFn
 * @param {Number} rows
 * @param {Number} cols
 * @param {Boolean} requireLazyTail
 * @param {Number} [timeoutMs=60000]
 * @returns {Promise<Object>}
 */
async function waitSettled(page, readFn, rows, cols, requireLazyTail, timeoutMs = 60000) {
    const shapeResult = (state, timedOut = false) => {
        const shaped = {
            expectedRows   : rows,
            expectedCols   : cols,
            mounted        : Boolean(state?.mounted),
            ariaRowCount   : state?.ariaRowCount ?? null,
            ariaColCount   : state?.ariaColCount ?? null,
            heldRowCount   : state?.heldRowCount ?? null,
            heldColCount   : state?.heldColCount ?? null,
            visibleRowMatch: rowsMatch(state?.domFirstRow, state?.ownerFirstRow),
            requireLazyTail
        };

        if (requireLazyTail) {
            shaped.tailIsRecord = state?.tailIsRecord ?? null;
        }

        if (timedOut) {
            shaped.timedOut = true;
        }

        return shaped;
    };

    const deadline = Date.now() + timeoutMs;
    let state      = null;

    while (Date.now() < deadline) {
        state = await readFn();

        const settled = state.mounted
            && !state.loading
            && state.ariaRowCount === rows + 1
            && state.ariaColCount === cols
            && state.heldRowCount === rows
            && state.heldColCount === cols
            && rowsMatch(state.domFirstRow, state.ownerFirstRow);

        if (settled) {
            await waitTwoFrames(page);
            const confirmed = await readFn();
            return shapeResult(confirmed);
        }

        await page.waitForTimeout(100);
    }

    return shapeResult(state, true);
}

/**
 * @summary Exercises Neo's surviving-shell Grid removal, external Store mount, retention, and explicit release.
 * @param {import('@playwright/test').Page} page
 * @param {Object} cdpCtx
 * @param {Object} expectedTopology
 * @returns {Promise<Object>}
 */
async function runNeoLifecycleControl(page, cdpCtx, expectedTopology) {
    const evalApp = expression => evaluateInTargetRole({
        ...cdpCtx,
        role: 'dedicated-app-worker',
        expression
    });

    const recordControlCheckpoint = async (id, mounted, dataOwner, verification) => {
        const rawSample = await sampleBigDataJsHeap({
            ...cdpCtx,
            expectedTopology,
            forceGc: true,
            phase  : id
        });

        return {
            checkpointId      : id,
            mounted,
            dataOwner,
            isLifecycleControl: true,
            verification,
            rawSample
        };
    };

    const removeGrid = async () => {
        await evalApp(`(() => {
            ${neoAppExpr}
            const vp = app.mainView;
            vp.remove(vp.getItem('grid'), true);
        })()`);

        await page.waitForFunction(() => !document.querySelector('[role="grid"]'), null, {
            timeout: 15000
        });
        await waitTwoFrames(page);
    };

    const checkpoints = [];

    await removeGrid();
    let state = await evalApp(neoStateExpr);

    checkpoints.push(await recordControlCheckpoint('lifecycle-component-remove', false, 'none', {
        expectUnmounted: true,
        mounted        : state.gridMounted,
        hasViewport    : state.hasViewport
    }));

    await evalApp(`(() => {
        ${neoAppExpr}
        const vp    = app.mainView;
        const store = Neo.create(Neo.ns('BigData.MainStore'), {
            amountRows   : 20000,
            amountColumns: 200
        });

        globalThis.__heapExtOwner = {store};

        vp.insert(0, {
            module       : Neo.ns('BigData.view.GridContainer'),
            reference    : 'grid',
            amountColumns: 200,
            store
        });
    })()`);

    const mountVerification = await waitSettled(
        page,
        () => readNeoState(page, cdpCtx, 20000, 200),
        20000,
        200,
        true,
        30000
    );

    checkpoints.push(await recordControlCheckpoint(
        'lifecycle-external-store-mount',
        true,
        'external-owner',
        mountVerification
    ));

    await removeGrid();

    state = await evalApp(`(() => {
        ${neoAppExpr}
        return {
            hasViewport: Boolean(app?.mainView && !app.mainView.isDestroyed),
            gridMounted: Boolean(app?.mainView?.getItem?.('grid')),
            ownerCount : globalThis.__heapExtOwner?.store?.count ?? null
        };
    })()`);

    checkpoints.push(await recordControlCheckpoint('lifecycle-external-retained', false, 'external-owner', {
        expectUnmounted: true,
        mounted        : state.gridMounted,
        hasViewport    : state.hasViewport,
        heldRowCount   : state.ownerCount
    }));

    state = await evalApp(`(() => {
        ${neoAppExpr}
        globalThis.__heapExtOwner?.store?.destroy();
        delete globalThis.__heapExtOwner;

        return {
            hasViewport: Boolean(app?.mainView && !app.mainView.isDestroyed)
        };
    })()`);

    await waitTwoFrames(page);

    checkpoints.push(await recordControlCheckpoint('lifecycle-external-release', false, 'none', {
        expectUnmounted: true,
        mounted        : false,
        hasViewport    : state.hasViewport
    }));

    const aggregates = summarizeHeapPass({
        passType: 'forced-gc',
        samples : checkpoints.map(cp => cp.rawSample),
        checkpoints
    });

    const retainedMiB = aggregates.checkpoints['lifecycle-external-retained']?.allIsolatesUsedMiB;
    const releasedMiB = aggregates.checkpoints['lifecycle-external-release']?.allIsolatesUsedMiB;
    const releaseDrop = typeof retainedMiB === 'number' && typeof releasedMiB === 'number'
        ? Math.round((retainedMiB - releasedMiB) * 100) / 100
        : null;

    return {
        supported               : true,
        status                  : aggregates.status,
        substitutedWithPageClose: false,
        shellSurvives           : state.hasViewport,
        checkpoints             : aggregates.checkpoints,
        releaseDropMiB          : releaseDrop
    };
}

/**
 * @summary Runs one isolated unforced or forced-GC pass for a single framework arm in a fresh Chromium instance.
 * @param {Object} options
 * @returns {Promise<Object>}
 */
async function runArmPass({
    arm,
    passType,
    sampleIntervalMs,
    expectedVdomWorker,
    runLifecycle,
    builtNeoVersion,
    onPartial
}) {
    const browser        = await chromium.launch({headless: true});
    const context        = await browser.newContext({viewport: {width: 1280, height: 720}});
    const page           = await context.newPage();
    const expectedOrigin = arm === 'neo'
        ? `http://localhost:${neoPort}`
        : `http://localhost:${reactPreviewPort}`;
    const cdpCtx         = {
        browser,
        expectedOrigin,
        labeledPages: [{role: 'page', page}]
    };

    const checkpoints = [];
    const rawSamples  = [];

    let phaseState   = {phase: `transition-${steps[0].id}`, seq: 1};
    let polling      = false;
    let pollTimer    = null;
    let pollInFlight = null;

    const setPhase = phase => {
        phaseState = {
            phase,
            seq: phaseState.seq + 1
        };
    };

    const stopPolling = async () => {
        polling = false;

        if (pollTimer) {
            clearTimeout(pollTimer);
            pollTimer = null;
        }

        if (pollInFlight) {
            await pollInFlight.catch(() => {});
            pollInFlight = null;
        }
    };

    try {
        let expectedTopology;
        let topology = {};

        if (arm === 'neo') {
            await configureNeoVdomWorker(page, expectedVdomWorker);
            await page.addInitScript({
                content: `window.selectComboboxItem = ${selectBigDataComboboxItemInBrowser.toString()};`
            });
            await page.goto(`${expectedOrigin}/dist/production/apps/bigdata/`, {
                waitUntil: 'domcontentloaded'
            });
            await page.waitForFunction(() => Boolean(document.querySelector('[role="grid"]')), null, {
                timeout: 30000
            });

            const neoTopology = await assertNeoVdomWorkerTopology(page, expectedVdomWorker);
            const liveEnv     = await page.evaluate(() => window.Neo?.config?.environment);

            expect(
                neoTopology.engineProvenance?.version,
                'Live Neo bundle version must match verified built version'
            ).toBe(builtNeoVersion);
            expect(liveEnv).toBe('dist/production');

            topology = neoTopology;

            const expectedRoles = ['page', 'dedicated-app-worker', 'dedicated-data-worker'];

            if (neoTopology.useVdomWorker) {
                expectedRoles.push('dedicated-vdom-worker');
            }

            expectedTopology = {
                minPages      : 1,
                expectedRoles,
                forbiddenRoles: neoTopology.useVdomWorker ? [] : ['dedicated-vdom-worker']
            };
        } else {
            await page.goto(`${expectedOrigin}/`, {waitUntil: 'domcontentloaded'});
            await page.waitForFunction(() => {
                const grid = document.querySelector('[role="grid"]');
                return Boolean(grid && !grid.classList.contains('ag-root-wrapper-loading'));
            }, null, {timeout: 30000});

            await page.locator('button.hamburger-button').click();
            await page.waitForSelector('.controls-panel.open');

            const hasProdAssets = await page.evaluate(() => {
                const scripts = Array.from(document.querySelectorAll('script[src]'));
                return scripts.some(script => script.getAttribute('src')?.includes('/assets/'));
            });

            expect(hasProdAssets).toBe(true);

            topology = {
                workerMode: 'dedicated-data-worker',
                dataOwner : 'app-state'
            };

            expectedTopology = {
                minPages      : 1,
                expectedRoles : ['page', 'react-data-worker'],
                forbiddenRoles: []
            };
        }

        const warmupDeadline = Date.now() + 15000;

        while (Date.now() < warmupDeadline) {
            const probe = await sampleBigDataJsHeap({
                ...cdpCtx,
                expectedTopology,
                forceGc: false,
                phase  : 'warmup-probe'
            });

            if (probe.complete) {
                break;
            }

            await page.waitForTimeout(100);
        }

        if (passType === 'unforced') {
            polling = true;

            const tick = async () => {
                if (!polling) {
                    return;
                }

                const startedMs = Date.now();
                const sample    = await sampleBigDataJsHeap({
                    ...cdpCtx,
                    expectedTopology,
                    forceGc : false,
                    phase   : phaseState.phase,
                    getPhase: () => phaseState
                });

                rawSamples.push(sample);

                if (polling) {
                    const delayMs = Math.max(0, sampleIntervalMs - (Date.now() - startedMs));

                    pollTimer = setTimeout(() => {
                        pollInFlight = tick();
                    }, delayMs);
                }
            };

            pollInFlight = tick();
        }

        for (const step of steps) {
            if (step.id !== 'establish-1k-50') {
                setPhase(`transition-${step.id}`);

                const isCols = step.id === 'establish-1k-200';
                const label  = isCols ? 'Amount Columns' : 'Amount Rows';
                const value  = String(isCols ? step.cols : step.rows);

                if (arm === 'neo') {
                    await page.evaluate(
                        ({targetLabel, targetValue}) => window.selectComboboxItem(targetLabel, targetValue),
                        {targetLabel: label, targetValue: value}
                    );
                } else {
                    const controlGroup = page.locator('.control-group', {
                        has: page.locator('label', {hasText: new RegExp(`^${label}$`)})
                    });

                    await controlGroup.locator('select').selectOption(value);
                }
            }

            const readState = arm === 'neo'
                ? () => readNeoState(page, cdpCtx, step.rows, step.cols)
                : () => readReactState(page);

            const verification = await waitSettled(page, readState, step.rows, step.cols, arm === 'neo');

            setPhase(`settled-${step.id}`);

            if (passType === 'unforced') {
                await page.waitForTimeout(350);
            }

            const rawSample = await sampleBigDataJsHeap({
                ...cdpCtx,
                expectedTopology,
                forceGc : passType === 'forced-gc',
                phase   : phaseState.phase,
                getPhase: () => phaseState
            });

            rawSamples.push(rawSample);

            checkpoints.push({
                checkpointId: step.id,
                phase       : phaseState.phase,
                operation   : step.op,
                mounted     : verification.mounted,
                dataOwner   : arm === 'neo' ? 'grid-owned-store' : 'app-state',
                verification,
                rawSample
            });

            console.log(
                `[BigData Heap] ${arm}/${passType}: ${step.id} `
                + `(rows=${verification.heldRowCount}, used=${rawSample.deduplicatedUsedMiB} MiB)`
            );

            onPartial({
                arm,
                passType,
                status        : 'in-progress',
                checkpoints,
                rawSampleCount: rawSamples.length
            });
        }

        await stopPolling();

        let lifecycleControl;

        if (runLifecycle && passType === 'forced-gc') {
            if (arm === 'neo') {
                lifecycleControl = await runNeoLifecycleControl(page, cdpCtx, expectedTopology);
            } else {
                lifecycleControl = {
                    supported               : false,
                    status                  : 'unsupported',
                    reason                  : 'React App.jsx renders <Grid> unconditionally inside root '
                        + 'with no independent unmount/external-owner seam',
                    substitutedWithPageClose: false
                };
            }
        }

        const aggregates = summarizeHeapPass({
            passType,
            samples            : rawSamples,
            checkpoints,
            requestedIntervalMs: sampleIntervalMs
        });

        const passResult = {
            arm,
            passType,
            browserVersion: `Chromium ${browser.version()}`,
            topology,
            expectedTopology,
            checkpoints,
            rawSamples,
            aggregates
        };

        if (lifecycleControl) {
            passResult.lifecycleControl = lifecycleControl;
        }

        return passResult;
    } catch (err) {
        await stopPolling();

        onPartial({
            arm,
            passType,
            status: 'inconclusive',
            reason: err.message,
            checkpoints,
            rawSamples
        });

        throw err;
    } finally {
        await stopPolling();
        await browser.close().catch(() => {});
    }
}

test('measures paired production Big Data multi-isolate JS heap across page and workers', async (
    {headless, browserName},
    testInfo
) => {
    test.setTimeout(600000);
    expect([browserName, headless, testInfo.project.name]).toEqual(['chromium', true, 'chromium-prod']);

    const builtNeo           = verifyBuiltNeoVersion(process.cwd());
    const pairsCount         = Number(process.env.NEO_HEAP_PAIRS || 1);
    const firstArm           = (process.env.NEO_HEAP_FIRST_ARM || 'neo').trim().toLowerCase();
    const sampleIntervalMs   = Number(process.env.NEO_HEAP_SAMPLE_INTERVAL_MS || 40);
    const expectedVdomWorker = parseNeoUseVdomWorkerEnv();
    const startedAt          = new Date().toISOString();
    const defaultOutDir      = path.join('reports', 'big-data-heap', `run-${startedAt.replace(/[:.]/g, '-')}`);
    const outDir             = path.resolve(process.env.NEO_HEAP_OUT || defaultOutDir);
    const reportFile         = path.join(outDir, 'big-data-heap-report.json');
    const reporter           = new BenchmarkSystemReporter();
    const gitShaResult       = spawnSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8'});

    const report = {
        schema          : 'big-data-heap/2',
        status          : 'running',
        reason          : null,
        startedAt,
        finishedAt      : null,
        project         : testInfo.project.name,
        sampleIntervalMs,
        gitSha          : gitShaResult.status === 0 ? gitShaResult.stdout.trim() : null,
        libraries       : {
            ...reporter.getLibraryInfo(),
            neo          : builtNeo.version,
            neoProvenance: builtNeo.provenance
        },
        host            : reporter.getSystemInfo(),
        pairs           : []
    };

    await runWithPartialReport(reportFile, report, async () => {
        const baseOrder = firstArm === 'neo' ? ['neo', 'react'] : ['react', 'neo'];

        for (let pairIndex = 1; pairIndex <= pairsCount; pairIndex++) {
            const unforcedOrder = pairIndex % 2 === 1 ? [...baseOrder] : [...baseOrder].reverse();
            const forcedGcOrder = [...unforcedOrder].reverse();

            const pair = {
                pairIndex,
                armOrder  : {
                    unforced: unforcedOrder,
                    forcedGc: forcedGcOrder
                },
                arms      : {
                    neo  : {passes: {}},
                    react: {passes: {}}
                },
                comparison: {}
            };

            report.pairs.push(pair);

            for (const arm of unforcedOrder) {
                pair.arms[arm].passes.unforced = await runArmPass({
                    arm,
                    passType       : 'unforced',
                    sampleIntervalMs,
                    expectedVdomWorker,
                    runLifecycle   : false,
                    builtNeoVersion: builtNeo.version,
                    onPartial      : partial => {
                        pair.arms[arm].passes.unforced = partial;
                    }
                });
            }

            for (const arm of forcedGcOrder) {
                pair.arms[arm].passes.forcedGc = await runArmPass({
                    arm,
                    passType       : 'forced-gc',
                    sampleIntervalMs,
                    expectedVdomWorker,
                    runLifecycle   : pairIndex === 1,
                    builtNeoVersion: builtNeo.version,
                    onPartial      : partial => {
                        pair.arms[arm].passes.forcedGc = partial;
                    }
                });
            }

            pair.comparison = {
                unforced: buildPairedComparison(
                    pair.arms.neo.passes.unforced.aggregates,
                    pair.arms.react.passes.unforced.aggregates
                ),
                forcedGc: buildPairedComparison(
                    pair.arms.neo.passes.forcedGc.aggregates,
                    pair.arms.react.passes.forcedGc.aggregates
                )
            };
        }

        const allPairsComplete = report.pairs.every(
            pair => pair.comparison.unforced.status === 'complete'
                && pair.comparison.forcedGc.status === 'complete'
        );

        report.status = allPairsComplete ? 'complete' : 'inconclusive';
    });

    expect(report.status).toBe('complete');

    for (const pair of report.pairs) {
        for (const arm of ['neo', 'react']) {
            for (const passKey of ['unforced', 'forcedGc']) {
                expect(pair.arms[arm].passes[passKey].aggregates.status).toBe('complete');
            }
        }

        if (pair.pairIndex === 1) {
            expect(pair.arms.neo.passes.forcedGc.lifecycleControl).toMatchObject({
                status       : 'complete',
                shellSurvives: true
            });
            expect(pair.arms.react.passes.forcedGc.lifecycleControl.status).toBe('unsupported');
        }
    }
});
