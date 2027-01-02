import assert          from 'node:assert/strict';
import fs              from 'node:fs';
import os              from 'node:os';
import path            from 'node:path';
import {describe, it}  from 'node:test';
import {fileURLToPath} from 'node:url';
import {
    GRID_LAYOUT,
    buildControlReplaySchedule,
    computePercentile,
    controlReplayKeys,
    createStreamTelemetryTracker,
    createStreamTickGenerator,
    datasetRecipeVersion,
    decodeStreamTickFromNumber7,
    encodeStreamNumber7,
    evaluateReplayOutcome,
    executeControlReplay,
    generateDataset,
    getExpectedBaselineRow,
    queuedWriteControl,
    replayInterventions,
    resolveTickBatchSize,
    summarizeStreamMetrics
} from '../../apps/suites/shared/liveStream/streamGenerator.mjs';
import {discoverSuiteInputs} from '../../apps/suites/react/vite.config.mjs';
import {
    collectFrameworkVersions,
    collectHostMetadata,
    formatReceiptMarkdown,
    writeReceipt
} from '../utils/receipt-writer.mjs';
import {pairedComparisonSummary} from '../utils/stats.mjs';
import {
    DEFAULT_LIVE_STREAM_OUTPUT_REL_DIR,
    LIVE_STREAM_PUBLICATION_POLICY,
    buildLiveStreamReceipt,
    checkLiveStreamQuietHost,
    resolveLiveStreamRunConfig
} from './live-stream-receipt.mjs';

/**
 * @module tests/suites/live-stream.contract.test
 * @summary Fast zero-network Node native contract tests verifying the shared deterministic 50,000 × 50
 * live-stream generator, locked 32px/36px layout parity, 4-arm delivery-vs-supersession accounting,
 * metric aggregation, shared-floor Neo/React workspace wiring, absence of standalone duplicate workspaces
 * or committed busy-night reports, and strict publication-policy gating across JSON and Markdown receipts.
 */

const __filename = fileURLToPath(import.meta.url);
const repoRoot   = path.resolve(path.dirname(__filename), '../..');

/**
 * @summary Builds synthetic complete paired metrics for testing receipt publication eligibility.
 * @param {Number} pairs
 * @returns {Object[]}
 */
function buildSyntheticMetrics(pairs) {
    return [
        pairedComparisonSummary(Array.from({length: pairs}, () => ({neo: 12, react: 240})), {
            label        : 'Long-Task Total Blocking Time',
            unit         : 'ms',
            lowerIsBetter: true,
            plannedPairs : pairs
        }),
        pairedComparisonSummary(Array.from({length: pairs}, () => ({neo: 24, react: 18})), {
            label        : 'Update-to-paint latency (p95)',
            unit         : 'ms',
            lowerIsBetter: true,
            plannedPairs : pairs
        })
    ];
}

/**
 * @summary Builds a synthetic receipt via `resolveLiveStreamRunConfig`, `checkLiveStreamQuietHost`, and `buildLiveStreamReceipt`.
 * @param {Object} options
 * @returns {{receipt: Object, markdown: String, quietCheck: Object, runConfig: Object}}
 */
function evaluatePolicyScenario({
    env        = {},
    loadBefore = [1.0, 1.0, 1.0],
    loadAfter  = [1.0, 1.0, 1.0],
    parity     = {neoRowHeightPx: 32, reactRowHeightPx: 32, neoVisibleRows: 20, reactVisibleRows: 20}
} = {}) {
    const runConfig  = resolveLiveStreamRunConfig(env, {repoRoot});
    const quietCheck = checkLiveStreamQuietHost({runConfig, loadavg: loadBefore});
    const versions   = collectFrameworkVersions();
    const host       = collectHostMetadata({
        commit    : '0123456789abcdef0123456789abcdef01234567',
        browser   : 'Chromium Headless Shell 145.0.0.0',
        loadBefore,
        loadAfter,
        cwd       : repoRoot
    });
    const receipt = buildLiveStreamReceipt({
        pairs     : runConfig.pairs,
        warmup    : runConfig.warmup,
        durationMs: runConfig.durationMs,
        parity,
        metrics   : buildSyntheticMetrics(runConfig.pairs),
        host,
        quietCheck,
        versions
    });
    const markdown = formatReceiptMarkdown(receipt);
    return {receipt, markdown, quietCheck, runConfig};
}

