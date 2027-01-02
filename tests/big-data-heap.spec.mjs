import {test, expect, chromium} from '@playwright/test';
import {spawnSync} from 'node:child_process';
import path        from 'node:path';
import BenchmarkSystemReporter                       from '../custom-reporter.js';
import {neoPort, reactPreviewPort}                   from '../playwright.config.mjs';
import {runWithPartialReport, verifyBuiltNeoVersion} from '../scripts/run-big-data-heap.mjs';
import {assertNeoVdomWorkerTopology, configureNeoVdomWorker, parseNeoUseVdomWorkerEnv, selectBigDataComboboxItemInBrowser} from './utils/browser-test-helpers.mjs';
import {buildPairedComparison, evaluateInTargetRole, sampleContextJsHeap, summarizeHeapPass} from './utils/cdp-heap-helpers.mjs';

test.use({headless: true});
const steps = [
    {id: 'establish-1k-50', rows: 1000, cols: 50, op: 'establish'},
    {id: 'establish-1k-200', rows: 1000, cols: 200, op: 'establish-columns'},
    {id: 'cycle1-large-100k-200', rows: 100000, cols: 200, op: 'grow-replace-data'},
    {id: 'cycle1-return-1k-200', rows: 1000, cols: 200, op: 'shrink-replace-data'},
    {id: 'cycle2-large-100k-200', rows: 100000, cols: 200, op: 'grow-replace-data'},
    {id: 'cycle2-return-1k-200', rows: 1000, cols: 200, op: 'shrink-replace-data'}
];

const neoAppExpr = `const app = globalThis.Neo?.appsByName?.BigData?.[0] || Object.values(globalThis.Neo?.apps || {}).find(a => a?.name === 'BigData');`;
const neoStateExpr = `(() => { ${neoAppExpr}
    const vp = app?.mainView, grid = vp?.getItem?.('grid') ?? null, store = grid?.store ?? null, items = store?.items ?? null;
    const f = Array.isArray(items) && items.length ? items[0] : null, l = Array.isArray(items) && items.length > 1 ? items[items.length - 1] : null;
    return {hasViewport: Boolean(vp && !vp.isDestroyed), gridMounted: Boolean(grid && !grid.isDestroyed && grid.mounted), gridIsLoading: Boolean(grid?.isLoading), heldRowCount: typeof store?.count === 'number' ? store.count : (items?.length ?? null), heldColCount: typeof grid?.amountColumns === 'number' ? grid.amountColumns : (store?.amountColumns ?? null), tailIsRecord: l ? Boolean(l.isRecord) : null, ownerFirstRow: f ? {id: f.id ?? null, firstname: f.firstname ?? null, lastname: f.lastname ?? null, counter: f.counter ?? null} : null};
})()`;

const waitTwoFrames = page => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
const rowsMatch = (a, b) => Boolean(a && b && ['id', 'firstname', 'lastname', 'counter'].every(k => String(a[k]) === String(b[k])) && String(a.firstname).length > 0);

const readNeoState = async (page, cdpCtx, rows, cols) => {
    const dom = await page.evaluate(() => {
        const g = document.querySelector('[role="grid"]'), r0 = document.querySelector('.neo-grid-row[data-row-id="0"]'), m = document.querySelector('.neo-load-mask');
        const c = f => r0?.querySelector(`.neo-grid-cell[data-field="${f}"]`)?.textContent?.trim() ?? null;
        return {mounted: Boolean(g), loading: Boolean(m && m.getBoundingClientRect().height > 0), ariaRowCount: g ? Number(g.getAttribute('aria-rowcount')) : null, ariaColCount: g ? Number(g.getAttribute('aria-colcount')) : null, domFirstRow: r0 ? {id: c('id'), firstname: c('firstname'), lastname: c('lastname'), counter: c('counter')} : null};
    });
    if (!dom.mounted || dom.loading || dom.ariaRowCount !== rows + 1 || dom.ariaColCount !== cols) return dom;
    const app = await evaluateInTargetRole({...cdpCtx, role: 'dedicated-app-worker', expression: neoStateExpr});
    return {...dom, mounted: dom.mounted && app.gridMounted, loading: dom.loading || app.gridIsLoading, heldRowCount: app.heldRowCount, heldColCount: app.heldColCount, ownerFirstRow: app.ownerFirstRow, tailIsRecord: app.tailIsRecord};
};

