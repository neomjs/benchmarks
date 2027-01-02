/**
 * @module tests/big-data-heap-contracts.spec
 * @summary Deterministic Chromium and helper contract tests for the Big Data multi-isolate JS heap diagnostic.
 */
import {test, expect, chromium} from '@playwright/test';
import fs                       from 'node:fs';
import http                     from 'node:http';
import os                       from 'node:os';
import path                     from 'node:path';
import {
    buildHeapRunPlan,
    runWithPartialReport,
    verifyBuiltNeoVersion,
    writeHeapReport
} from '../scripts/run-big-data-heap.mjs';
import {
    aggregateBigDataHeapObservations,
    buildPairedComparison,
    evaluateInTargetRole,
    sampleBigDataJsHeap,
    summarizeHeapPass,
    verifyCheckpointScalars
} from './utils/big-data-heap-helpers.mjs';

test.use({headless: true});

/**
 * @summary Converts mebibytes to whole bytes for fixture observations.
 * @param {Number} valueMiB
 * @returns {Number}
 */
function mib(valueMiB) {
    return Math.round(valueMiB * 1024 * 1024);
}

/**
 * @summary Starts a loopback HTTP server serving in-memory route fixtures.
 * @param {Object<String, {type: String, body: String}>} routes
 * @returns {Promise<{server: import('node:http').Server, origin: String}>}
 */
async function startFixtureServer(routes) {
    const server = http.createServer((req, res) => {
        const entry = routes[req.url] || routes['/'];
        res.writeHead(200, {'content-type': entry.type});
        res.end(entry.body);
    });

    await new Promise(resolve => {
        server.listen(0, '127.0.0.1', resolve);
    });

    return {
        server,
        origin: `http://127.0.0.1:${server.address().port}`
    };
}

/**
 * @summary Builds a synthetic raw per-target observation for aggregation unit tests.
 * @param {String} targetId
 * @param {String} isolateId
 * @param {String} role
 * @param {String} targetType
 * @param {Number} usedMiB
 * @returns {Object}
 */
function makeObservation(targetId, isolateId, role, targetType, usedMiB) {
    return {
        error         : null,
        isolateId,
        role,
        targetId,
        targetType,
        totalSizeBytes: mib(usedMiB + 5),
        usedSizeBytes : mib(usedMiB)
    };
}