describe('liveStream shared deterministic generator and layout contract', () => {
    it('reproduces the exact paired-lcg-v1 baseline for 50,000 × 50 row 15000 (id 15001) and locked layout pitch', () => {
        assert.equal(GRID_LAYOUT.rowHeight, 32);
        assert.equal(GRID_LAYOUT.headerHeight, 36);
        assert.equal(GRID_LAYOUT.toolbarHeight, 48);
        assert.deepEqual(GRID_LAYOUT.viewport, {width: 1280, height: 720});

        const dataset = generateDataset(50000, 50);

        assert.equal(datasetRecipeVersion, 'paired-lcg-v1');
        assert.equal(dataset.length, 50000);
        assert.equal(dataset[0].id, 1);
        assert.equal(dataset[15000].id, 15001);
        assert.equal(dataset[15000].number7, queuedWriteControl.expectedBaseline.number7);
        assert.equal(dataset[15000].number8, queuedWriteControl.expectedBaseline.number8);
        assert.equal(dataset[15000].number9, queuedWriteControl.expectedBaseline.number9);

        const single = getExpectedBaselineRow(15000, 50000, 50);
        assert.deepEqual(single, dataset[15000]);

        const firstAmanda = dataset.find(row => row.firstname === 'Amanda');
        assert.equal(firstAmanda?.id, 13);
    });

    it('emits identical deterministic 60 Hz / 1,000 updates/sec tick batches across generators', () => {
        const genA = createStreamTickGenerator({amountRows: 50000, hz: 60, updatesPerSec: 1000}),
              genB = createStreamTickGenerator({amountRows: 50000, hz: 60, updatesPerSec: 1000});

        let totalUpdates = 0;

        for (let tick = 1; tick <= 60; tick++) {
            const batchA = genA.nextTick(),
                  batchB = genB.nextTick();

            assert.deepEqual(batchA, batchB);
            assert.equal(batchA.tickId, tick);
            assert.equal(new Set(batchA.keys).size, batchA.keys.length);
            assert.equal(batchA.updates[0].id, 1);
            assert.equal(decodeStreamTickFromNumber7(batchA.updates[0].number7), tick);
            totalUpdates += batchA.updateCount;
        }

        assert.equal(totalUpdates, 1000);
        assert.equal(resolveTickBatchSize(1, 60, 1000), 17);
        assert.equal(resolveTickBatchSize(2, 60, 1000), 17);
        assert.equal(resolveTickBatchSize(3, 60, 1000), 16);
        assert.equal(resolveTickBatchSize(31, 60, 1000), 17);
        assert.equal(resolveTickBatchSize(60, 60, 1000), 16);
        assert.equal(resolveTickBatchSize(1, 30, 600, 25), 25);
        assert.equal(encodeStreamNumber7(32, 1), 13201);
        assert.equal(decodeStreamTickFromNumber7(13201), 32);
        assert.equal(decodeStreamTickFromNumber7(5119), null);
    });
});

