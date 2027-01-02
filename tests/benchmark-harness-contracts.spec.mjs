import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    assertNeoVdomWorkerTopology,
    getLockedGridRegionsInBrowser,
    isCellInViewportInBrowser,
    measureMainThreadProbeInBrowser
} from './utils/browser-test-helpers.mjs';
import {
    buildHopTrace,
    estimateClockOffset,
    frameOf,
    runHopTraceChainInBrowser,
    scrollScenarios
} from './utils/hop-trace-helpers.mjs';
import {
    evaluateArmComparisonVerdict,
    validateProductionBuild
} from './utils/first-readable-row-helpers.mjs';
import {
    buildBenchmarkConfig,
    prepareSafeResultsDir,
    resolveSafeResultsDir
} from '../scripts/run-benchmarks.mjs';
import {
    OVERLAY_MARKER_FILE,
    PROVENANCE_REL_PATH,
    assertSupportedNodeVersion,
    buildNeoApp,
    overlayLocalEngine,
    prepareNeoAppForPublishedInstall,
    writeEngineProvenance
} from '../scripts/setup.mjs';
import playwrightConfig from '../playwright.config.mjs';

const expectedEngine = JSON.parse(fs.readFileSync(new URL('../apps/bigData/neo/package.json', import.meta.url))).dependencies['neo.mjs'];