const readReactState = page => page.evaluate(() => {
    const g = document.querySelector('[role="grid"]'), r0 = document.querySelector('.ag-row[row-index="0"]');
    const c = col => r0?.querySelector(`.ag-cell[col-id="${col}"]`)?.textContent?.trim() ?? null;
    const host = document.querySelector('.grid-container') || document.getElementById('root');
    const fk = host ? Object.keys(host).find(k => k.startsWith('__reactFiber$')) : null;
    let heldRowCount = null, heldColCount = null, ownerFirstRow = null;
    if (fk) {
        const stack = [host[fk]], seen = new Set();
        while (stack.length && seen.size < 250) {
            const n = stack.pop(); if (!n || seen.has(n)) continue; seen.add(n);
            const p = n.memoizedProps;
            if (p && Array.isArray(p.rowData) && Array.isArray(p.columnDefs)) {
                heldRowCount = p.rowData.length; heldColCount = p.columnDefs.length;
                if (p.rowData[0]) ownerFirstRow = {id: p.rowData[0].id ?? null, firstname: p.rowData[0].firstname ?? null, lastname: p.rowData[0].lastname ?? null, counter: p.rowData[0].counter ?? null};
                break;
            }
            if (n.child) stack.push(n.child); if (n.sibling) stack.push(n.sibling); if (n.return) stack.push(n.return);
        }
    }
    return {mounted: Boolean(g), loading: Boolean(window.appIsLoading) || Boolean(g?.classList.contains('ag-root-wrapper-loading')), ariaRowCount: g ? Number(g.getAttribute('aria-rowcount')) : null, ariaColCount: g ? Number(g.getAttribute('aria-colcount')) : null, heldRowCount, heldColCount, ownerFirstRow, domFirstRow: r0 ? {id: c('id'), firstname: c('firstname'), lastname: c('lastname'), counter: c('counter')} : null};
});

async function waitSettled(page, readFn, rows, cols, requireLazyTail, timeoutMs = 60000) {
    const shape = (s, timedOut = false) => ({expectedRows: rows, expectedCols: cols, mounted: Boolean(s?.mounted), ariaRowCount: s?.ariaRowCount ?? null, ariaColCount: s?.ariaColCount ?? null, heldRowCount: s?.heldRowCount ?? null, heldColCount: s?.heldColCount ?? null, visibleRowMatch: rowsMatch(s?.domFirstRow, s?.ownerFirstRow), requireLazyTail, ...(requireLazyTail ? {tailIsRecord: s?.tailIsRecord ?? null} : {}), ...(timedOut ? {timedOut: true} : {})});
    let s = null;
    for (const deadline = Date.now() + timeoutMs; Date.now() < deadline;) {
        s = await readFn();
        if (s.mounted && !s.loading && s.ariaRowCount === rows + 1 && s.ariaColCount === cols && s.heldRowCount === rows && s.heldColCount === cols && rowsMatch(s.domFirstRow, s.ownerFirstRow)) {
            await waitTwoFrames(page); return shape(await readFn());
        }
        await page.waitForTimeout(100);
    }
    return shape(s, true);
}