describe('liveStream 4-arm delivery-vs-supersession replay control', () => {
    it('builds exact 60-tick / 1,000-updates replay schedule', () => {
        const schedule = buildControlReplaySchedule();

        assert.equal(schedule.ticks.length, 60);
        assert.equal(schedule.totalUpdates, 1000);
        assert.equal(schedule.keys.length, 17);
        assert.deepEqual(schedule.keys, controlReplayKeys);
        assert.equal(schedule.expectedFinalByKey['1'], 16000);
        assert.equal(schedule.expectedFinalByKey['15001'], 16001);
        assert.equal(schedule.expectedFinalByKey['16'], 15916);
    });

    it('reproduces all four empirical interventions and distinguishes drop-tick-31 from fold-31-into-32', async () => {
        const results = {};

        for (const intervention of replayInterventions) {
            const storeMap = new Map();
            for (const key of controlReplayKeys) {
                storeMap.set(key, {id: key, number7: 0});
            }

            const tracker = createStreamTelemetryTracker({retainFullLogs: true});

            results[intervention] = await executeControlReplay({
                intervention,
                tracker,
                submitBatch(batch) {
                    for (const row of batch) {
                        const existing = storeMap.get(row.id);
                        existing.number7 = row.number7;
                    }
                    tracker.recordStoreEvent({
                        firstRowId     : 1,
                        firstRowNumber7: storeMap.get(1).number7,
                        key15001Number7: storeMap.get(15001).number7
                    });
                },
                readKeyValues(keys) {
                    const out = {};
                    for (const key of keys) {
                        out[String(key)] = storeMap.get(key)?.number7 ?? null;
                    }
                    return out;
                }
            });
        }

        assert.deepEqual(
            {
                delivered        : results['intact'].delivered,
                superseded       : results['intact'].superseded,
                applied          : results['intact'].applied,
                storeEvents      : results['intact'].storeEvents,
                pendingAtStop    : results['intact'].pendingAtStop,
                pendingAfterDrain: results['intact'].pendingAfterDrain,
                finalRowsWrong   : results['intact'].finalRowsWrong
            },
            {delivered: 1000, superseded: 0, applied: 1000, storeEvents: 60, pendingAtStop: 0, pendingAfterDrain: 0, finalRowsWrong: 0}
        );

        assert.deepEqual(
            {
                delivered        : results['drop-tick-31'].delivered,
                superseded       : results['drop-tick-31'].superseded,
                applied          : results['drop-tick-31'].applied,
                storeEvents      : results['drop-tick-31'].storeEvents,
                pendingAtStop    : results['drop-tick-31'].pendingAtStop,
                pendingAfterDrain: results['drop-tick-31'].pendingAfterDrain,
                finalRowsWrong   : results['drop-tick-31'].finalRowsWrong
            },
            {delivered: 983, superseded: 0, applied: 983, storeEvents: 59, pendingAtStop: 0, pendingAfterDrain: 0, finalRowsWrong: 0}
        );

        assert.deepEqual(
            {
                delivered        : results['fold-31-into-32'].delivered,
                superseded       : results['fold-31-into-32'].superseded,
                applied          : results['fold-31-into-32'].applied,
                storeEvents      : results['fold-31-into-32'].storeEvents,
                pendingAtStop    : results['fold-31-into-32'].pendingAtStop,
                pendingAfterDrain: results['fold-31-into-32'].pendingAfterDrain,
                finalRowsWrong   : results['fold-31-into-32'].finalRowsWrong
            },
            {delivered: 1000, superseded: 17, applied: 983, storeEvents: 59, pendingAtStop: 0, pendingAfterDrain: 0, finalRowsWrong: 0}
        );

        assert.deepEqual(
            {
                delivered        : results['drop-tick-60'].delivered,
                superseded       : results['drop-tick-60'].superseded,
                applied          : results['drop-tick-60'].applied,
                storeEvents      : results['drop-tick-60'].storeEvents,
                pendingAtStop    : results['drop-tick-60'].pendingAtStop,
                pendingAfterDrain: results['drop-tick-60'].pendingAfterDrain,
                finalRowsWrong   : results['drop-tick-60'].finalRowsWrong
            },
            {delivered: 984, superseded: 0, applied: 984, storeEvents: 59, pendingAtStop: 0, pendingAfterDrain: 0, finalRowsWrong: 16}
        );

        assert.deepEqual(results['drop-tick-31'].keyValues, results['fold-31-into-32'].keyValues);
        assert.deepEqual(results['drop-tick-31'].keyValues, results['intact'].keyValues);
        assert.deepEqual(
            results['drop-tick-31'].rowsChangeSnapshots.map(s => s.firstRowNumber7),
            results['fold-31-into-32'].rowsChangeSnapshots.map(s => s.firstRowNumber7)
        );
        assert.equal(results['drop-tick-31'].deliveryAcks.find(a => a.tickId === 31)?.status, 'dropped');
        assert.equal(results['fold-31-into-32'].deliveryAcks.find(a => a.tickId === 31)?.status, 'delivered-folded');
        assert.equal(results['fold-31-into-32'].supersededBy.length, 17);
        assert.deepEqual(results['fold-31-into-32'].supersededBy[0], {
            tickId             : 31,
            key                : 1,
            field              : 'number7',
            supersededUpdateId : 't31:k1:number7',
            replacementTickId  : 32,
            replacementUpdateId: 't32:k1:number7'
        });
        assert.equal(results['drop-tick-31'].supersededBy.length, 0);
        assert.equal(evaluateReplayOutcome(results['drop-tick-60'].keyValues, results['drop-tick-60'].expectedFinalByKey).finalRowsWrong, 16);
    });
});