test.describe('Big Data multi-isolate heap contracts', () => {
    test(
        'live Chromium observer deduplicates two pages, isolates context, tracks worker release, '
        + 'and truly detaches every CDP session',
        async () => {
        const dedicatedWorkerScript = [
            'let data = Array.from({length: 180000}, (_, i) => ({id: i, s: "row-" + i}));',
            'self.onmessage = e => {',
            '    if (e.data === "release") {',
            '        data = null;',
            '    }',
            '    self.postMessage(data ? data.length : 0);',
            '};'
        ].join('\n');

        const sharedWorkerScript = [
            'const shared = new Array(8000).fill(3);',
            'self.onconnect = e => {',
            '    const port = e.ports[0];',
            '    port.onmessage = () => port.postMessage(shared.length);',
            '    port.postMessage(shared.length);',
            '};'
        ].join('\n');

        const mainPageHtml = [
            '<!doctype html>',
            '<script>',
            'window.dw = new Worker("/dedicated.js");',
            'window.dwReady = new Promise(resolve => {',
            '    window.dw.onmessage = e => resolve(e.data);',
            '    window.dw.postMessage("ping");',
            '});',
            'window.sw = new SharedWorker("/shared.js");',
            'window.swReady = new Promise(resolve => {',
            '    window.sw.port.onmessage = e => resolve(e.data);',
            '    window.sw.port.start();',
            '});',
            '</script>'
        ].join('\n');

        const secondPageHtml = [
            '<!doctype html>',
            '<script>',
            'window.sw = new SharedWorker("/shared.js");',
            'window.swReady = new Promise(resolve => {',
            '    window.sw.port.onmessage = e => resolve(e.data);',
            '    window.sw.port.start();',
            '});',
            '</script>'
        ].join('\n');

        const {server, origin} = await startFixtureServer({
            '/dedicated.js': {type: 'application/javascript', body: dedicatedWorkerScript},
            '/shared.js'   : {type: 'application/javascript', body: sharedWorkerScript},
            '/'            : {type: 'text/html', body: mainPageHtml},
            '/second'      : {type: 'text/html', body: secondPageHtml}
        });

        const browser     = await chromium.launch({headless: true});
        const observedCtx = await browser.newContext();
        const siblingCtx  = await browser.newContext();

        let openBrowserCdp = 0;
        let openPageCdp    = 0;
        let lastBrowserCdp = null;

        const origBrowserCdp = browser.newBrowserCDPSession.bind(browser);
        const origPageCdp    = observedCtx.newCDPSession.bind(observedCtx);

        browser.newBrowserCDPSession = async () => {
            const session = await origBrowserCdp();
            openBrowserCdp++;
            lastBrowserCdp = session;

            const origDetach = session.detach.bind(session);
            session.detach = async () => {
                openBrowserCdp--;
                return origDetach();
            };

            return session;
        };

        observedCtx.newCDPSession = async page => {
            const session = await origPageCdp(page);
            openPageCdp++;

            const origDetach = session.detach.bind(session);
            session.detach = async () => {
                openPageCdp--;
                return origDetach();
            };

            return session;
        };

        try {
            const siblingPage = await siblingCtx.newPage();
            await siblingPage.goto(`${origin}/`);
            await siblingPage.evaluate(() => Promise.all([window.dwReady, window.swReady]));

            const page1 = await observedCtx.newPage();
            await page1.goto(`${origin}/`);
            const readyCounts = await page1.evaluate(() => Promise.all([window.dwReady, window.swReady]));
            expect(readyCounts).toEqual([180000, 8000]);

            const [page2] = await Promise.all([
                observedCtx.waitForEvent('page'),
                page1.evaluate(() => window.open('/second'))
            ]);

            await page2.waitForLoadState('domcontentloaded');
            expect(await page2.evaluate(() => window.swReady)).toBe(8000);

            const labeledPages = [
                {role: 'page-master', page: page1},
                {role: 'page-detail', page: page2}
            ];

            const expectedTopology = {
                minPages              : 2,
                minSharedWorkers      : 1,
                requireSharedAppWorker: false
            };

            const s1 = await sampleBigDataJsHeap({
                browser,
                expectedOrigin: origin,
                expectedTopology,
                forceGc       : true,
                labeledPages,
                phase         : 'allocated'
            });

            expect(s1.complete, JSON.stringify(s1.incompleteReasons)).toBe(true);
            expect(s1.diagnostics).toMatchObject({
                pagesShareIsolate   : true,
                distinctIsolateCount: 3
            });
            expect(s1.workersUsedBytes).toBeGreaterThan(s1.pageOnlyUsedBytes);
            expect(s1.deduplicatedUsedBytes).toBeLessThan(
                s1.diagnostics.naivePageSumDiagnosticOnlyBytes + s1.workersUsedBytes
            );

            // Real detach proof: removing Target.detachFromTarget, browserCdp.detach(),
            // session.detach(), or browserCdp.off() fails these assertions.
            const listenerCount = lastBrowserCdp.listenerCount('Target.receivedMessageFromTarget');
            expect([openBrowserCdp, openPageCdp, listenerCount]).toEqual([0, 0, 0]);

            const probe         = await origBrowserCdp();
            const {targetInfos} = await probe.send('Target.getTargets');
            const swTarget      = targetInfos.find(
                target => target.type === 'shared_worker'
                    && target.url.startsWith(origin)
                    && target.browserContextId === s1.browserContextId
            );

            expect(swTarget?.attached).toBe(false);

            await page1.evaluate(() => new Promise(resolve => {
                window.dw.onmessage = e => resolve(e.data);
                window.dw.postMessage('release');
            }));

            const s2 = await sampleBigDataJsHeap({
                browser,
                expectedOrigin: origin,
                expectedTopology,
                forceGc       : true,
                labeledPages,
                phase         : 'released'
            });

            expect(s2.complete && s2.workersUsedBytes < s1.workersUsedBytes).toBe(true);

            await page2.close();
            await page1.close();

            await expect.poll(async () => {
                const {targetInfos: latestTargets} = await probe.send('Target.getTargets');
                return latestTargets.some(target => target.targetId === swTarget.targetId);
            }, {timeout: 5000}).toBe(false);

            await probe.detach();
        } finally {
            await siblingCtx.close().catch(() => {});
            await observedCtx.close().catch(() => {});
            await browser.close().catch(() => {});
            server.close();
        }
    });

    test(
        'dropped App worker mid-poll or at checkpoint marks pass and paired comparison inconclusive (never complete)',
        async () => {
        const workerPageHtml = [
            '<!doctype html>',
            '<script>',
            'window.appW = new Worker("/appworker.js");',
            'window.dataW = new Worker("/dataworker.js");',
            'window.ready = Promise.all([',
            '    new Promise(resolve => {',
            '        window.appW.onmessage = () => resolve(1);',
            '        window.appW.postMessage(1);',
            '    }),',
            '    new Promise(resolve => {',
            '        window.dataW.onmessage = () => resolve(1);',
            '        window.dataW.postMessage(1);',
            '    })',
            ']);',
            '</script>'
        ].join('\n');

        const {server, origin} = await startFixtureServer({
            '/appworker.js' : {type: 'application/javascript', body: 'self.onmessage = () => self.postMessage("ok");'},
            '/dataworker.js': {type: 'application/javascript', body: 'self.onmessage = () => self.postMessage("ok");'},
            '/'             : {type: 'text/html', body: workerPageHtml}
        });

        const browser = await chromium.launch({headless: true});
        const ctx     = await browser.newContext();

        try {
            const page = await ctx.newPage();
            await page.goto(`${origin}/`);
            await page.evaluate(() => window.ready);

            const cdpCtx = {
                browser,
                expectedOrigin  : origin,
                expectedTopology: {
                    minPages      : 1,
                    expectedRoles : ['page', 'dedicated-app-worker', 'dedicated-data-worker'],
                    forbiddenRoles: []
                },
                labeledPages    : [{role: 'page', page}],
                forceGc         : false
            };

            const validPoll = await sampleBigDataJsHeap({...cdpCtx, phase: 'settled-100k'});
            expect(validPoll.complete).toBe(true);

            const workerPath = await evaluateInTargetRole({
                browser,
                expectedOrigin: origin,
                labeledPages  : [{role: 'page', page}],
                role          : 'dedicated-app-worker',
                expression    : 'globalThis.location.pathname'
            });
            expect(workerPath).toBe('/appworker.js');

            await page.evaluate(() => window.appW.terminate());

            await expect.poll(async () => {
                const probe = await sampleBigDataJsHeap({...cdpCtx, phase: 'settled-100k'});
                return probe.complete;
            }, {timeout: 5000}).toBe(false);

            const lost1 = await sampleBigDataJsHeap({...cdpCtx, phase: 'settled-100k'});
            const lost2 = await sampleBigDataJsHeap({...cdpCtx, phase: 'settled-100k'});

            expect(lost1.incompleteReasons).toContain('missing-expected-role:dedicated-app-worker');
            expect(lost1.deduplicatedUsedBytes).toBeNull();

            const ver = {
                expectedRows   : 100000,
                expectedCols   : 200,
                mounted        : true,
                ariaRowCount   : 100001,
                ariaColCount   : 200,
                heldRowCount   : 100000,
                heldColCount   : 200,
                visibleRowMatch: true,
                requireLazyTail: true,
                tailIsRecord   : false
            };

            const midPollLoss = summarizeHeapPass({
                passType   : 'unforced',
                samples    : [validPoll, lost1, lost2],
                checkpoints: [{
                    checkpointId: 'cycle1-large-100k-200',
                    mounted     : true,
                    dataOwner   : 'grid-owned-store',
                    rawSample   : validPoll,
                    verification: ver
                }]
            });

            expect(midPollLoss).toMatchObject({
                status                : 'inconclusive',
                maxObservedAllIsolates: null,
                sampleCounts          : {lostSamples: 2}
            });

            const allLost = summarizeHeapPass({
                passType   : 'unforced',
                samples    : [lost1, lost2],
                checkpoints: []
            });

            expect(allLost).toMatchObject({
                status             : 'inconclusive',
                inconclusiveReasons: expect.arrayContaining(['no-valid-samples'])
            });

            const checkpointLost = summarizeHeapPass({
                passType   : 'forced-gc',
                samples    : [lost1],
                checkpoints: [{
                    checkpointId: 'cycle1-large-100k-200',
                    mounted     : true,
                    dataOwner   : 'grid-owned-store',
                    rawSample   : lost1,
                    verification: ver
                }]
            });

            expect(checkpointLost.checkpoints['cycle1-large-100k-200'].allIsolatesUsedBytes).toBeNull();

            const reactComplete = {
                status     : 'complete',
                checkpoints: {
                    'cycle1-large-100k-200': {
                        status              : 'complete',
                        allIsolatesUsedBytes: mib(115),
                        allIsolatesUsedMiB  : 115,
                        pageOnlyUsedBytes   : mib(112),
                        pageOnlyUsedMiB     : 112,
                        workersUsedMiB      : 3
                    }
                }
            };

            const comparison = buildPairedComparison(checkpointLost, reactComplete);

            expect(comparison).toMatchObject({
                status      : 'inconclusive',
                byCheckpoint: {
                    'cycle1-large-100k-200': {
                        allIsolates: {lowerArm: null}
                    }
                }
            });
        } finally {
            await ctx.close().catch(() => {});
            await browser.close().catch(() => {});
            server.close();
        }
    });

    test(
        'catches duplicate targets, unexpected VDom worker, mixed-phase boundary, wrong row count, '
        + 'hydrated Turbo tail, and page-only reversal',
        async () => {
        const expectedTopology = {
            minPages      : 1,
            expectedRoles : ['page', 'dedicated-app-worker', 'dedicated-data-worker'],
            forbiddenRoles: ['dedicated-vdom-worker']
        };

        const baseObservations = [
            makeObservation('p1', 'i-p', 'page', 'page', 3),
            makeObservation('w1', 'i-a', 'dedicated-app-worker', 'worker', 595),
            makeObservation('w2', 'i-d', 'dedicated-data-worker', 'worker', 12)
        ];

        const dupTarget = aggregateBigDataHeapObservations({
            expectedTopology,
            rawObservations: [
                ...baseObservations,
                makeObservation('w1', 'i-a', 'dedicated-app-worker', 'worker', 595)
            ]
        });

        expect(dupTarget.incompleteReasons).toContain('duplicate-target-id:w1');

        const dupWorker = aggregateBigDataHeapObservations({
            expectedTopology,
            rawObservations: [
                ...baseObservations,
                makeObservation('w-dup', 'i-a2', 'dedicated-app-worker', 'worker', 595)
            ]
        });

        expect(dupWorker.incompleteReasons).toContain('duplicate-worker-role:dedicated-app-workerx2');

        const forbiddenWorker = aggregateBigDataHeapObservations({
            expectedTopology,
            rawObservations: [
                ...baseObservations,
                makeObservation('w-v', 'i-v', 'dedicated-vdom-worker', 'worker', 10)
            ]
        });

        expect(forbiddenWorker.incompleteReasons).toContain('unexpected-role:dedicated-vdom-worker');

        const makeSample = (pageMiB, appMiB, spanMs, startedAtMs) => {
            const aggregated = aggregateBigDataHeapObservations({
                expectedTopology,
                rawObservations: [
                    makeObservation('p1', 'i-p', 'page', 'page', pageMiB),
                    makeObservation('w1', 'i-a', 'dedicated-app-worker', 'worker', appMiB),
                    makeObservation('w2', 'i-d', 'dedicated-data-worker', 'worker', 10)
                ]
            });

            return {
                ...aggregated,
                diagnostics: {
                    ...aggregated.diagnostics,
                    sampleSpanMs: spanMs
                },
                phase     : 'settled-100k',
                mixedPhase: false,
                startedAtMs
            };
        };

        const mixed = {
            complete             : false,
            mixedPhase           : true,
            incompleteReasons    : ['mixed-phase-boundary:a->b'],
            deduplicatedUsedBytes: null,
            diagnostics          : {sampleSpanMs: 150},
            startedAtMs          : 120
        };

        const slow = makeSample(3, 738, 115, 160);
        const fast = makeSample(3, 600, 20, 210);

        const verOk = {
            expectedRows   : 100000,
            expectedCols   : 200,
            mounted        : true,
            ariaRowCount   : 100001,
            ariaColCount   : 200,
            heldRowCount   : 100000,
            heldColCount   : 200,
            visibleRowMatch: true,
            requireLazyTail: true,
            tailIsRecord   : false
        };

        const passInput = {
            passType   : 'unforced',
            samples    : [mixed, slow, fast],
            checkpoints: [{
                checkpointId: 'cycle1-large-100k-200',
                mounted     : true,
                dataOwner   : 'grid-owned-store',
                rawSample   : fast,
                verification: verOk
            }]
        };

        const neoAgg      = summarizeHeapPass(passInput);
        const neoAggAgain = summarizeHeapPass(passInput);

        expect(neoAgg).toEqual(neoAggAgain);
        expect(neoAgg).toMatchObject({
            status                        : 'complete',
            sampleCounts                  : {
                total             : 3,
                valid             : 2,
                mixedPhaseRejected: 1,
                lostSamples       : 0
            },
            maxObservedAllIsolates        : {allIsolatesMiB: 751},
            maxObservedFilteredAllIsolates: {allIsolatesMiB: 613}
        });

        const reactAgg = {
            status     : 'complete',
            checkpoints: {
                'cycle1-large-100k-200': {
                    status              : 'complete',
                    allIsolatesUsedBytes: mib(115),
                    allIsolatesUsedMiB  : 115,
                    pageOnlyUsedBytes   : mib(112),
                    pageOnlyUsedMiB     : 112,
                    workersUsedMiB      : 3
                }
            }
        };

        const comparison = buildPairedComparison(neoAgg, reactAgg);

        expect(comparison.byCheckpoint['cycle1-large-100k-200']).toMatchObject({
            allIsolates                    : {lowerArm: 'react'},
            pageOnly                       : {lowerArm: 'neo'},
            excludingWorkersReversesRanking: true
        });

        const wrongCounts = verifyCheckpointScalars({
            ...verOk,
            ariaRowCount: 1001,
            heldRowCount: 1000
        });

        expect(wrongCounts.reasons).toEqual(expect.arrayContaining([
            'aria-rowcount-mismatch:expected=100001,actual=1001',
            'held-row-count-mismatch:expected=100000,actual=1000'
        ]));

        const hydratedTail = verifyCheckpointScalars({
            ...verOk,
            tailIsRecord: true
        });

        expect(hydratedTail.reasons).toContain('turbo-mode-tail-hydrated:tailIsRecord=true');
    });

    test(
        'thrown run writes partial report with reason, version mismatch stops, '
        + 'and report survives outside test-results/',
        async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-heap-contract-'));

        try {
            const partialFile   = path.join(tmp, 'reports', 'big-data-heap', 'partial.json');
            const partialReport = {status: 'running', reason: null, pairs: []};

            await expect(runWithPartialReport(partialFile, partialReport, async report => {
                report.pairs.push({pairIndex: 1, collectedCheckpoints: ['establish-1k-50']});
                throw new Error('Simulated crash after establish-1k-50');
            })).rejects.toThrow('Simulated crash after establish-1k-50');

            const writtenPartial = JSON.parse(fs.readFileSync(partialFile, 'utf8'));

            expect(writtenPartial).toMatchObject({
                status: 'inconclusive',
                reason: 'Simulated crash after establish-1k-50',
                pairs : [{pairIndex: 1, collectedCheckpoints: ['establish-1k-50']}]
            });

            const provPath = path.join(tmp, 'engine-provenance.json');
            const pkgPath  = path.join(tmp, 'package.json');

            fs.writeFileSync(provPath, JSON.stringify({version: '14.2.0', source: 'npm-package'}));
            fs.writeFileSync(pkgPath, JSON.stringify({dependencies: {'neo.mjs': '14.3.0'}}));

            expect(() => verifyBuiltNeoVersion(tmp, {
                bundleProvenancePath: provPath,
                packageJsonPath     : pkgPath
            })).toThrow(/14\.2\.0.*14\.3\.0/);

            fs.writeFileSync(provPath, JSON.stringify({version: '14.3.0', source: 'npm-package'}));

            const verified = verifyBuiltNeoVersion(tmp, {
                bundleProvenancePath: provPath,
                packageJsonPath     : pkgPath
            });

            expect(verified.version).toBe('14.3.0');

            const plan = buildHeapRunPlan(['--pairs=2', '--first-arm=react'], {}, tmp);
            expect(plan.reportFile).toContain(path.join('reports', 'big-data-heap', 'run-'));

            writeHeapReport(plan.reportFile, {status: 'complete', version: '14.3.0'});

            const wipedDir = path.join(tmp, 'test-results');
            fs.mkdirSync(wipedDir, {recursive: true});
            fs.rmSync(wipedDir, {recursive: true, force: true});

            const survivingReport = JSON.parse(fs.readFileSync(plan.reportFile, 'utf8'));
            expect(survivingReport.status).toBe('complete');

            expect(() => buildHeapRunPlan(['--out-dir=test-results/big-data-heap'], {}, tmp))
                .toThrow(/test-results\//);

            expect(() => buildHeapRunPlan(['--out-dir=test-results-data/neo'], {}, tmp))
                .toThrow(/test-results-data\//);
        } finally {
            fs.rmSync(tmp, {recursive: true, force: true});
        }
    });
});