async function runNeoLifecycleControl(page, cdpCtx, expectedTopology) {
    const evalApp = expression => evaluateInTargetRole({...cdpCtx, role: 'dedicated-app-worker', expression});
    const rec = async (id, mounted, dataOwner, verification) => ({checkpointId: id, mounted, dataOwner, isLifecycleControl: true, verification, rawSample: await sampleContextJsHeap({...cdpCtx, expectedTopology, forceGc: true, phase: id})});
    const removeGrid = async () => { await evalApp(`(() => { ${neoAppExpr} const vp = app.mainView; vp.remove(vp.getItem('grid'), true); })()`); await page.waitForFunction(() => !document.querySelector('[role="grid"]'), null, {timeout: 15000}); await waitTwoFrames(page); };

    const cps = [];
    await removeGrid();
    let st = await evalApp(neoStateExpr);
    cps.push(await rec('lifecycle-component-remove', false, 'none', {expectUnmounted: true, mounted: st.gridMounted, hasViewport: st.hasViewport}));
    await evalApp(`(() => { ${neoAppExpr} const vp = app.mainView, store = Neo.create(Neo.ns('BigData.MainStore'), {amountRows: 20000, amountColumns: 200}); globalThis.__heapExtOwner = {store}; vp.insert(0, {module: Neo.ns('BigData.view.GridContainer'), reference: 'grid', amountColumns: 200, store}); })()`);
    cps.push(await rec('lifecycle-external-store-mount', true, 'external-owner', await waitSettled(page, () => readNeoState(page, cdpCtx, 20000, 200), 20000, 200, true, 30000)));
    await removeGrid();
    st = await evalApp(`(() => { ${neoAppExpr} return {hasViewport: Boolean(app?.mainView && !app.mainView.isDestroyed), gridMounted: Boolean(app?.mainView?.getItem?.('grid')), ownerCount: globalThis.__heapExtOwner?.store?.count ?? null}; })()`);
    cps.push(await rec('lifecycle-external-retained', false, 'external-owner', {expectUnmounted: true, mounted: st.gridMounted, hasViewport: st.hasViewport, heldRowCount: st.ownerCount}));
    st = await evalApp(`(() => { ${neoAppExpr} globalThis.__heapExtOwner?.store?.destroy(); delete globalThis.__heapExtOwner; return {hasViewport: Boolean(app?.mainView && !app.mainView.isDestroyed)}; })()`);
    await waitTwoFrames(page);
    cps.push(await rec('lifecycle-external-release', false, 'none', {expectUnmounted: true, mounted: false, hasViewport: st.hasViewport}));

    const agg = summarizeHeapPass({passType: 'forced-gc', samples: cps.map(c => c.rawSample), checkpoints: cps});
    const ret = agg.checkpoints['lifecycle-external-retained']?.allIsolatesUsedMiB, rel = agg.checkpoints['lifecycle-external-release']?.allIsolatesUsedMiB;
    return {supported: true, status: agg.status, substitutedWithPageClose: false, shellSurvives: st.hasViewport, checkpoints: agg.checkpoints, releaseDropMiB: typeof ret === 'number' && typeof rel === 'number' ? Math.round((ret - rel) * 100) / 100 : null};
}

