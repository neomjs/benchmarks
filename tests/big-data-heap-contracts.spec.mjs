import {test, expect, chromium} from '@playwright/test';
import fs from 'node:fs'; import http from 'node:http'; import os from 'node:os'; import path from 'node:path';
import {buildHeapRunPlan, runWithPartialReport, verifyBuiltNeoVersion, writeHeapReport} from '../scripts/run-big-data-heap.mjs';
import {aggregateIsolateHeapObservations, buildPairedComparison, sampleContextJsHeap, summarizeHeapPass, verifyCheckpointScalars} from './utils/cdp-heap-helpers.mjs';

test.use({headless: true});
const mib = n => Math.round(n * 1024 * 1024);

async function startFixtureServer(routes) {
    const server = http.createServer((req, res) => { const e = routes[req.url] || routes['/']; res.writeHead(200, {'content-type': e.type}); res.end(e.body); });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    return {server, origin: `http://127.0.0.1:${server.address().port}`};
}

test.describe('Big Data multi-isolate heap contracts', () => {
    test('live Chromium observer deduplicates two pages, isolates context, tracks worker release, and truly detaches every CDP session', async () => {
        const {server, origin} = await startFixtureServer({
            '/dedicated.js': {type: 'application/javascript', body: `let data = Array.from({length: 180000}, (_, i) => ({id: i, s: 'row-' + i})); self.onmessage = e => { if (e.data === 'release') data = null; self.postMessage(data ? data.length : 0); };`},
            '/shared.js': {type: 'application/javascript', body: `const shared = new Array(8000).fill(3); self.onconnect = e => { const p = e.ports[0]; p.onmessage = () => p.postMessage(shared.length); p.postMessage(shared.length); };`},
            '/': {type: 'text/html', body: `<!doctype html><script>window.dw = new Worker('/dedicated.js'); window.dwReady = new Promise(r => { dw.onmessage = e => r(e.data); dw.postMessage('ping'); }); window.sw = new SharedWorker('/shared.js'); window.swReady = new Promise(r => { sw.port.onmessage = e => r(e.data); sw.port.start(); });</script>`},
            '/second': {type: 'text/html', body: `<!doctype html><script>window.sw = new SharedWorker('/shared.js'); window.swReady = new Promise(r => { sw.port.onmessage = e => r(e.data); sw.port.start(); });</script>`}
        });
        const browser = await chromium.launch({headless: true}), observedCtx = await browser.newContext(), siblingCtx = await browser.newContext();
        let openBrowserCdp = 0, openPageCdp = 0, lastBrowserCdp = null;
        const origBrowserCdp = browser.newBrowserCDPSession.bind(browser), origPageCdp = observedCtx.newCDPSession.bind(observedCtx);
        browser.newBrowserCDPSession = async () => { const s = await origBrowserCdp(); openBrowserCdp++; lastBrowserCdp = s; const d = s.detach.bind(s); s.detach = async () => { openBrowserCdp--; return d(); }; return s; };
        observedCtx.newCDPSession = async p => { const s = await origPageCdp(p); openPageCdp++; const d = s.detach.bind(s); s.detach = async () => { openPageCdp--; return d(); }; return s; };

        try {
            const sib = await siblingCtx.newPage(); await sib.goto(`${origin}/`); await sib.evaluate(() => Promise.all([window.dwReady, window.swReady]));
            const page1 = await observedCtx.newPage(); await page1.goto(`${origin}/`);
            expect(await page1.evaluate(() => Promise.all([window.dwReady, window.swReady]))).toEqual([180000, 8000]);
            const [page2] = await Promise.all([observedCtx.waitForEvent('page'), page1.evaluate(() => window.open('/second'))]);
            await page2.waitForLoadState('domcontentloaded'); expect(await page2.evaluate(() => window.swReady)).toBe(8000);

            const labeledPages = [{role: 'page-master', page: page1}, {role: 'page-detail', page: page2}];
            const expectedTopology = {minPages: 2, minSharedWorkers: 1, requireSharedAppWorker: false};
            const s1 = await sampleContextJsHeap({browser, expectedOrigin: origin, expectedTopology, forceGc: true, labeledPages, phase: 'allocated'});
            expect(s1.complete, JSON.stringify(s1.incompleteReasons)).toBe(true);
            expect(s1.diagnostics).toMatchObject({pagesShareIsolate: true, distinctIsolateCount: 3});
            expect(s1.workersUsedBytes).toBeGreaterThan(s1.pageOnlyUsedBytes);
            expect(s1.deduplicatedUsedBytes).toBeLessThan(s1.diagnostics.naivePageSumDiagnosticOnlyBytes + s1.workersUsedBytes);

            // Real detach proof: removing Target.detachFromTarget, browserCdp.detach(), session.detach(), or browserCdp.off() fails here
            expect([openBrowserCdp, openPageCdp, lastBrowserCdp.listenerCount('Target.receivedMessageFromTarget')]).toEqual([0, 0, 0]);
            const probe = await origBrowserCdp();
            const swTarget = (await probe.send('Target.getTargets')).targetInfos.find(t => t.type === 'shared_worker' && t.url.startsWith(origin) && t.browserContextId === s1.browserContextId);
            expect(swTarget?.attached).toBe(false);

            await page1.evaluate(() => new Promise(r => { window.dw.onmessage = e => r(e.data); window.dw.postMessage('release'); }));
            const s2 = await sampleContextJsHeap({browser, expectedOrigin: origin, expectedTopology, forceGc: true, labeledPages, phase: 'released'});
            expect(s2.complete && s2.workersUsedBytes < s1.workersUsedBytes).toBe(true);

            await page2.close(); await page1.close();
            await expect.poll(async () => (await probe.send('Target.getTargets')).targetInfos.some(t => t.targetId === swTarget.targetId), {timeout: 5000}).toBe(false);
            await probe.detach();
        } finally { await siblingCtx.close().catch(() => {}); await observedCtx.close().catch(() => {}); await browser.close().catch(() => {}); server.close(); }
    });

    test('dropped App worker mid-poll or at checkpoint marks pass and paired comparison inconclusive (never complete)', async () => {
        const {server, origin} = await startFixtureServer({
            '/appworker.js': {type: 'application/javascript', body: 'self.onmessage = () => self.postMessage("ok");'},
            '/dataworker.js': {type: 'application/javascript', body: 'self.onmessage = () => self.postMessage("ok");'},
            '/': {type: 'text/html', body: `<!doctype html><script>window.appW = new Worker('/appworker.js'); window.dataW = new Worker('/dataworker.js'); window.ready = Promise.all([new Promise(r => { appW.onmessage = () => r(1); appW.postMessage(1); }), new Promise(r => { dataW.onmessage = () => r(1); dataW.postMessage(1); })]);</script>`}
        });
        const browser = await chromium.launch({headless: true}), ctx = await browser.newContext();
        try {
            const page = await ctx.newPage(); await page.goto(`${origin}/`); await page.evaluate(() => window.ready);
            const cdpCtx = {browser, expectedOrigin: origin, expectedTopology: {minPages: 1, expectedRoles: ['page', 'dedicated-app-worker', 'dedicated-data-worker'], forbiddenRoles: []}, labeledPages: [{role: 'page', page}], forceGc: false};
            const validPoll = await sampleContextJsHeap({...cdpCtx, phase: 'settled-100k'});
            expect(validPoll.complete).toBe(true);

            await page.evaluate(() => window.appW.terminate());
            await expect.poll(async () => (await sampleContextJsHeap({...cdpCtx, phase: 'settled-100k'})).complete, {timeout: 5000}).toBe(false);
            const lost1 = await sampleContextJsHeap({...cdpCtx, phase: 'settled-100k'}), lost2 = await sampleContextJsHeap({...cdpCtx, phase: 'settled-100k'});
            expect(lost1.incompleteReasons).toContain('missing-expected-role:dedicated-app-worker');
            expect(lost1.deduplicatedUsedBytes).toBeNull();

            const ver = {expectedRows: 100000, expectedCols: 200, mounted: true, ariaRowCount: 100001, ariaColCount: 200, heldRowCount: 100000, heldColCount: 200, visibleRowMatch: true, requireLazyTail: true, tailIsRecord: false};
            expect(summarizeHeapPass({passType: 'unforced', samples: [validPoll, lost1, lost2], checkpoints: [{checkpointId: 'cycle1-large-100k-200', mounted: true, dataOwner: 'grid-owned-store', rawSample: validPoll, verification: ver}]})).toMatchObject({status: 'inconclusive', maxObservedAllIsolates: null, sampleCounts: {lostSamples: 2}});
            expect(summarizeHeapPass({passType: 'unforced', samples: [lost1, lost2], checkpoints: []})).toMatchObject({status: 'inconclusive', inconclusiveReasons: expect.arrayContaining(['no-valid-samples'])});

            const cpLost = summarizeHeapPass({passType: 'forced-gc', samples: [lost1], checkpoints: [{checkpointId: 'cycle1-large-100k-200', mounted: true, dataOwner: 'grid-owned-store', rawSample: lost1, verification: ver}]});
            expect(cpLost.checkpoints['cycle1-large-100k-200'].allIsolatesUsedBytes).toBeNull();
            const cmp = buildPairedComparison(cpLost, {status: 'complete', checkpoints: {'cycle1-large-100k-200': {status: 'complete', allIsolatesUsedBytes: mib(115), allIsolatesUsedMiB: 115, pageOnlyUsedBytes: mib(112), pageOnlyUsedMiB: 112, workersUsedMiB: 3}}});
            expect(cmp).toMatchObject({status: 'inconclusive', byCheckpoint: {'cycle1-large-100k-200': {allIsolates: {lowerArm: null}}}});
        } finally { await ctx.close().catch(() => {}); await browser.close().catch(() => {}); server.close(); }
    });

    test('catches duplicate targets, unexpected VDom worker, mixed-phase boundary, wrong row count, hydrated Turbo tail, and page-only reversal', async () => {
        const topo = {minPages: 1, expectedRoles: ['page', 'dedicated-app-worker', 'dedicated-data-worker'], forbiddenRoles: ['dedicated-vdom-worker']};
        const obs = (id, iso, role, type, u) => ({error: null, isolateId: iso, role, targetId: id, targetType: type, totalSizeBytes: mib(u + 5), usedSizeBytes: mib(u)});
        const base = [obs('p1', 'i-p', 'page', 'page', 3), obs('w1', 'i-a', 'dedicated-app-worker', 'worker', 595), obs('w2', 'i-d', 'dedicated-data-worker', 'worker', 12)];
        expect(aggregateIsolateHeapObservations({expectedTopology: topo, rawObservations: [...base, obs('w1', 'i-a', 'dedicated-app-worker', 'worker', 595)]}).incompleteReasons).toContain('duplicate-target-id:w1');
        expect(aggregateIsolateHeapObservations({expectedTopology: topo, rawObservations: [...base, obs('w-dup', 'i-a2', 'dedicated-app-worker', 'worker', 595)]}).incompleteReasons).toContain('duplicate-worker-role:dedicated-app-workerx2');
        expect(aggregateIsolateHeapObservations({expectedTopology: topo, rawObservations: [...base, obs('w-v', 'i-v', 'dedicated-vdom-worker', 'worker', 10)]}).incompleteReasons).toContain('unexpected-role:dedicated-vdom-worker');

        const mk = (p, a, span, t) => ({...aggregateIsolateHeapObservations({expectedTopology: topo, rawObservations: [obs('p1', 'i-p', 'page', 'page', p), obs('w1', 'i-a', 'dedicated-app-worker', 'worker', a), obs('w2', 'i-d', 'dedicated-data-worker', 'worker', 10)]}), diagnostics: {sampleSpanMs: span}, phase: 'settled-100k', mixedPhase: false, startedAtMs: t});
        const mixed = {complete: false, mixedPhase: true, incompleteReasons: ['mixed-phase-boundary:a->b'], deduplicatedUsedBytes: null, diagnostics: {sampleSpanMs: 150}, startedAtMs: 120};
        const slow = mk(3, 738, 115, 160), fast = mk(3, 600, 20, 210);
        const verOk = {expectedRows: 100000, expectedCols: 200, mounted: true, ariaRowCount: 100001, ariaColCount: 200, heldRowCount: 100000, heldColCount: 200, visibleRowMatch: true, requireLazyTail: true, tailIsRecord: false};
        const neoAgg = summarizeHeapPass({passType: 'unforced', samples: [mixed, slow, fast], checkpoints: [{checkpointId: 'cycle1-large-100k-200', mounted: true, dataOwner: 'grid-owned-store', rawSample: fast, verification: verOk}]});
        expect(neoAgg).toEqual(summarizeHeapPass({passType: 'unforced', samples: [mixed, slow, fast], checkpoints: [{checkpointId: 'cycle1-large-100k-200', mounted: true, dataOwner: 'grid-owned-store', rawSample: fast, verification: verOk}]}));
        expect(neoAgg).toMatchObject({status: 'complete', sampleCounts: {total: 3, valid: 2, mixedPhaseRejected: 1, lostSamples: 0}, maxObservedAllIsolates: {allIsolatesMiB: 751}, maxObservedFilteredAllIsolates: {allIsolatesMiB: 613}});
        const cmp = buildPairedComparison(neoAgg, {status: 'complete', checkpoints: {'cycle1-large-100k-200': {status: 'complete', allIsolatesUsedBytes: mib(115), allIsolatesUsedMiB: 115, pageOnlyUsedBytes: mib(112), pageOnlyUsedMiB: 112, workersUsedMiB: 3}}});
        expect(cmp.byCheckpoint['cycle1-large-100k-200']).toMatchObject({allIsolates: {lowerArm: 'react'}, pageOnly: {lowerArm: 'neo'}, excludingWorkersReversesRanking: true});
        expect(verifyCheckpointScalars({...verOk, ariaRowCount: 1001, heldRowCount: 1000}).reasons).toEqual(expect.arrayContaining(['aria-rowcount-mismatch:expected=100001,actual=1001', 'held-row-count-mismatch:expected=100000,actual=1000']));
        expect(verifyCheckpointScalars({...verOk, tailIsRecord: true}).reasons).toContain('turbo-mode-tail-hydrated:tailIsRecord=true');
    });

    test('thrown run writes partial report with reason, version mismatch stops, and report survives outside test-results/', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-heap-contract-'));
        try {
            const partialFile = path.join(tmp, 'reports', 'big-data-heap', 'partial.json');
            await expect(runWithPartialReport(partialFile, {status: 'running', reason: null, pairs: []}, async r => {
                r.pairs.push({pairIndex: 1, collectedCheckpoints: ['establish-1k-50']}); throw new Error('Simulated crash after establish-1k-50');
            })).rejects.toThrow('Simulated crash after establish-1k-50');
            expect(JSON.parse(fs.readFileSync(partialFile, 'utf8'))).toMatchObject({status: 'inconclusive', reason: 'Simulated crash after establish-1k-50', pairs: [{pairIndex: 1, collectedCheckpoints: ['establish-1k-50']}]});

            const provPath = path.join(tmp, 'engine-provenance.json'), pkgPath = path.join(tmp, 'package.json');
            fs.writeFileSync(provPath, JSON.stringify({version: '14.2.0', source: 'npm-package'}));
            fs.writeFileSync(pkgPath, JSON.stringify({dependencies: {'neo.mjs': '14.3.0'}}));
            expect(() => verifyBuiltNeoVersion(tmp, {bundleProvenancePath: provPath, packageJsonPath: pkgPath})).toThrow(/14\.2\.0.*14\.3\.0/);
            fs.writeFileSync(provPath, JSON.stringify({version: '14.3.0', source: 'npm-package'}));
            expect(verifyBuiltNeoVersion(tmp, {bundleProvenancePath: provPath, packageJsonPath: pkgPath}).version).toBe('14.3.0');

            const plan = buildHeapRunPlan(['--pairs=2', '--first-arm=react'], {}, tmp);
            expect(plan.reportFile).toContain(path.join('reports', 'big-data-heap', 'run-'));
            writeHeapReport(plan.reportFile, {status: 'complete', version: '14.3.0'});
            fs.mkdirSync(path.join(tmp, 'test-results'), {recursive: true}); fs.rmSync(path.join(tmp, 'test-results'), {recursive: true, force: true});
            expect(JSON.parse(fs.readFileSync(plan.reportFile, 'utf8')).status).toBe('complete');
            expect(() => buildHeapRunPlan(['--out-dir=test-results/big-data-heap'], {}, tmp)).toThrow(/test-results\//);
            expect(() => buildHeapRunPlan(['--out-dir=test-results-data/neo'], {}, tmp)).toThrow(/test-results-data\//);
        } finally { fs.rmSync(tmp, {recursive: true, force: true}); }
    });
});
