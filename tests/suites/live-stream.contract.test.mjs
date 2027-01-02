import assert          from 'node:assert/strict';
import fs              from 'node:fs';
import os              from 'node:os';
import path            from 'node:path';
import {describe, it}  from 'node:test';
import {fileURLToPath} from 'node:url';
import * as streamGenerator from '../../apps/suites/shared/liveStream/streamGenerator.mjs';
import {
    GRID_LAYOUT,
    buildControlReplaySchedule,
    controlReplayKeys,
    createStreamTelemetryTracker,
    createStreamTickGenerator,
    datasetRecipeVersion,
    decodeStreamTickFromNumber7,
    defaultPinnedTargetIds,
    encodeStreamNumber7,
    evaluateReplayOutcome,
    executeControlReplay,
    generateDataset,
    getExpectedBaselineRow,
    queuedWriteControl,
    replayInterventions,
    resolveTickBatchSize
} from '../../apps/suites/shared/liveStream/streamGenerator.mjs';
import {discoverSuiteInputs} from '../../apps/suites/react/vite.config.mjs';
import {
    collectFrameworkVersions,
    collectHostMetadata,
    formatReceiptMarkdown,
    writeReceipt
} from '../utils/receipt-writer.mjs';
import {
    pairedComparisonSummary,
    percentile
} from '../utils/stats.mjs';
import {
    DEFAULT_LIVE_STREAM_OUTPUT_REL_DIR,
    LIVE_STREAM_METRIC_SPECS,
    LIVE_STREAM_PHASE_NAMES,
    LIVE_STREAM_PUBLICATION_POLICY,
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

/**
 * @module tests/suites/live-stream.contract.test
 * @summary Fast zero-network Node native contract tests verifying the shared deterministic 50,000 × 50
 * live-stream generator, locked 32px/36px layout parity, 4-arm delivery-vs-supersession accounting,
 * fixed deterministic four-phase scroll schedule, pre-paint every-tick latency accounting, frame phase
 * offsets, visible-row update coverage, pass/fail throughput verification, single-source percentile reuse,
 * shared-floor Neo/React workspace wiring, and strict publication-policy gating.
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
        pairedComparisonSummary(Array.from({length: pairs}, () => ({neo: 16, react: 28})), {
            label        : 'Tick-to-paint latency (median)',
            unit         : 'ms',
            lowerIsBetter: true,
            plannedPairs : pairs
        }),
        pairedComparisonSummary(Array.from({length: pairs}, () => ({neo: 24, react: 18})), {
            label        : 'Tick-to-paint latency (p95)',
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
    env             = {},
    loadBefore      = [1.0, 1.0, 1.0],
    loadAfter       = [1.0, 1.0, 1.0],
    parity          = {neoRowHeightPx: 32, reactRowHeightPx: 32, neoVisibleRows: 20, reactVisibleRows: 20},
    phaseSummary    = null,
    throughputCheck = null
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
        versions,
        phaseSummary,
        throughputCheck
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

        const amandas = dataset.filter(row => row.firstname === 'Amanda');
        assert.equal(amandas[0]?.id, 13);
        assert.equal(amandas[12]?.id, 743);
        assert.ok(defaultPinnedTargetIds.includes(13));
        assert.ok(defaultPinnedTargetIds.includes(743));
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

describe('liveStream deterministic four-phase schedule, every-tick latency, and accounting', () => {
    it('builds an identical fixed-step four-phase schedule and catches Neo-vs-React step mismatches', () => {
        const schedA = buildLiveStreamPhaseSchedule({durationMs: 10000});
        const schedB = buildLiveStreamPhaseSchedule({durationMs: 10000});

        assert.deepEqual(schedA, schedB);
        assert.deepEqual(Object.keys(schedA.phases), [...LIVE_STREAM_PHASE_NAMES]);
        assert.equal(schedA.nominalDurationMs, 10000);
        assert.equal(schedA.expectedStepCounts.steadyTop, 10);
        assert.equal(schedA.expectedStepCounts.rapidScrollDown, 12);
        assert.equal(schedA.expectedStepCounts.rapidScrollUp, 12);
        assert.equal(schedA.expectedStepCounts.filterAndSettle, 12);
        assert.equal(schedA.expectedStepCounts.total, 46);

        const shortSched = buildLiveStreamPhaseSchedule({durationMs: 3000});
        assert.deepEqual(shortSched.expectedStepCounts, schedA.expectedStepCounts);
        assert.ok(shortSched.nominalDurationMs < schedA.nominalDurationMs);

        const matched = evaluatePhaseStepParity([
            {pair: 1, neo: {phaseStepCounts: {...schedA.expectedStepCounts}}, react: {phaseStepCounts: {...schedA.expectedStepCounts}}}
        ], schedA.expectedStepCounts);
        assert.equal(matched.matched, true);
        assert.deepEqual(matched.mismatches, []);

        const mismatched = evaluatePhaseStepParity([
            {
                pair : 1,
                neo  : {phaseStepCounts: {...schedA.expectedStepCounts}},
                react: {phaseStepCounts: {...schedA.expectedStepCounts, rapidScrollDown: 10}}
            }
        ], schedA.expectedStepCounts);
        assert.equal(mismatched.matched, false);
        assert.ok(mismatched.mismatches.some(m => m.includes('rapidScrollDown')));

        const mismatchPolicy = evaluatePolicyScenario({phaseSummary: mismatched});
        assert.equal(mismatchPolicy.receipt.publishable, false);
        assert.ok(mismatchPolicy.receipt.floorFailures.some(f => f.includes('phase step-count mismatch')));
    });

    it('spreads deterministic start phase offsets evenly across a single display frame', () => {
        assert.deepEqual(buildStreamPhaseOffsets(5, 60), [0, 3.33, 6.67, 10, 13.33]);
        assert.deepEqual(buildStreamPhaseOffsets(2, 60), [0, 8.33]);
        assert.throws(() => buildStreamPhaseOffsets(0, 60), RangeError);
        assert.throws(() => buildStreamPhaseOffsets(5, 0), RangeError);
    });

    it('counts every emitted tick 1..lastShown so batched/overwritten ticks wait until the newer frame paints', () => {
        const intervalMs     = 1000 / 60;
        const tickTimestamps = [1, 2, 3, 4].map(tickId => ({
            tickId,
            dueEpochMs: Math.round(((tickId - 1) * intervalMs) * 100) / 100
        }));

        // All four ticks render on screen individually
        const everyTick = computeTickToPaintLatencies([
            {tickId: 1, at: 10},
            {tickId: 2, at: 26.67},
            {tickId: 3, at: 43.33},
            {tickId: 4, at: 60}
        ], tickTimestamps);
        assert.equal(everyTick.emittedTicks, 4);
        assert.equal(everyTick.lastShownTick, 4);
        assert.equal(everyTick.renderedTicks, 4);
        assert.equal(everyTick.renderedTickPct, 100);
        assert.equal(everyTick.countedTicks, 4);
        assert.deepEqual(everyTick.latenciesMs, [10, 10, 10, 10]);

        // Coalescing drops ticks 1 and 3 before paint: ticks 1 and 3 MUST wait until ticks 2 and 4 paint
        const coalesced = computeTickToPaintLatencies([
            {tickId: 2, at: 26.67},
            {tickId: 4, at: 60}
        ], tickTimestamps);
        assert.equal(coalesced.emittedTicks, 4);
        assert.equal(coalesced.lastShownTick, 4);
        assert.equal(coalesced.renderedTicks, 2);
        assert.equal(coalesced.renderedTickPct, 50);
        assert.equal(coalesced.countedTicks, 4);
        assert.deepEqual(coalesced.latenciesMs, [26.67, 10, 26.67, 10]);

        const coalescedSummary = summarizeStreamMetrics({
            frameIntervalsMs        : [16.67, 16.67],
            updateToPaintLatenciesMs: coalesced.latenciesMs
        });
        assert.equal(coalescedSummary.updateToPaintP50Ms, 18.34);
        assert.equal(coalescedSummary.updateToPaintP95Ms, 26.67);
    });

    it('computes visible-row update coverage accurately (~12% at top of the 50k grid)', () => {
        const tickTimestamps = Array.from({length: 60}, (_, idx) => ({
            tickId    : idx + 1,
            dueEpochMs: idx * (1000 / 60)
        }));
        const topRowIds = Array.from({length: 20}, (_, idx) => idx + 1);
        const deepRowIds = Array.from({length: 20}, (_, idx) => 4993 + idx); // contains 5001

        const stats = computeVisibleRowUpdateStats({
            tickTimestamps,
            visibleRowSnapshots: [
                {at: 0, ids: topRowIds},
                {at: 500, ids: deepRowIds}
            ],
            steadyTopEndEpochMs: 499
        });

        assert.equal(stats.totalUpdates, 1000);
        assert.ok(stats.steadyTopVisibleRowUpdatePct >= 11 && stats.steadyTopVisibleRowUpdatePct <= 13,
            `expected ~12% visible-row updates at top, got ${stats.steadyTopVisibleRowUpdatePct}%`);
        assert.ok(stats.visibleRowUpdatePct >= 8 && stats.visibleRowUpdatePct <= 10,
            `expected ~9% combined top+deep visible-row updates, got ${stats.visibleRowUpdatePct}%`);
    });

    it('evaluates fixed-rate throughput as a pass/fail check and excludes it from scored metric rows', () => {
        const labels = LIVE_STREAM_METRIC_SPECS.map(s => s.label);
        assert.ok(!labels.some(l => /throughput/i.test(l)), 'throughput must be a pass/fail check, not a scored metric row');
        assert.ok(labels.includes('RAF frame interval (median)'));
        assert.ok(labels.includes('RAF frame interval (p95)'));
        assert.ok(labels.includes('Tick-to-paint latency (median)'));
        assert.ok(labels.includes('Tick-to-paint latency (p95)'));
        assert.equal(labels.indexOf('Tick-to-paint latency (median)') + 1, labels.indexOf('Tick-to-paint latency (p95)'));
        assert.equal(labels.indexOf('RAF frame interval (median)') + 1, labels.indexOf('RAF frame interval (p95)'));

        const passPairs = [
            {
                pair : 1,
                neo  : {streamDelivery: {expectedUpdates: 10000, delivered: 10000, applied: 10000, pendingAfterDrain: 0, effectiveUpdatesPerSec: 998.5}},
                react: {streamDelivery: {expectedUpdates: 10000, delivered: 10000, applied: 10000, pendingAfterDrain: 0, effectiveUpdatesPerSec: 996.2}}
            }
        ];
        const passCheck = evaluateThroughputCheck(passPairs, {targetUpdatesPerSec: 1000});
        assert.equal(passCheck.passed, true);
        assert.equal(passCheck.neo.passed, true);
        assert.equal(passCheck.react.passed, true);
        assert.deepEqual(passCheck.failures, []);

        const failPairs = [
            {
                pair : 1,
                neo  : {streamDelivery: {expectedUpdates: 10000, delivered: 10000, applied: 10000, pendingAfterDrain: 0, effectiveUpdatesPerSec: 998.5}},
                react: {streamDelivery: {expectedUpdates: 10000, delivered: 10000, applied: 10000, pendingAfterDrain: 0, effectiveUpdatesPerSec: 810.0}}
            }
        ];
        const failCheck = evaluateThroughputCheck(failPairs, {targetUpdatesPerSec: 1000});
        assert.equal(failCheck.passed, false);
        assert.equal(failCheck.neo.passed, true);
        assert.equal(failCheck.react.passed, false);

        const failedThroughputReceipt = evaluatePolicyScenario({throughputCheck: failCheck});
        assert.equal(failedThroughputReceipt.receipt.publishable, false);
        assert.ok(failedThroughputReceipt.receipt.floorFailures.some(f => f.includes('throughput check failed')));
    });
});

describe('liveStream metrics aggregation and shared-floor workspace wiring', () => {
    it('removes duplicate percentile() from streamGenerator and reuses tests/utils/stats.mjs percentile()', () => {
        assert.equal('computePercentile' in streamGenerator, false, 'duplicate computePercentile must not exist in streamGenerator.mjs');
        assert.equal('summarizeStreamMetrics' in streamGenerator, false, 'summarizeStreamMetrics belongs in live-stream-receipt.mjs');

        const frameIntervalsMs        = [16.6, 16.7, 16.5, 34.0, 52.5, 16.6];
        const updateToPaintLatenciesMs = [8.2, 12.4, 21.6, 33.1];
        const summary = summarizeStreamMetrics({
            frameIntervalsMs,
            longTaskDurationsMs: [62.5, 110.0, 48.0],
            updateToPaintLatenciesMs
        });

        assert.equal(summary.frameCount, 6);
        assert.equal(summary.droppedFrames, 2);
        assert.equal(summary.longTaskCount, 3);
        assert.equal(summary.longTaskTotalBlockMs, 72.5);
        assert.equal(summary.maxLongTaskMs, 110);
        assert.equal(summary.p50RafIntervalMs, Math.round(percentile(frameIntervalsMs, 50) * 100) / 100);
        assert.equal(summary.p95RafIntervalMs, Math.round(percentile(frameIntervalsMs, 95) * 100) / 100);
        assert.equal(summary.p99RafIntervalMs, Math.round(percentile(frameIntervalsMs, 99) * 100) / 100);
        assert.equal(summary.maxRafIntervalMs, 52.5);
        assert.equal(summary.updateToPaintSamples, 4);
        assert.equal(summary.updateToPaintP50Ms, Math.round(percentile(updateToPaintLatenciesMs, 50) * 100) / 100);
        assert.equal(summary.updateToPaintP95Ms, Math.round(percentile(updateToPaintLatenciesMs, 95) * 100) / 100);
        assert.equal(summary.updateToPaintMaxMs, 33.1);

        const emptySummary = summarizeStreamMetrics({});
        assert.equal(emptySummary.p50RafIntervalMs, null);
        assert.equal(emptySummary.p95RafIntervalMs, null);
        assert.equal(emptySummary.updateToPaintP50Ms, null);
        assert.equal(emptySummary.updateToPaintP95Ms, null);
    });

    it('builds all primary scored metrics and stream accounting summaries cleanly from pair data', () => {
        const makeRun = (tbt, u2pP50, u2pP95, renderedPct) => ({
            metrics: {
                longTaskTotalBlockMs: tbt,
                longTaskCount       : tbt > 0 ? 3 : 0,
                p50RafIntervalMs    : 16.67,
                p95RafIntervalMs    : 18.2,
                maxRafIntervalMs    : 24.5,
                droppedFramePct     : 0.5,
                averageFps          : 59.8,
                updateToPaintP50Ms  : u2pP50,
                updateToPaintP95Ms  : u2pP95
            },
            tickAccounting: {
                emittedTicks   : 600,
                renderedTicks  : Math.round(600 * renderedPct / 100),
                renderedTickPct: renderedPct,
                countedTicks   : 600
            },
            visibleRowUpdates: {
                visibleRowUpdateCount       : 900,
                visibleRowUpdatePct         : 9.0,
                steadyTopVisibleRowUpdatePct: 12.0
            }
        });

        const pairData = [
            {pair: 1, neo: makeRun(0, 12, 22, 97), react: makeRun(180, 24, 58, 56)},
            {pair: 2, neo: makeRun(0, 13, 23, 96), react: makeRun(210, 26, 62, 55)}
        ];

        const built = buildLiveStreamMetrics(pairData, 2);
        assert.equal(built.length, LIVE_STREAM_METRIC_SPECS.length);
        assert.equal(built.find(m => m.label === 'Tick-to-paint latency (median)')?.winner, 'neo');
        assert.equal(built.find(m => m.label === 'Tick-to-paint latency (p95)')?.winner, 'neo');

        const accounting = summarizeStreamAccounting(pairData, [0, 8.33]);
        assert.deepEqual(accounting.phaseOffsetsMs, [0, 8.33]);
        assert.equal(accounting.neo.renderedTickPctMedian, 96.5);
        assert.equal(accounting.react.renderedTickPctMedian, 55.5);
        assert.equal(accounting.neo.steadyTopVisibleRowUpdatePctMedian, 12);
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

        const specSrc = fs.readFileSync(
            path.join(repoRoot, 'tests/suites/live-stream.spec.mjs'),
            'utf8'
        );
        assert.doesNotMatch(specSrc, /while\s*\(\s*Date\.now\(\)\s*</, 'timed scroll phases must use fixed step lists, never clock-duration loops');
        assert.match(specSrc, /new ResizeObserver/, 'pre-paint probe must use ResizeObserver pulse after rAF callbacks and layout');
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
        assert.ok(onePair.receipt.floorFailures.some(m => m.includes('minPairs=5')));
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