describe('liveStream metrics aggregation and shared-floor workspace wiring', () => {
    it('computes percentiles, dropped frames (>33.3 ms), and Long-Task TBT accurately', () => {
        assert.equal(computePercentile([], 0.95), null);
        assert.equal(computePercentile([16, 16, 17, 18, 40], 0.95), 40);

        const summary = summarizeStreamMetrics({
            frameIntervalsMs        : [16.6, 16.7, 16.5, 34.0, 52.5, 16.6],
            longTaskDurationsMs     : [62.5, 110.0, 48.0],
            updateToPaintLatenciesMs: [8.2, 12.4, 21.6, 33.1]
        });

        assert.equal(summary.frameCount, 6);
        assert.equal(summary.droppedFrames, 2);
        assert.equal(summary.longTaskCount, 3);
        assert.equal(summary.longTaskTotalBlockMs, 72.5);
        assert.equal(summary.maxLongTaskMs, 110);
        assert.equal(summary.maxRafIntervalMs, 52.5);
        assert.equal(summary.updateToPaintSamples, 4);
        assert.equal(summary.updateToPaintMaxMs, 33.1);
    });

    it('stands cleanly on apps/suites with zero standalone duplicate workspace or committed busy-night reports', () => {
        assert.equal(fs.existsSync(path.join(repoRoot, 'apps/liveStream')), false);
        assert.equal(fs.existsSync(path.join(repoRoot, 'reports/live-stream-2027-01-02.json')), false);
        assert.equal(fs.existsSync(path.join(repoRoot, 'tests/liveStream.spec.mjs')), false);
        assert.equal(fs.existsSync(path.join(repoRoot, 'tests/liveStreamControls.spec.mjs')), false);
        assert.equal(fs.existsSync(path.join(repoRoot, 'tests/utils/live-stream-helpers.mjs')), false);
        assert.equal(fs.existsSync(path.join(repoRoot, 'scripts/test-live-stream.mjs')), false);

        const myApps = JSON.parse(
            fs.readFileSync(path.join(repoRoot, 'apps/suites/neo/buildScripts/myApps.json'), 'utf8')
        );
        assert.ok(myApps.apps.includes('LiveStream'), 'myApps.json must register LiveStream');

        const reactInputs = discoverSuiteInputs(path.join(repoRoot, 'apps/suites/react'));
        assert.ok(reactInputs.liveStream, 'React shared Vite config must auto-discover liveStream');

        const reactGridSrc = fs.readFileSync(
            path.join(repoRoot, 'apps/suites/react/apps/liveStream/Grid.jsx'),
            'utf8'
        );
        assert.match(reactGridSrc, /rowHeight=\{GRID_LAYOUT\.rowHeight\}/, 'React AG Grid must set explicit rowHeight');
        assert.match(reactGridSrc, /headerHeight=\{GRID_LAYOUT\.headerHeight\}/, 'React AG Grid must set explicit headerHeight');

        const neoGridSrc = fs.readFileSync(
            path.join(repoRoot, 'apps/suites/neo/apps/livestream/view/GridContainer.mjs'),
            'utf8'
        );
        assert.match(neoGridSrc, /rowHeight:\s*GRID_LAYOUT\.rowHeight/, 'Neo GridContainer must set explicit rowHeight');
    });

    it('defaults output directory inside gitignored test-results/ rather than committed reports/', () => {
        const cfg = resolveLiveStreamRunConfig({}, {repoRoot});
        assert.equal(cfg.outputDir, path.join(repoRoot, DEFAULT_LIVE_STREAM_OUTPUT_REL_DIR));
        assert.ok(cfg.outputDir.includes(`${path.sep}test-results${path.sep}`));
    });
});