test.describe('Benchmark harness measurement, isolation, and setup contracts (#15)', () => {
    test('the locked benchmark finds the centre between pinned regions without using DOM order', async ({page}) => {
        await page.addInitScript({content: `window.getLockedGridRegions = ${getLockedGridRegionsInBrowser.toString()};`});
        await page.goto('/apps/bigdata/?lockedColumns=true');
        await page.waitForFunction(() => window.getLockedGridRegions(document.querySelector('.neo-grid-view')));
        const regions = await page.evaluate(() => {
            const view = document.querySelector('.neo-grid-view');
            const {start, center, end} = window.getLockedGridRegions(view);
            return {
                startsWithPinnedBody: view.querySelector('.neo-grid-body') === start,
                centerHasName: Boolean(center.querySelector('.neo-grid-cell[data-field="firstname"]')),
                endHasPinnedValue: Boolean(end.querySelector('.neo-grid-cell[data-field="number7"]'))
            };
        });
        expect(regions).toEqual({startsWithPinnedBody: true, centerHasName: true, endHasPinnedValue: true});

        const config = buildBenchmarkConfig(['--framework=neo', '--suite=locked-columns', '--runs=5']);
        expect(config.suitesToRun).toEqual(['locked-columns']);
        expect(config.buildChildEnv('neo', 'locked-columns').APP).toBe('bigData');
    });

    test('RA-1: buffered offscreen cell at 18 ms does not end 2D TVS before entering viewport at 60 ms', async ({ page }) => {
        await page.setContent(`
            <div class="neo-grid-view" style="position:relative;width:600px;height:300px;overflow:hidden;"></div>
        `);
        await page.addScriptTag({
            content: `
                window.isCellInViewport       = ${isCellInViewportInBrowser.toString()};
                window.measureMainThreadProbe = ${measureMainThreadProbeInBrowser.toString()};
            `
        });

        const replay = await page.evaluate(async () => {
            const vScroller = document.querySelector('.neo-grid-view');
            let mountedOffscreen = false;
            let visibleWhenMounted = null;

            const probe = await window.measureMainThreadProbe('buffered-2d-replay', () => {
                // Mount target cell offscreen horizontally (+900 px) and vertically (+450 px) at 18 ms
                setTimeout(() => {
                    const row = document.createElement('div');
                    row.className = 'neo-grid-row';
                    row.setAttribute('data-row-id', '5000');
                    row.style.cssText = 'position:absolute;top:450px;left:0;height:32px;width:2000px;';

                    const cell = document.createElement('div');
                    cell.className = 'neo-grid-cell';
                    cell.setAttribute('data-field', 'number30');
                    cell.style.cssText = 'position:absolute;left:900px;top:0;width:100px;height:32px;';
                    cell.textContent = '42';

                    row.appendChild(cell);
                    vScroller.appendChild(row);
                    mountedOffscreen = true;
                    visibleWhenMounted = window.isCellInViewport(vScroller, 5000, 'number30');
                }, 18);

                // Translate row + cell into the visible viewport at 60 ms (without adding child nodes)
                setTimeout(() => {
                    const row  = vScroller.querySelector('.neo-grid-row[data-row-id="5000"]');
                    const cell = row.querySelector('.neo-grid-cell[data-field="number30"]');
                    row.style.transform  = 'translate3d(-900px, -450px, 0px)';
                    cell.style.left      = '900px';
                }, 60);
            }, () => window.isCellInViewport(vScroller, 5000, 'number30'));

            return {
                mountedOffscreen,
                visibleWhenMounted,
                visibleAtEnd: window.isCellInViewport(vScroller, 5000, 'number30'),
                tvsMs       : probe.tvsMs
            };
        });

        expect(replay.mountedOffscreen).toBe(true);
        expect(replay.visibleWhenMounted).toBe(false);
        expect(replay.visibleAtEnd).toBe(true);
        expect(replay.tvsMs).toBeGreaterThanOrEqual(55);
    });

    test('RA-1 & RA-3: live BigData buffer rejects offscreen buffered cells until scrolled into viewport and records engineProvenance', async ({ page }) => {
        await page.addInitScript({
            content: `window.isCellInViewport = ${isCellInViewportInBrowser.toString()};`
        });
        await page.goto('/apps/bigdata/');
        await page.waitForFunction(() => {
            const grid      = document.querySelector('[role="grid"]');
            const vScroller = document.querySelector('.neo-grid-view');
            const firstCell = vScroller?.querySelector('.neo-grid-row[data-row-id="0"] .neo-grid-cell[data-field="firstname"]');
            return grid?.getAttribute('aria-rowcount') === '1001' &&
                   Boolean(firstCell && firstCell.textContent.trim().length > 0);
        });

        const topology = await assertNeoVdomWorkerTopology(page);
        expect(topology.engineProvenance).toBeTruthy();
        if (topology.engineProvenance.source === 'npm-package') {
            expect(topology.engineProvenance.version).toBe(expectedEngine);
        }
        expect(['npm-package', 'local-overlay']).toContain(topology.engineProvenance.source);

        const bufferCheck = await page.evaluate(async () => {
            const vScroller    = document.querySelector('.neo-grid-view');
            const hScroller    = document.querySelector('.neo-grid-horizontal-scrollbar');
            const mountedCells = Array.from(vScroller.querySelectorAll('.neo-grid-row[data-row-id] .neo-grid-cell[data-field]'));
            const viewRect     = vScroller.getBoundingClientRect();

            const offscreenRowEl = mountedCells.find(cell => {
                const r = cell.getBoundingClientRect();
                return cell.getAttribute('data-field') === 'firstname' &&
                       cell.textContent.trim().length > 0 &&
                       r.top >= viewRect.bottom + 4;
            });
            const offscreenColEl = mountedCells.find(cell => {
                const r     = cell.getBoundingClientRect();
                const rowId = cell.closest('.neo-grid-row')?.getAttribute('data-row-id');
                return rowId === '0' &&
                       cell.textContent.trim().length > 0 &&
                       r.left >= viewRect.right + 4;
            });

            if (!offscreenRowEl || !offscreenColEl) {
                return { foundBufferedOffscreen: false, mountedCount: mountedCells.length };
            }

            const targetRowId = offscreenRowEl.closest('.neo-grid-row').getAttribute('data-row-id');
            const targetField = offscreenColEl.getAttribute('data-field');

            const row0Visible           = window.isCellInViewport(vScroller, 0, 'firstname');
            const offscreenRowAccepted  = window.isCellInViewport(vScroller, targetRowId, 'firstname');
            const offscreenColAccepted  = window.isCellInViewport(vScroller, 0, targetField);

            // Scroll the offscreen buffered row + column into the visible viewport and verify acceptance
            const sampleRow  = vScroller.querySelector('.neo-grid-row[data-row-id]');
            const rowHeight  = sampleRow ? (parseFloat(sampleRow.style.height) || sampleRow.offsetHeight || 32) : 32;
            const colMatch   = /^number(\d+)$/.exec(targetField);
            const targetLeft = colMatch ? Math.max(0, 760 + (Number(colMatch[1]) - 7) * 100) : 400;

            const probe = await new Promise((resolve, reject) => {
                const start = performance.now();
                vScroller.scrollTop = Number(targetRowId) * rowHeight;
                if (hScroller) {
                    hScroller.scrollLeft = targetLeft;
                }
                const check = () => {
                    if (window.isCellInViewport(vScroller, targetRowId, targetField)) {
                        resolve({ settledVisible: true, elapsedMs: performance.now() - start });
                        return;
                    }
                    if (performance.now() - start > 5000) {
                        reject(new Error(`Scrolled buffered cell (${targetRowId}, ${targetField}) did not enter viewport within 5s`));
                        return;
                    }
                    requestAnimationFrame(check);
                };
                requestAnimationFrame(check);
            });

            return {
                foundBufferedOffscreen: true,
                row0Visible,
                offscreenRowAccepted,
                offscreenColAccepted,
                settledVisible        : probe.settledVisible
            };
        });

        expect(bufferCheck.foundBufferedOffscreen).toBe(true);
        expect(bufferCheck.row0Visible).toBe(true);
        expect(bufferCheck.offscreenRowAccepted).toBe(false);
        expect(bufferCheck.offscreenColAccepted).toBe(false);
        expect(bufferCheck.settledVisible).toBe(true);
    });

    test('RA-2: runner isolates 1x vs 4x CPU regimes, honors --bucket-suffix on single-arm runs, and confines result paths', async () => {
        const cwd = '/workspace/benchmarks';

        // 1. Single-arm 4x run honors --bucket-suffix and never collides with 1x
        const oneArm4x = buildBenchmarkConfig(
            ['--framework=neo', '--suite=big-data', '--vdom-worker=true', '--cpu-throttle=4', '--bucket-suffix=-cpu4x'],
            {},
            cwd
        );
        const oneArm1x = buildBenchmarkConfig(
            ['--framework=neo', '--suite=big-data', '--vdom-worker=true', '--cpu-throttle=1'],
            { NEO_CPU_THROTTLE: '4' }, // Inherited 4x in parent env must be overridden by explicit --cpu-throttle=1
            cwd
        );
        expect(oneArm4x.resolveSingleArmTarget('neo', 'big-data').resultBucket).toBe('neo-vdom-worker-cpu4x');
        expect(oneArm1x.resolveSingleArmTarget('neo', 'big-data').resultBucket).toBe('neo-vdom-worker');
        expect(oneArm1x.buildChildEnv('neo', 'big-data', true).NEO_CPU_THROTTLE).toBe('1');
        expect(oneArm4x.buildChildEnv('neo', 'big-data', true).NEO_CPU_THROTTLE).toBe('4');

        // 2. Single-arm and interleaved 4x runs (with or without --result-bucket) auto-isolate under -cpu4x
        const autoSuffix4x = buildBenchmarkConfig(
            ['--framework=neo', '--suite=big-data', '--vdom-worker=false', '--cpu-throttle=4'],
            {},
            cwd
        );
        expect(autoSuffix4x.resolveSingleArmTarget('neo', 'big-data').resultBucket).toBe('neo-app-worker-cpu4x');

        const customSingle1x = buildBenchmarkConfig(
            ['--framework=neo', '--suite=big-data', '--result-bucket=trialA', '--cpu-throttle=1'],
            {},
            cwd
        );
        const customSingle4x = buildBenchmarkConfig(
            ['--framework=neo', '--suite=big-data', '--result-bucket=trialA', '--cpu-throttle=4'],
            {},
            cwd
        );
        expect(customSingle1x.resolveSingleArmTarget('neo', 'big-data').resultBucket).toBe('trialA');
        expect(customSingle4x.resolveSingleArmTarget('neo', 'big-data').resultBucket).toBe('trialA-cpu4x');

        const customInterleaved1x = buildBenchmarkConfig(
            ['--framework=neo', '--suite=big-data', '--interleave-vdom-worker', '--result-bucket=trialA', '--cpu-throttle=1'],
            {},
            cwd
        );
        const customInterleaved4x = buildBenchmarkConfig(
            ['--framework=neo', '--suite=big-data', '--interleave-vdom-worker', '--result-bucket=trialA', '--cpu-throttle=4'],
            {},
            cwd
        );
        expect(customInterleaved1x.resolveInterleavedTargets('big-data').trueBucket).toBe('trialA-vdom-worker');
        expect(customInterleaved1x.resolveInterleavedTargets('big-data').falseBucket).toBe('trialA-app-worker');
        expect(customInterleaved4x.resolveInterleavedTargets('big-data').trueBucket).toBe('trialA-vdom-worker-cpu4x');
        expect(customInterleaved4x.resolveInterleavedTargets('big-data').falseBucket).toBe('trialA-app-worker-cpu4x');

        // 3. Custom --result-bucket path traversal AND symlink escapes are rejected before fs.emptyDir
        for (const badBucket of ['..', '../escape', '/tmp/outside', 'nested/sub', '.']) {
            expect(() => resolveSafeResultsDir('/workspace/benchmarks/test-results-data', badBucket, 'big-data')).toThrow();
            expect(() => buildBenchmarkConfig([`--result-bucket=${badBucket}`], {}, cwd)).toThrow();
        }
        expect(() => buildBenchmarkConfig(['--bucket-suffix=/../escape'], {}, cwd)).toThrow();
        expect(() => buildBenchmarkConfig(['--cpu-throttle=0'], {}, cwd)).toThrow();

        const tmpSandbox  = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-bench-symlink-'));
        const resultsRoot = path.join(tmpSandbox, 'test-results-data');
        const outsideDir  = path.join(tmpSandbox, 'outside-keep');
        const sentinel    = path.join(outsideDir, 'must-survive.txt');
        try {
            fs.mkdirSync(resultsRoot, { recursive: true });
            fs.mkdirSync(outsideDir, { recursive: true });
            fs.writeFileSync(sentinel, 'preserve-me');

            // Case A: bucket itself is a symlink pointing outside resultsRoot
            fs.symlinkSync(outsideDir, path.join(resultsRoot, 'linked-bucket'));
            expect(() => resolveSafeResultsDir(resultsRoot, 'linked-bucket', 'big-data')).toThrow(/symbolic link|out-of-root/i);
            await expect(prepareSafeResultsDir(resultsRoot, 'linked-bucket', 'big-data')).rejects.toThrow(/symbolic link|out-of-root/i);

            // Case B: suite subdirectory is a symlink pointing outside resultsRoot
            fs.mkdirSync(path.join(resultsRoot, 'real-bucket'), { recursive: true });
            fs.symlinkSync(outsideDir, path.join(resultsRoot, 'real-bucket', 'big-data'));
            expect(() => resolveSafeResultsDir(resultsRoot, 'real-bucket', 'big-data')).toThrow(/symbolic link|out-of-root/i);
            await expect(prepareSafeResultsDir(resultsRoot, 'real-bucket', 'big-data')).rejects.toThrow(/symbolic link|out-of-root/i);

            expect(fs.existsSync(sentinel)).toBe(true);
        } finally {
            fs.rmSync(tmpSandbox, { recursive: true, force: true });
        }
    });

    test('RA-3: setup enforces Node >= 24, preserves prior dist/production provenance on failed rebuild, and aligns REPRODUCIBILITY browsers', async () => {
        expect(() => assertSupportedNodeVersion('20.11.0')).toThrow(/Node\.js >= 24\.0\.0/);
        expect(() => assertSupportedNodeVersion('24.0.0')).not.toThrow();

        const guideText = fs.readFileSync(path.resolve(process.cwd(), 'REPRODUCIBILITY.md'), 'utf8');
        expect(guideText).toContain('npx playwright install\n');

        const tmpRoot      = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-bench-setup-'));
        const fakeSource   = path.join(tmpRoot, 'neo-source');
        const fakeApp      = path.join(tmpRoot, 'app');
        const targetNeoDir = path.join(fakeApp, 'node_modules', 'neo.mjs');

        try {
            fs.mkdirSync(path.join(fakeSource, 'src', 'worker'), { recursive: true });
            fs.writeFileSync(path.join(fakeSource, 'src', 'Neo.mjs'), '// overlay Neo.mjs\n');
            fs.writeFileSync(path.join(fakeSource, 'src', 'worker', 'Manager.mjs'), '// overlay worker Manager\n');
            fs.writeFileSync(path.join(fakeSource, 'package.json'), JSON.stringify({ name: 'neo.mjs', version: '14.0.0' }));

            // 1. Clean published build writes npm-package provenance to dist/production
            fs.mkdirSync(path.join(targetNeoDir, 'src', 'worker'), { recursive: true });
            fs.writeFileSync(path.join(targetNeoDir, 'src', 'worker', 'Manager.mjs'), '// published npm worker Manager\n');
            fs.writeFileSync(path.join(targetNeoDir, 'package.json'), JSON.stringify({ name: 'neo.mjs', version: '14.0.0' }));
            fs.mkdirSync(path.join(fakeApp, 'dist', 'production'), { recursive: true });

            const initialPubProv = buildNeoApp(fakeApp, {
                enginePath : null,
                buildRunner: () => {}
            });
            expect(initialPubProv.source).toBe('npm-package');

            // 2. Failed overlay rebuild must NOT stamp existing dist/production with the unbuilt overlay source
            expect(() => buildNeoApp(fakeApp, {
                enginePath : fakeSource,
                buildRunner: () => {
                    throw new Error('simulated build-all failure');
                }
            })).toThrow(/simulated build-all failure/);

            const prodProvAfterFailedBuild = JSON.parse(
                fs.readFileSync(path.join(fakeApp, 'dist', 'production', PROVENANCE_REL_PATH), 'utf8')
            );
            expect(prodProvAfterFailedBuild.source).toBe('npm-package');
            expect(prodProvAfterFailedBuild.overlaid).toBe(false);

            // 3. Successful overlay rebuild updates dist/production provenance to local-overlay
            const overlaidProv = buildNeoApp(fakeApp, {
                enginePath : fakeSource,
                buildRunner: () => {}
            });
            expect(overlaidProv.source).toBe('local-overlay');
            expect(overlaidProv.overlaid).toBe(true);
            expect(fs.existsSync(path.join(targetNeoDir, OVERLAY_MARKER_FILE))).toBe(true);

            // 4. Switching back to published setup removes the overlaid node_modules/neo.mjs tree before npm install
            const removed = prepareNeoAppForPublishedInstall(fakeApp);
            expect(removed).toBe(true);
            expect(fs.existsSync(targetNeoDir)).toBe(false);

            // 5. Fresh npm install + build writes clean published provenance
            fs.mkdirSync(path.join(targetNeoDir, 'src', 'worker'), { recursive: true });
            fs.writeFileSync(path.join(targetNeoDir, 'src', 'worker', 'Manager.mjs'), '// published npm worker Manager\n');
            fs.writeFileSync(path.join(targetNeoDir, 'package.json'), JSON.stringify({ name: 'neo.mjs', version: '14.0.0' }));
            const publishedProv = buildNeoApp(fakeApp, {
                enginePath : null,
                buildRunner: () => {}
            });
            expect(publishedProv.source).toBe('npm-package');
            expect(publishedProv.overlaid).toBe(false);
            expect(publishedProv.workerManagerSha256).not.toBe(overlaidProv.workerManagerSha256);

            // 6. Interrupted overlay (failure mid-copy AFTER modifying src/ files) already wrote .neo-engine-overlay.json
            // BEFORE modifying files, so same-version published restore purges the dirty tree instead of mislabeling it npm-package
            let copiedSrc = false;
            expect(() => overlayLocalEngine(fakeSource, fakeApp, {
                copyImpl: (src, dst, opts) => {
                    if (!copiedSrc) {
                        copiedSrc = true;
                        fs.cpSync(src, dst, opts);
                        return;
                    }
                    throw new Error('simulated mid-overlay interruption after src/ modified');
                }
            })).toThrow(/simulated mid-overlay interruption/);

            // Verify src/ was already modified to local source AND marker is already present with status: 'in-progress'
            expect(fs.readFileSync(path.join(targetNeoDir, 'src', 'worker', 'Manager.mjs'), 'utf8')).toContain('overlay worker Manager');
            expect(fs.existsSync(path.join(targetNeoDir, OVERLAY_MARKER_FILE))).toBe(true);
            expect(JSON.parse(fs.readFileSync(path.join(targetNeoDir, OVERLAY_MARKER_FILE), 'utf8')).status).toBe('in-progress');
            expect(writeEngineProvenance(fakeApp).source).toBe('local-overlay');

            // Next published setup purges the interrupted overlay so npm restores clean published files
            expect(prepareNeoAppForPublishedInstall(fakeApp)).toBe(true);
            expect(fs.existsSync(targetNeoDir)).toBe(false);
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });
});

test.describe('Hop trace contracts (#27)', () => {
    test('the trace replays the hop tables and scroll maths of the measured scroll scenarios', async () => {
        const measured = fs.readFileSync(path.resolve(process.cwd(), 'tests/neo-big-data.spec.mjs'), 'utf8');
        const table    = name => measured.match(new RegExp(`const ${name} = \\[([\\s\\S]*?)\\];`))[1];

        const vSteps = table('vSteps').split(',').map(Number);
        const hSteps = [...table('hSteps').matchAll(/colNum: (\d+),\s+field: '([^']+)'/g)].map(([, colNum, field]) => ({colNum: Number(colNum), field}));
        const dSteps = [...table('dSteps').matchAll(/rowId: (\d+),\s+colNum: (\d+),\s+field: '([^']+)'/g)]
            .map(([, rowId, colNum, field]) => ({rowId: Number(rowId), colNum: Number(colNum), field}));

        const {hops: vertical}   = scrollScenarios['scroll-vertical-100k'],
              {hops: horizontal} = scrollScenarios['scroll-horizontal-200-cols'],
              {hops: diagonal}   = scrollScenarios['scroll-diagonal-2d'];

        expect(vertical.map(hop => hop.rowId)).toEqual(vSteps);
        expect(horizontal.map(({colNum, field}) => ({colNum, field}))).toEqual(hSteps);
        expect(diagonal.map(({rowId, colNum, field}) => ({rowId, colNum, field}))).toEqual(dSteps);
        expect([vertical, horizontal, diagonal].map(hops => hops.length)).toEqual([8, 8, 8]);

        // The scroll offset of a column is the one formula both specs use
        const columnFormula = '760 + (colNum - 7) * 100';
        expect(measured).toContain(columnFormula);
        expect(runHopTraceChainInBrowser.toString()).toContain(columnFormula);
    });

    // A frame owns what runs between its first callback and the last microtask after one; everything else belongs to the next frame
    const frames = [{at: -3, end: 0.1}, {at: 16.5, end: 17}, {at: 27, end: 33.5}, {at: 43.7, end: 44}];

    // One inline vertical hop of the grid view with its whole chain: issue 0, scroll event in frame 1, reply queued at 21.9, earliest rAF at 27
    const gridHop = () => ({
        scenario  : {name: 'scroll-vertical-100k', axis: 'vertical', hops: scrollScenarios['scroll-vertical-100k'].hops},
        hopIndex  : 0,
        settleMs  : 250,
        clock     : {offsetMs: 0, uncertaintyMs: 0.1},
        grid      : {viewId: 'view'},
        chain     : {
            issuedAt: [0], checkedAt: [28.1], landedAt: [33], frames, probe: {tvsMs: 33}, hidden: [false, false],
            records : [
                {k: 'scroll', t: 10, tid: 'view'},
                {k: 'toApp', t0: 10.2, t1: 10.5, type: 'scroll'},
                {k: 'send', t0: 10.3, t1: 10.5, action: 'domEvent', id: 'm1'},
                {k: 'recv', t: 21.9, action: 'updateVdom', id: 'a1'},
                {k: 'queue', t: 21.9, replyId: 'a1'},
                {k: 'rafReq', t: 21.9, hidden: false},
                {k: 'render', t0: 27, t1: 28, viaRaf: true},
                {k: 'apply', t0: 27, t1: 28, replyId: 'a1', deltas: 539}
            ]
        },
        appRecords: [
            {k: 'domEvent', t0: 10.6, t1: 18.2, id: 'm1', eventName: 'scroll'},
            {k: 'sync', id: 'view', t0: 11, t1: 18, tUpdate: 18, via: 'inline'},
            {k: 'exec', id: 'view', cn: 'Neo.grid.View', t0: 18.1, t1: 40},
            {k: 'payload', id: 'view', t0: 19.5, t1: 19.8},
            {k: 'batch', seq: 1, t0: 19.8, t1: 21, roots: ['view'], deltas: 539},
            {k: 'post', t0: 21, t1: 21.5, msgId: 'a1', batch: 1, deltas: 539, tAck: 33.4}
        ]
    });

    // The grid header's own flight: applied in the grid's render, after the grid's apply and before the landing check
    const withHeaderFlight = hop => {
        hop.appRecords.push(
            {k: 'exec', id: 'header', cn: 'Neo.grid.header.Toolbar', t0: 21.6, t1: 40},
            {k: 'payload', id: 'header', t0: 21.7, t1: 21.8},
            {k: 'batch', seq: 2, t0: 21.8, t1: 22.2, roots: ['header'], deltas: 4},
            {k: 'post', t0: 22.2, t1: 22.4, msgId: 'a2', batch: 2, deltas: 4, tAck: 33.3}
        );
        hop.chain.checkedAt = [28.5];
        hop.chain.records.find(record => record.k === 'render').t1 = 28.4;
        hop.chain.records.push(
            {k: 'recv', t: 22.6, action: 'updateVdom', id: 'a2'},
            {k: 'apply', t0: 28, t1: 28.4, replyId: 'a2', deltas: 4}
        );

        return hop
    };

    const stageOf = (trace, key) => trace.stages.find(stage => stage.key === key);

    test('a hop is cut into stages by causal stamps, and each stamp is attributed to an animation frame', async () => {
        expect([frameOf(frames, 0), frameOf(frames, 10), frameOf(frames, 17), frameOf(frames, 30), frameOf(frames, 50)]).toEqual([0, 1, 1, 2, null]);
        expect(frameOf(frames, 17, false)).toBe(2);
        expect(estimateClockOffset([{rtt: 0.4, offset: 1}, {rtt: 0.01, offset: 0.5}])).toMatchObject({offsetMs: 0.5, uncertaintyMs: 0.1, samples: 2});
        expect(estimateClockOffset([])).toBeNull();

        const trace = buildHopTrace(gridHop());

        expect(trace).toMatchObject({complete: true, incomplete: []});
        expect(trace.stages.map(stage => [stage.key, stage.durationMs, stage.frame])).toEqual([
            ['scrollEvent', 10, 1], ['mainHandle', 0.2, 1], ['postToApp', 0.3, 1], ['toApp', 0.1, 1], ['appDispatch', 0.4, 1],
            ['windowCompute', 7.1, 2], ['collectionYield', 1.4, 2], ['collect', 0.3, 2], ['diff', 1.2, 2], ['postToMain', 0.5, 2],
            ['toMain', 0.4, 2], ['rafWait', 5.1, 2], ['apply', 1, 2], ['observerWait', 0.1, 2], ['landingCheck', 4.9, 2]
        ]);
        expect(trace.stages.reduce((sum, stage) => sum + stage.durationMs, 0)).toBeCloseTo(trace.hopTvsMs, 1);
        expect(trace.frameFloor).toMatchObject({scrollEventFrame: 'F+1', earliestApplyFrame: 'F+2', appliedFrame: 'F+2', replyBeforeEarliestRaf: true, appliedInEarliestFrame: true});
        expect(trace.frameFloor.replyMarginMs).toBeCloseTo(5.1, 1);
        expect(trace.counts).toMatchObject({scrollEvents: 1, syncBodiesCalls: 1, syncBodiesInline: 1, flights: 1, deltaApplies: 1});
        expect(trace.flights).toMatchObject([{msgId: 'a1', component: 'Neo.grid.View', appliedFrame: 2, landing: true, phase: 'hop'}]);
    });

    test('a later apply of another component never becomes the landing: the grid view\'s own flight stays it', async () => {
        const trace = buildHopTrace(withHeaderFlight(gridHop()));

        expect(trace.flights.map(flight => [flight.component, flight.landing])).toEqual([['Neo.grid.View', true], ['Neo.grid.header.Toolbar', false]]);
        expect(stageOf(trace, 'apply')).toMatchObject({start: 27, end: 28, durationMs: 1});
        expect(trace.frameFloor.appliedFrame).toBe('F+2');
        expect(trace).toMatchObject({complete: true, incomplete: []});
    });

    test('a hop without an applied flight of the grid view is incomplete, whatever else applied', async () => {
        // Only the header's flight reached the main thread before the landing check
        const headerOnly = withHeaderFlight(gridHop());

        headerOnly.chain.records = headerOnly.chain.records.filter(record => !(record.k === 'apply' && record.replyId === 'a1'));

        // Without the grid's view id no apply can be tied to the grid
        const unknownGrid = {...gridHop(), grid: null};

        for (const hop of [headerOnly, unknownGrid]) {
            const trace = buildHopTrace(hop);

            expect(trace.flights.map(flight => flight.landing)).not.toContain(true);
            expect(trace.stages.filter(stage => stage.observed).map(stage => stage.key)).toEqual(['observerWait', 'landingCheck']);
            expect(trace.frameFloor.appliedFrame).toBe('?');
            expect(trace.complete).toBe(false);
            expect(trace.incomplete).toEqual([expect.stringContaining('no correlated grid landing')])
        }
    });

    test('a hop without main and App records is incomplete: the harness\'s own stamps are not a trace', async () => {
        const hop = gridHop();

        hop.chain.records = [];
        hop.appRecords    = [];

        const trace = buildHopTrace(hop);

        expect(trace.flights).toEqual([]);
        expect(trace.stages.filter(stage => stage.observed).map(stage => stage.key)).toEqual(['observerWait', 'landingCheck']);
        expect(trace.complete).toBe(false);
        expect(trace.incomplete).toEqual([expect.stringContaining('no correlated grid landing')])
    });

    test('a stage without an end stamp is unobserved, and its interval is charged to no stage', async () => {
        const hop = gridHop();

        // The scroll event the hop's message came from was never recorded
        hop.chain.records = hop.chain.records.filter(record => record.k !== 'scroll');

        const trace = buildHopTrace(hop);

        expect(stageOf(trace, 'mainHandle')).toMatchObject({observed: true, start: null, end: 10.2, durationMs: null});
        expect(stageOf(trace, 'scrollEvent')).toMatchObject({observed: false, start: 0, end: null, durationMs: null, frame: null});
        expect(stageOf(trace, 'postToApp')).toMatchObject({observed: true, start: 10.2, durationMs: 0.3});
        // The table lost the 10.2 ms of the two stages; it did not move them
        expect(trace.stages.reduce((sum, stage) => sum + (stage.durationMs ?? 0), 0)).toBeCloseTo(33 - 10.2, 1);
        expect(trace.complete).toBe(false);
        expect(trace.incomplete).toEqual([expect.stringContaining('"scrollEvent"')])
    });

    test('opt-in diagnostic specs are collected only through their dedicated commands', async () => {
        test.skip(
            process.env.NEO_TRACE === '1' || process.env.NEO_FIRST_READABLE === '1' || process.env.NEO_BIG_DATA_HEAP === '1',
            'Opt-in diagnostic flags are active: config collects the opted-in spec by design'
        );

        const {scripts} = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url))),
              specs     = fs.readdirSync(new URL('./', import.meta.url)).filter(name => name.endsWith('.spec.mjs')),
              ignored   = file => [playwrightConfig.testIgnore ?? []].flat().some(pattern => pattern.test(file));

        // `npx playwright test` and `npm run test:all` leave opt-in diagnostics inactive and every other spec collected
        expect(specs.filter(ignored).sort()).toEqual([
            'big-data-heap.spec.mjs',
            'narrow-screen-first-readable-row.spec.mjs',
            'neo-big-data-trace.spec.mjs'
        ]);
        expect(scripts['benchmark:trace:neo-scroll']).toContain('NEO_TRACE=1 ');
        expect(scripts['benchmark:trace:neo-scroll']).toContain('tests/neo-big-data-trace.spec.mjs');
        expect(scripts['benchmark:first-readable:narrow']).toContain('run-first-readable-narrow.mjs');
        expect(scripts['test:first-readable-helpers']).toContain('scripts/test-first-readable-row-helpers.mjs');
        expect(scripts['test:big-data-heap']).toContain('scripts/run-big-data-heap.mjs');
        expect(scripts['test:big-data-heap-contracts']).toContain('tests/big-data-heap-contracts.spec.mjs');
        expect(ignored('tests/utils/shared-floor.test.mjs')).toBe(true);

        // Default scroll benchmarks collect no screenshots or screencast capture
        for (const specFile of ['tests/neo-big-data.spec.mjs', 'tests/react-big-data.spec.mjs']) {
            const src = fs.readFileSync(path.resolve(process.cwd(), specFile), 'utf8');
            expect(src).not.toMatch(/startScreencast|captureScreenshot|\.screenshot\(/);
        }

        // First-readable verdict discipline refuses to award a winner on overlap, skip, missing attempt, or unsupported metric
        const validA = {supported: true, readable: true, skippedFrame: false, firstReadableFrameMs: 250, fcpMs: 120, firstDomRowMs: 230, uncertaintyIntervalMs: {lowerMs: 230, upperMs: 255}};
        const overlapB = {supported: true, readable: true, skippedFrame: false, firstReadableFrameMs: 260, fcpMs: 130, firstDomRowMs: 240, uncertaintyIntervalMs: {lowerMs: 240, upperMs: 265}};
        const fastB = {supported: true, readable: true, skippedFrame: false, firstReadableFrameMs: 150, fcpMs: 90, firstDomRowMs: 130, uncertaintyIntervalMs: {lowerMs: 130, upperMs: 155}};
        expect(evaluateArmComparisonVerdict([validA], [overlapB]).verdict).toBe('inconclusive');
        expect(evaluateArmComparisonVerdict([{...validA, skippedFrame: true}], [{...overlapB, uncertaintyIntervalMs: {lowerMs: 400, upperMs: 420}}]).verdict).toBe('inconclusive');
        const incompleteVerdict = evaluateArmComparisonVerdict([validA, validA], [fastB], 'neo', 'react', {plannedAttemptsPerArm: 2});
        expect(incompleteVerdict.verdict).toBe('inconclusive');
        expect(incompleteVerdict.winner).toBeNull();
        expect(incompleteVerdict.reasons).toContain('missing-attempts:react');
        expect(validateProductionBuild('neo', {pathname: '/apps/bigdata/', neoEnvironment: 'development', appWorkerUrl: '/src/worker/App.mjs', engineProvenance: null}).valid).toBe(false);
        expect(validateProductionBuild('react', {scripts: ['/@vite/client', '/src/main.jsx'], workerUrl: '/src/data.worker.js'}).valid).toBe(false);
    });

    test('NEO_BENCHMARK_PORT moves the Neo dev server and every base URL off 8080 (#32)', async () => {
        const previous = process.env.NEO_BENCHMARK_PORT;
        process.env.NEO_BENCHMARK_PORT = '8091';

        try {
            const {default: config, neoPort} = await import('../playwright.config.mjs?port=8091'),
                  neo = [config.webServer].flat().find(server => server.command.includes('server-start:headless'));

            expect(neoPort).toBe(8091);
            expect(neo.url).toBe('http://localhost:8091');
            expect(neo.command).toMatch(/run server-start:headless -- --port 8091$/);
            expect([config.use, ...config.projects.map(project => project.use)].map(use => use?.baseURL).filter(url => url?.includes(':8080'))).toEqual([]);
        } finally {
            if (previous === undefined) delete process.env.NEO_BENCHMARK_PORT;
            else process.env.NEO_BENCHMARK_PORT = previous;
        }
    });

    test('a set but invalid NEO_BENCHMARK_PORT stops the run instead of falling back to 8080 (#32)', async () => {
        const {resolveNeoPort} = await import('../playwright.config.mjs');

        expect([resolveNeoPort(undefined), resolveNeoPort(''), resolveNeoPort('8091'), resolveNeoPort('65535')]).toEqual([8080, 8080, 8091, 65535]);

        for (const value of ['0', '-1', '8091.5', '65536', '80a91', ' ']) {
            expect(() => resolveNeoPort(value), value).toThrow('NEO_BENCHMARK_PORT must be an integer from 1 to 65535');
        }
    });
});