async function runArmPass({arm, passType, sampleIntervalMs, expectedVdomWorker, runLifecycle, builtNeoVersion, onPartial}) {
    const browser = await chromium.launch({headless: true});
    const page = await (await browser.newContext({viewport: {width: 1280, height: 720}})).newPage();
    const expectedOrigin = arm === 'neo' ? `http://localhost:${neoPort}` : `http://localhost:${reactPreviewPort}`;
    const cdpCtx = {browser, expectedOrigin, labeledPages: [{role: 'page', page}]};
    const checkpoints = [], rawSamples = [];
    let phaseState = {phase: `transition-${steps[0].id}`, seq: 1}, polling = false, pollTimer = null, pollInFlight = null;
    const setPhase = phase => { phaseState = {phase, seq: phaseState.seq + 1}; };
    const stopPolling = async () => { polling = false; if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; } if (pollInFlight) { await pollInFlight.catch(() => {}); pollInFlight = null; } };

    try {
        let expectedTopology, topology = {};
        if (arm === 'neo') {
            await configureNeoVdomWorker(page, expectedVdomWorker);
            await page.addInitScript({content: `window.selectComboboxItem = ${selectBigDataComboboxItemInBrowser.toString()};`});
            await page.goto(`${expectedOrigin}/dist/production/apps/bigdata/`, {waitUntil: 'domcontentloaded'});
            await page.waitForFunction(() => Boolean(document.querySelector('[role="grid"]')), null, {timeout: 30000});
            const neoTop = await assertNeoVdomWorkerTopology(page, expectedVdomWorker);
            expect(neoTop.engineProvenance?.version, 'Live Neo bundle version must match verified built version').toBe(builtNeoVersion);
            expect(await page.evaluate(() => window.Neo?.config?.environment)).toBe('dist/production');
            topology = neoTop;
            expectedTopology = {minPages: 1, expectedRoles: ['page', 'dedicated-app-worker', 'dedicated-data-worker', ...(neoTop.useVdomWorker ? ['dedicated-vdom-worker'] : [])], forbiddenRoles: neoTop.useVdomWorker ? [] : ['dedicated-vdom-worker']};
        } else {
            await page.goto(`${expectedOrigin}/`, {waitUntil: 'domcontentloaded'});
            await page.waitForFunction(() => { const g = document.querySelector('[role="grid"]'); return Boolean(g && !g.classList.contains('ag-root-wrapper-loading')); }, null, {timeout: 30000});
            await page.locator('button.hamburger-button').click(); await page.waitForSelector('.controls-panel.open');
            expect(await page.evaluate(() => Array.from(document.querySelectorAll('script[src]')).some(s => s.getAttribute('src')?.includes('/assets/')))).toBe(true);
            topology = {workerMode: 'dedicated-data-worker', dataOwner: 'app-state'};
            expectedTopology = {minPages: 1, expectedRoles: ['page', 'react-data-worker'], forbiddenRoles: []};
        }

        for (const end = Date.now() + 15000; Date.now() < end;) {
            if ((await sampleContextJsHeap({...cdpCtx, expectedTopology, forceGc: false, phase: 'warmup-probe'})).complete) break;
            await page.waitForTimeout(100);
        }

        if (passType === 'unforced') {
            polling = true;
            const tick = async () => {
                if (!polling) return;
                const t0 = Date.now();
                rawSamples.push(await sampleContextJsHeap({...cdpCtx, expectedTopology, forceGc: false, phase: phaseState.phase, getPhase: () => phaseState}));
                if (polling) pollTimer = setTimeout(() => { pollInFlight = tick(); }, Math.max(0, sampleIntervalMs - (Date.now() - t0)));
            };
            pollInFlight = tick();
        }

        for (const step of steps) {
            if (step.id !== 'establish-1k-50') {
                setPhase(`transition-${step.id}`);
                const label = step.id === 'establish-1k-200' ? 'Amount Columns' : 'Amount Rows', value = String(step.id === 'establish-1k-200' ? step.cols : step.rows);
                if (arm === 'neo') await page.evaluate(({l, v}) => window.selectComboboxItem(l, v), {l: label, v: value});
                else await page.locator('.control-group', {has: page.locator('label', {hasText: new RegExp(`^${label}$`)})}).locator('select').selectOption(value);
            }
            const verification = await waitSettled(page, arm === 'neo' ? () => readNeoState(page, cdpCtx, step.rows, step.cols) : () => readReactState(page), step.rows, step.cols, arm === 'neo');
            setPhase(`settled-${step.id}`);
            if (passType === 'unforced') await page.waitForTimeout(350);
            const rawSample = await sampleContextJsHeap({...cdpCtx, expectedTopology, forceGc: passType === 'forced-gc', phase: phaseState.phase, getPhase: () => phaseState});
            rawSamples.push(rawSample);
            checkpoints.push({checkpointId: step.id, phase: phaseState.phase, operation: step.op, mounted: verification.mounted, dataOwner: arm === 'neo' ? 'grid-owned-store' : 'app-state', verification, rawSample});
            console.log(`[BigData Heap] ${arm}/${passType}: ${step.id} (rows=${verification.heldRowCount}, used=${rawSample.deduplicatedUsedMiB} MiB)`);
            onPartial({arm, passType, status: 'in-progress', checkpoints, rawSampleCount: rawSamples.length});
        }

        await stopPolling();
        const lifecycleControl = (runLifecycle && passType === 'forced-gc')
            ? (arm === 'neo' ? await runNeoLifecycleControl(page, cdpCtx, expectedTopology) : {supported: false, status: 'unsupported', reason: 'React App.jsx renders <Grid> unconditionally inside root with no independent unmount/external-owner seam', substitutedWithPageClose: false})
            : undefined;
        return {arm, passType, browserVersion: `Chromium ${browser.version()}`, topology, expectedTopology, checkpoints, rawSamples, aggregates: summarizeHeapPass({passType, samples: rawSamples, checkpoints, requestedIntervalMs: sampleIntervalMs}), ...(lifecycleControl ? {lifecycleControl} : {})};
    } catch (err) {
        await stopPolling(); onPartial({arm, passType, status: 'inconclusive', reason: err.message, checkpoints, rawSamples}); throw err;
    } finally { await stopPolling(); await browser.close().catch(() => {}); }
}