describe('liveStream receipt publication policy', () => {
    it('qualifies a quiet, warmed 5-pair 10s run at load 1 and at the load ceiling (4)', () => {
        const lowLoad = evaluatePolicyScenario({loadBefore: [1.0, 1.0, 1.0], loadAfter: [1.2, 1.1, 1.0]});
        assert.equal(lowLoad.receipt.publishable, true);
        assert.deepEqual(lowLoad.receipt.floorFailures, []);
        assert.ok(!lowLoad.markdown.includes('NON-PUBLISHABLE'));
        assert.ok(lowLoad.markdown.includes('**Publishable:** yes'));

        const ceiling = evaluatePolicyScenario({loadBefore: [4.0, 3.8, 3.5], loadAfter: [4.0, 3.9, 3.6]});
        assert.equal(ceiling.receipt.publishable, true);
        assert.deepEqual(ceiling.receipt.floorFailures, []);
    });

    it('withholds publication in both JSON and Markdown for exploratory overrides and parity mismatches', () => {
        const onePair = evaluatePolicyScenario({env: {LIVE_STREAM_PAIRS: '1'}});
        assert.equal(onePair.receipt.publishable, false);
        assert.ok(onePair.receipt.floorFailures.some(m => m.includes('publication minimum')));
        assert.ok(onePair.markdown.includes('NON-PUBLISHABLE'));

        const noWarmup = evaluatePolicyScenario({env: {LIVE_STREAM_WARMUP: '0'}});
        assert.equal(noWarmup.receipt.publishable, false);
        assert.ok(noWarmup.receipt.floorFailures.some(m => m.includes('warm-up disabled')));
        assert.ok(noWarmup.markdown.includes('NON-PUBLISHABLE'));

        const shortDuration = evaluatePolicyScenario({env: {LIVE_STREAM_DURATION_MS: '2000'}});
        assert.equal(shortDuration.receipt.publishable, false);
        assert.ok(shortDuration.receipt.floorFailures.some(m => m.includes('timed stream duration')));
        assert.ok(shortDuration.markdown.includes('NON-PUBLISHABLE'));

        const raisedPreLoad = evaluatePolicyScenario({
            env       : {LIVE_STREAM_MAX_LOAD: '10'},
            loadBefore: [8.0, 7.5, 7.0],
            loadAfter : [1.0, 1.0, 1.0]
        });
        assert.equal(raisedPreLoad.receipt.publishable, false);
        assert.ok(raisedPreLoad.receipt.floorFailures.some(m => m.includes('publication maxLoad=4')));
        assert.ok(raisedPreLoad.markdown.includes('NON-PUBLISHABLE'));

        const raisedPostLoad = evaluatePolicyScenario({
            env       : {LIVE_STREAM_MAX_LOAD: '10'},
            loadBefore: [1.0, 1.0, 1.0],
            loadAfter : [8.0, 7.5, 7.0]
        });
        assert.equal(raisedPostLoad.receipt.publishable, false);
        assert.ok(raisedPostLoad.receipt.floorFailures.some(m => m.includes('publication maxLoad=4')));
        assert.ok(raisedPostLoad.markdown.includes('NON-PUBLISHABLE'));

        const genericBusyFlag = evaluatePolicyScenario({
            env       : {ALLOW_BUSY_HOST: '1'},
            loadBefore: [6.5, 5.5, 4.5],
            loadAfter : [6.2, 5.4, 4.4]
        });
        assert.equal(genericBusyFlag.receipt.publishable, false);
        assert.ok(genericBusyFlag.markdown.includes('NON-PUBLISHABLE'));

        const badRowHeight = evaluatePolicyScenario({
            parity: {neoRowHeightPx: 32, reactRowHeightPx: 42, neoVisibleRows: 20, reactVisibleRows: 15}
        });
        assert.equal(badRowHeight.receipt.publishable, false);
        assert.ok(badRowHeight.receipt.floorFailures.some(m => m.includes('row height mismatch')));
        assert.ok(badRowHeight.markdown.includes('NON-PUBLISHABLE'));
    });

    it('preserves stricter caller host limits and writes both JSON and Markdown receipts cleanly', () => {
        const strictCfg = resolveLiveStreamRunConfig({LIVE_STREAM_MAX_LOAD: '2'}, {repoRoot});
        assert.throws(
            () => checkLiveStreamQuietHost({runConfig: strictCfg, loadavg: [3.0, 2.5, 2.0]}),
            /Refusing publishable benchmark run/
        );

        const strictBusyAllowed = evaluatePolicyScenario({
            env       : {LIVE_STREAM_MAX_LOAD: '2', LIVE_STREAM_ALLOW_BUSY_HOST: '1'},
            loadBefore: [3.0, 2.5, 2.0],
            loadAfter : [1.0, 1.0, 1.0]
        });
        assert.equal(strictBusyAllowed.receipt.publishable, false);
        assert.equal(strictBusyAllowed.receipt.publicationPolicy.maxLoad, LIVE_STREAM_PUBLICATION_POLICY.maxLoad);

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-receipt-test-'));
        try {
            const written = writeReceipt(tmpDir, strictBusyAllowed.receipt, {basename: 'live-stream-receipt'});
            assert.equal(fs.existsSync(written.jsonPath), true);
            assert.equal(fs.existsSync(written.mdPath), true);
            const md = fs.readFileSync(written.mdPath, 'utf8');
            assert.ok(md.includes('NON-PUBLISHABLE'));
            assert.ok(md.includes('## Losses & Regressions'));
        } finally {
            fs.rmSync(tmpDir, {recursive: true, force: true});
        }
    });
});