test('measures paired production Big Data multi-isolate JS heap across page and workers', async ({headless, browserName}, testInfo) => {
    test.setTimeout(600000);
    expect([browserName, headless, testInfo.project.name]).toEqual(['chromium', true, 'chromium-prod']);

    const builtNeo = verifyBuiltNeoVersion(process.cwd()), pairsCount = Number(process.env.NEO_HEAP_PAIRS || 1);
    const firstArm = (process.env.NEO_HEAP_FIRST_ARM || 'neo').trim().toLowerCase(), sampleIntervalMs = Number(process.env.NEO_HEAP_SAMPLE_INTERVAL_MS || 40);
    const expectedVdomWorker = parseNeoUseVdomWorkerEnv(), startedAt = new Date().toISOString();
    const reportFile = path.join(path.resolve(process.env.NEO_HEAP_OUT || path.join('reports', 'big-data-heap', `run-${startedAt.replace(/[:.]/g, '-')}`)), 'big-data-heap-report.json');
    const reporter = new BenchmarkSystemReporter(), gitSha = spawnSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8'});

    const report = {
        schema: 'big-data-heap/2', status: 'running', reason: null, startedAt, finishedAt: null, project: testInfo.project.name, sampleIntervalMs,
        gitSha: gitSha.status === 0 ? gitSha.stdout.trim() : null,
        libraries: {...reporter.getLibraryInfo(), neo: builtNeo.version, neoProvenance: builtNeo.provenance}, host: reporter.getSystemInfo(), pairs: []
    };

    await runWithPartialReport(reportFile, report, async () => {
        const baseOrder = firstArm === 'neo' ? ['neo', 'react'] : ['react', 'neo'];
        for (let pairIndex = 1; pairIndex <= pairsCount; pairIndex++) {
            const unforcedOrder = pairIndex % 2 === 1 ? [...baseOrder] : [...baseOrder].reverse(), forcedGcOrder = [...unforcedOrder].reverse();
            const pair = {pairIndex, armOrder: {unforced: unforcedOrder, forcedGc: forcedGcOrder}, arms: {neo: {passes: {}}, react: {passes: {}}}, comparison: {}};
            report.pairs.push(pair);
            for (const arm of unforcedOrder) pair.arms[arm].passes.unforced = await runArmPass({arm, passType: 'unforced', sampleIntervalMs, expectedVdomWorker, runLifecycle: false, builtNeoVersion: builtNeo.version, onPartial: p => { pair.arms[arm].passes.unforced = p; }});
            for (const arm of forcedGcOrder) pair.arms[arm].passes.forcedGc = await runArmPass({arm, passType: 'forced-gc', sampleIntervalMs, expectedVdomWorker, runLifecycle: pairIndex === 1, builtNeoVersion: builtNeo.version, onPartial: p => { pair.arms[arm].passes.forcedGc = p; }});
            pair.comparison = {unforced: buildPairedComparison(pair.arms.neo.passes.unforced.aggregates, pair.arms.react.passes.unforced.aggregates), forcedGc: buildPairedComparison(pair.arms.neo.passes.forcedGc.aggregates, pair.arms.react.passes.forcedGc.aggregates)};
        }
        report.status = report.pairs.every(p => p.comparison.unforced.status === 'complete' && p.comparison.forcedGc.status === 'complete') ? 'complete' : 'inconclusive';
    });

    expect(report.status).toBe('complete');
    for (const pair of report.pairs) {
        for (const arm of ['neo', 'react']) for (const key of ['unforced', 'forcedGc']) expect(pair.arms[arm].passes[key].aggregates.status).toBe('complete');
        if (pair.pairIndex === 1) {
            expect(pair.arms.neo.passes.forcedGc.lifecycleControl).toMatchObject({status: 'complete', shellSurvives: true});
            expect(pair.arms.react.passes.forcedGc.lifecycleControl.status).toBe('unsupported');
        }
    }
});
