import os   from 'node:os';
import path from 'node:path';
import {
    createStreamTickGenerator,
    defaultPinnedTargetIds,
    defaultRows,
    defaultSeedOffset,
    defaultStreamHz,
    defaultUpdatesPerSec
} from '../../apps/suites/shared/liveStream/streamGenerator.mjs';
import {
    assertQuietHost,
    buildReceipt,
    DEFAULT_MAX_LOAD,
    isTruthyEnv,
    parsePositiveIntEnv,
    parsePositiveNumberEnv
} from '../utils/receipt-writer.mjs';
import {
    median,
    pairedComparisonSummary,
    percentile
} from '../utils/stats.mjs';

/**
 * @module tests/suites/live-stream-receipt
 * @summary Run-configuration parser, deterministic four-phase scroll schedule, frame-phase offset generator,
 * every-tick latency and visible-row update accounting, throughput pass/fail verification, and receipt builder
 * for the 60 Hz Live-Stream Ticker + Concurrent Scroll benchmark suite.
 */

/**
 * @summary Default gitignored output directory relative to the repository root so local runs never overwrite `reports/`.
 * @type {String}
 */
export const DEFAULT_LIVE_STREAM_OUTPUT_REL_DIR = path.join('test-results', 'live-stream');

/**
 * @summary Default nominal timed workload duration in milliseconds across all four fixed scroll phases.
 * @type {Number}
 */
export const DEFAULT_LIVE_STREAM_DURATION_MS = 10000;

/**
 * @summary Default discarded warm-up burst duration per fresh-browser arm in milliseconds.
 * @type {Number}
 */
export const DEFAULT_LIVE_STREAM_WARMUP_MS = 1500;

/**
 * @summary Default alternating repetition count for the separate queued-unmounted-writes correctness control.
 * @type {Number}
 */
export const DEFAULT_LIVE_STREAM_CONTROL_REPS = 2;

/**
 * @summary Ordered names of the four deterministic live-stream scroll/filter workload phases.
 * @type {ReadonlyArray<String>}
 */
export const LIVE_STREAM_PHASE_NAMES = Object.freeze([
    'steadyTop',
    'rapidScrollDown',
    'rapidScrollUp',
    'filterAndSettle'
]);

/**
 * @summary Fixed publication conditions for the 60 Hz Live-Stream Ticker comparison:
 * at least 5 alternating pairs, warm-up enabled, at least 10,000 ms nominal timed schedule,
 * and 1-minute host load average <= 4 (while preserving any stricter requested host limit via
 * `Math.min(requestedMaxLoad, maxLoad)`).
 * @type {Readonly<{minPairs: Number, requireWarmup: Boolean, minDurationMs: Number, maxLoad: Number}>}
 */
export const LIVE_STREAM_PUBLICATION_POLICY = Object.freeze({
    minPairs     : 5,
    requireWarmup: true,
    minDurationMs: DEFAULT_LIVE_STREAM_DURATION_MS,
    maxLoad      : DEFAULT_MAX_LOAD
});

/**
 * @summary Scored comparison metrics rendered in the primary Neo-vs-React receipt table.
 * Both median and p95 appear side by side for RAF frame intervals and tick-to-paint latencies.
 * Stream throughput is verified separately as a pass/fail check rather than a scored race.
 * @type {ReadonlyArray<Object>}
 */
export const LIVE_STREAM_METRIC_SPECS = Object.freeze([
    Object.freeze({
        label        : 'Long-Task Total Blocking Time',
        unit         : 'ms',
        lowerIsBetter: true,
        extract      : r => r.metrics.longTaskTotalBlockMs
    }),
    Object.freeze({
        label        : 'Long Tasks (>50ms)',
        unit         : 'count',
        lowerIsBetter: true,
        extract      : r => r.metrics.longTaskCount
    }),
    Object.freeze({
        label        : 'RAF frame interval (median)',
        unit         : 'ms',
        lowerIsBetter: true,
        extract      : r => r.metrics.p50RafIntervalMs
    }),
    Object.freeze({
        label        : 'RAF frame interval (p95)',
        unit         : 'ms',
        lowerIsBetter: true,
        extract      : r => r.metrics.p95RafIntervalMs
    }),
    Object.freeze({
        label        : 'Max RAF frame interval',
        unit         : 'ms',
        lowerIsBetter: true,
        extract      : r => r.metrics.maxRafIntervalMs
    }),
    Object.freeze({
        label        : 'Dropped frames (>33.3ms)',
        unit         : '%',
        lowerIsBetter: true,
        extract      : r => r.metrics.droppedFramePct
    }),
    Object.freeze({
        label        : 'Average FPS',
        unit         : 'fps',
        lowerIsBetter: false,
        extract      : r => r.metrics.averageFps
    }),
    Object.freeze({
        label        : 'Tick-to-paint latency (median)',
        unit         : 'ms',
        lowerIsBetter: true,
        extract      : r => r.metrics.updateToPaintP50Ms
    }),
    Object.freeze({
        label        : 'Tick-to-paint latency (p95)',
        unit         : 'ms',
        lowerIsBetter: true,
        extract      : r => r.metrics.updateToPaintP95Ms
    })
]);

/**
 * @summary Rounds a finite number to 2 decimal places, preserving `null`.
 * @param {Number|null} value
 * @returns {Number|null}
 */
function round2(value) {
    return typeof value === 'number' && Number.isFinite(value)
        ? Math.round(value * 100) / 100
        : null;
}

/**
 * @summary Builds the fixed deterministic four-phase scroll and filter workload schedule executed
 * identically by both Neo.mjs and React + AG Grid comparators.
 *
 * Every stop keeps at least one pinned sentinel row (`1`, `13`, `743`, `5001`, `15001`, `25001`, `35001`)
 * inside the 20-row viewport so every emitted tick `1..lastShown` measures true update/scroll/filter-to-paint
 * latency without offscreen sentinel blind spots.
 * @param {Object} [options]
 * @param {Number} [options.durationMs=DEFAULT_LIVE_STREAM_DURATION_MS]
 * @returns {{
 *   durationMs: Number,
 *   nominalDurationMs: Number,
 *   phases: {
 *     steadyTop: Object[],
 *     rapidScrollDown: Object[],
 *     rapidScrollUp: Object[],
 *     filterAndSettle: Object[]
 *   },
 *   expectedStepCounts: {
 *     steadyTop: Number,
 *     rapidScrollDown: Number,
 *     rapidScrollUp: Number,
 *     filterAndSettle: Number,
 *     total: Number
 *   }
 * }}
 */
export function buildLiveStreamPhaseSchedule({durationMs = DEFAULT_LIVE_STREAM_DURATION_MS} = {}) {
    if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 1) {
        throw new RangeError(`durationMs must be a positive finite number, got ${durationMs}.`);
    }

    const scale = durationMs / DEFAULT_LIVE_STREAM_DURATION_MS;
    const pause = (baseMs) => Math.max(20, Math.round(baseMs * scale));

    const steadyTop = [
        {type: 'scrollToRow', rowIndex: 0, pauseMs: pause(800)},
        {type: 'wheel', deltaY: 160, pauseMs: pause(150)},
        {type: 'wheel', deltaY: -160, pauseMs: pause(150)},
        {type: 'wheel', deltaY: 160, pauseMs: pause(150)},
        {type: 'wheel', deltaY: -160, pauseMs: pause(150)},
        {type: 'wheel', deltaY: 160, pauseMs: pause(150)},
        {type: 'wheel', deltaY: -160, pauseMs: pause(150)},
        {type: 'wheel', deltaY: 160, pauseMs: pause(150)},
        {type: 'wheel', deltaY: -160, pauseMs: pause(150)},
        {type: 'scrollToRow', rowIndex: 0, pauseMs: pause(400)}
    ];

    const rapidScrollDown = [];
    for (const rowIndex of [4992, 14992, 24992, 34992]) {
        rapidScrollDown.push(
            {type: 'scrollToRow', rowIndex, pauseMs: pause(260)},
            {type: 'wheel', deltaY: 160, pauseMs: pause(220)},
            {type: 'wheel', deltaY: -160, pauseMs: pause(220)}
        );
    }

    const rapidScrollUp = [];
    for (const rowIndex of [24992, 14992, 4992]) {
        rapidScrollUp.push(
            {type: 'scrollToRow', rowIndex, pauseMs: pause(240)},
            {type: 'wheel', deltaY: -160, pauseMs: pause(180)},
            {type: 'wheel', deltaY: 160, pauseMs: pause(180)}
        );
    }
    rapidScrollUp.push(
        {type: 'scrollToRow', rowIndex: 0, pauseMs: pause(240)},
        {type: 'wheel', deltaY: 160, pauseMs: pause(180)},
        {type: 'wheel', deltaY: -160, pauseMs: pause(180)}
    );

    const filterAndSettle = [
        {type: 'setFilter', firstname: 'Amanda', scrollToRow: 0, sampleFilteredRow: true, pauseMs: pause(360)},
        {type: 'wheel', deltaY: 160, pauseMs: pause(180)},
        {type: 'scrollToRow', rowIndex: 0, pauseMs: pause(180)},
        {type: 'wheel', deltaY: 160, pauseMs: pause(180)},
        {type: 'scrollToRow', rowIndex: 0, pauseMs: pause(180)},
        {type: 'wheel', deltaY: 160, pauseMs: pause(180)},
        {type: 'scrollToRow', rowIndex: 0, pauseMs: pause(180)},
        {type: 'setFilter', firstname: '', scrollToRow: 0, pauseMs: pause(260)},
        {type: 'wheel', deltaY: 160, pauseMs: pause(150)},
        {type: 'scrollToRow', rowIndex: 0, pauseMs: pause(200)},
        {type: 'wheel', deltaY: 160, pauseMs: pause(150)},
        {type: 'scrollToRow', rowIndex: 0, pauseMs: pause(200)}
    ];

    const phases = {
        steadyTop,
        rapidScrollDown,
        rapidScrollUp,
        filterAndSettle
    };

    const expectedStepCounts = {
        steadyTop      : steadyTop.length,
        rapidScrollDown: rapidScrollDown.length,
        rapidScrollUp  : rapidScrollUp.length,
        filterAndSettle: filterAndSettle.length,
        total          : steadyTop.length + rapidScrollDown.length + rapidScrollUp.length + filterAndSettle.length
    };

    let nominalDurationMs = 0;
    for (const phaseName of LIVE_STREAM_PHASE_NAMES) {
        for (const step of phases[phaseName]) {
            nominalDurationMs += step.pauseMs;
        }
    }

    return {
        durationMs,
        nominalDurationMs,
        phases,
        expectedStepCounts
    };
}

/**
 * @summary Generates evenly spaced stream start offsets across a single display frame (`1000 / hz` ms)
 * so 60 Hz phase lock with a 60 Hz display cannot systematically bias paired runs.
 * Both Neo and React in pair `k` start at the exact same offset `offsets[k - 1]`.
 * @param {Number} pairs
 * @param {Number} [hz=defaultStreamHz]
 * @returns {Number[]}
 */
export function buildStreamPhaseOffsets(pairs, hz = defaultStreamHz) {
    if (!Number.isSafeInteger(pairs) || pairs < 1) {
        throw new RangeError(`pairs must be a positive integer, got ${pairs}.`);
    }
    if (typeof hz !== 'number' || !Number.isFinite(hz) || hz <= 0) {
        throw new RangeError(`hz must be a positive finite number, got ${hz}.`);
    }

    const framePeriodMs = 1000 / hz;
    return Array.from({length: pairs}, (_, idx) => Math.round(((idx * framePeriodMs) / pairs) * 100) / 100);
}

/**
 * @summary Computes tick-to-paint latency for EVERY emitted tick `1..lastShown`:
 * for each tick `id`, latency is `shown[index].at - due(id)` where `shown[index]` is the first
 * pre-paint observed frame carrying `tickId >= id`. Overwritten or batched intermediate ticks wait
 * until the newer value actually paints on screen instead of disappearing from the sample.
 * @param {Array<{tickId: Number, at: Number}>} shownFrames
 * @param {Array<{tickId: Number, dueEpochMs: Number}>} tickTimestamps
 * @returns {{
 *   emittedTicks: Number,
 *   lastShownTick: Number,
 *   renderedTicks: Number,
 *   renderedTickPct: Number,
 *   countedTicks: Number,
 *   latenciesMs: Number[]
 * }}
 */
export function computeTickToPaintLatencies(shownFrames, tickTimestamps) {
    if (!Array.isArray(tickTimestamps) || tickTimestamps.length === 0) {
        return {
            emittedTicks   : 0,
            lastShownTick  : 0,
            renderedTicks  : 0,
            renderedTickPct: 0,
            countedTicks   : 0,
            latenciesMs    : []
        };
    }

    const dueByTick    = new Map();
    let maxEmittedTick = 0;

    for (const entry of tickTimestamps) {
        if (typeof entry?.tickId === 'number' && typeof entry?.dueEpochMs === 'number') {
            dueByTick.set(entry.tickId, entry.dueEpochMs);
            if (entry.tickId > maxEmittedTick) {
                maxEmittedTick = entry.tickId;
            }
        }
    }

    if (!Array.isArray(shownFrames) || shownFrames.length === 0) {
        return {
            emittedTicks   : maxEmittedTick,
            lastShownTick  : 0,
            renderedTicks  : 0,
            renderedTickPct: 0,
            countedTicks   : 0,
            latenciesMs    : []
        };
    }

    const orderedShown = [];
    let highestTick    = 0;

    for (const frame of shownFrames) {
        if (typeof frame?.tickId !== 'number' || typeof frame?.at !== 'number') continue;
        if (frame.tickId > highestTick) {
            highestTick = frame.tickId;
            orderedShown.push({tickId: frame.tickId, at: frame.at});
        }
    }

    const emittedTicks  = maxEmittedTick;
    const lastShownTick = orderedShown.length > 0 ? orderedShown[orderedShown.length - 1].tickId : 0;
    const renderedTicks = orderedShown.length;
    const latenciesMs   = [];

    let shownIdx = 0;
    for (let id = 1; id <= lastShownTick; id++) {
        const dueAt = dueByTick.get(id);
        if (typeof dueAt !== 'number') continue;

        while (shownIdx < orderedShown.length && orderedShown[shownIdx].tickId < id) {
            shownIdx++;
        }
        if (shownIdx >= orderedShown.length) break;

        const delta = orderedShown[shownIdx].at - dueAt;
        if (Number.isFinite(delta) && delta >= -5 && delta <= 10000) {
            latenciesMs.push(Math.max(0, Math.round(delta * 100) / 100));
        }
    }

    const renderedTickPct = emittedTicks > 0
        ? Math.round((renderedTicks / emittedTicks) * 10000) / 100
        : 0;

    return {
        emittedTicks,
        lastShownTick,
        renderedTicks,
        renderedTickPct,
        countedTicks: latenciesMs.length,
        latenciesMs
    };
}

/**
 * @summary Replays the deterministic stream generator's updated row IDs against live viewport row-ID
 * snapshots to count how many emitted row updates landed on a currently visible row (overall and during
 * the steady-top phase).
 * @param {Object} options
 * @param {Array<{tickId: Number, dueEpochMs: Number}>} options.tickTimestamps
 * @param {Array<{at: Number, ids: Number[]}>} options.visibleRowSnapshots
 * @param {Number} [options.amountRows=defaultRows]
 * @param {Number} [options.hz=defaultStreamHz]
 * @param {Number} [options.updatesPerSec=defaultUpdatesPerSec]
 * @param {Number} [options.seedOffset=defaultSeedOffset]
 * @param {Number[]} [options.pinnedTargetIds=defaultPinnedTargetIds]
 * @param {Number|null} [options.steadyTopEndEpochMs=null]
 * @returns {{
 *   totalUpdates: Number,
 *   visibleRowUpdateCount: Number,
 *   visibleRowUpdatePct: Number,
 *   steadyTopTotalUpdates: Number,
 *   steadyTopVisibleRowUpdateCount: Number,
 *   steadyTopVisibleRowUpdatePct: Number
 * }}
 */
export function computeVisibleRowUpdateStats({
    tickTimestamps,
    visibleRowSnapshots,
    amountRows          = defaultRows,
    hz                  = defaultStreamHz,
    updatesPerSec       = defaultUpdatesPerSec,
    seedOffset          = defaultSeedOffset,
    pinnedTargetIds     = defaultPinnedTargetIds,
    steadyTopEndEpochMs = null
} = {}) {
    if (!Array.isArray(tickTimestamps) || tickTimestamps.length === 0 || !Array.isArray(visibleRowSnapshots) || visibleRowSnapshots.length === 0) {
        return {
            totalUpdates                  : 0,
            visibleRowUpdateCount         : 0,
            visibleRowUpdatePct           : 0,
            steadyTopTotalUpdates         : 0,
            steadyTopVisibleRowUpdateCount: 0,
            steadyTopVisibleRowUpdatePct  : 0
        };
    }

    const generator = createStreamTickGenerator({
        amountRows,
        hz,
        updatesPerSec,
        seedOffset,
        pinnedTargetIds
    });

    const snapshots = [...visibleRowSnapshots]
        .filter(s => typeof s?.at === 'number' && Array.isArray(s?.ids))
        .sort((a, b) => a.at - b.at)
        .map(s => ({at: s.at, idSet: new Set(s.ids)}));

    if (snapshots.length === 0) {
        return {
            totalUpdates                  : 0,
            visibleRowUpdateCount         : 0,
            visibleRowUpdatePct           : 0,
            steadyTopTotalUpdates         : 0,
            steadyTopVisibleRowUpdateCount: 0,
            steadyTopVisibleRowUpdatePct  : 0
        };
    }

    const dueByTick    = new Map();
    let maxEmittedTick = 0;
    for (const entry of tickTimestamps) {
        if (typeof entry?.tickId === 'number' && typeof entry?.dueEpochMs === 'number') {
            dueByTick.set(entry.tickId, entry.dueEpochMs);
            if (entry.tickId > maxEmittedTick) {
                maxEmittedTick = entry.tickId;
            }
        }
    }

    let snapIdx                        = 0,
        totalUpdates                   = 0,
        visibleRowUpdateCount          = 0,
        steadyTopTotalUpdates          = 0,
        steadyTopVisibleRowUpdateCount = 0;

    for (let tickId = 1; tickId <= maxEmittedTick; tickId++) {
        const tick  = generator.nextTick();
        const dueAt = dueByTick.get(tickId);

        if (typeof dueAt === 'number') {
            while (snapIdx + 1 < snapshots.length && snapshots[snapIdx + 1].at <= dueAt) {
                snapIdx++;
            }
        }

        const visibleSet = snapshots[snapIdx].idSet;
        let hits = 0;
        for (const id of tick.keys) {
            if (visibleSet.has(id)) {
                hits++;
            }
        }

        totalUpdates += tick.keys.length;
        visibleRowUpdateCount += hits;

        if (typeof steadyTopEndEpochMs === 'number' && typeof dueAt === 'number' && dueAt <= steadyTopEndEpochMs) {
            steadyTopTotalUpdates += tick.keys.length;
            steadyTopVisibleRowUpdateCount += hits;
        }
    }

    return {
        totalUpdates,
        visibleRowUpdateCount,
        visibleRowUpdatePct           : totalUpdates > 0 ? Math.round((visibleRowUpdateCount / totalUpdates) * 10000) / 100 : 0,
        steadyTopTotalUpdates,
        steadyTopVisibleRowUpdateCount,
        steadyTopVisibleRowUpdatePct  : steadyTopTotalUpdates > 0
            ? Math.round((steadyTopVisibleRowUpdateCount / steadyTopTotalUpdates) * 10000) / 100
            : 0
    };
}

/**
 * @summary Summarizes RAF frame intervals (`ms`), Long Tasks, and tick-to-paint latencies using the shared
 * `percentile()` primitive from `tests/utils/stats.mjs`.
 * @param {Object} [raw]
 * @param {Number[]} [raw.frameIntervalsMs=[]]
 * @param {Number[]} [raw.longTaskDurationsMs=[]]
 * @param {Number[]} [raw.updateToPaintLatenciesMs=[]]
 * @param {Number} [raw.droppedFrameThresholdMs=33.3]
 * @returns {Object}
 */
export function summarizeStreamMetrics({
    frameIntervalsMs         = [],
    longTaskDurationsMs      = [],
    updateToPaintLatenciesMs = [],
    droppedFrameThresholdMs  = 33.3
} = {}) {
    const totalFrameDurationMs = frameIntervalsMs.reduce((sum, dt) => sum + dt, 0),
          averageFps           = totalFrameDurationMs > 0
              ? Math.round((frameIntervalsMs.length / (totalFrameDurationMs / 1000)) * 100) / 100
              : 0,
          droppedFrames        = frameIntervalsMs.filter(dt => dt > droppedFrameThresholdMs).length,
          droppedFramePct      = frameIntervalsMs.length > 0
              ? Math.round((droppedFrames / frameIntervalsMs.length) * 10000) / 100
              : 0,
          longTaskTbtMs        = Math.round(
              longTaskDurationsMs.reduce((sum, d) => sum + Math.max(0, d - 50), 0) * 100
          ) / 100,
          maxLongTaskMs        = longTaskDurationsMs.length > 0
              ? Math.round(Math.max(...longTaskDurationsMs) * 100) / 100
              : 0;

    return {
        frameCount            : frameIntervalsMs.length,
        averageFps,
        p50RafIntervalMs      : round2(percentile(frameIntervalsMs, 50)),
        p95RafIntervalMs      : round2(percentile(frameIntervalsMs, 95)),
        p99RafIntervalMs      : round2(percentile(frameIntervalsMs, 99)),
        maxRafIntervalMs      : frameIntervalsMs.length > 0 ? Math.round(Math.max(...frameIntervalsMs) * 100) / 100 : null,
        droppedFrameThresholdMs,
        droppedFrames,
        droppedFramePct,
        longTaskCount         : longTaskDurationsMs.length,
        longTaskTotalBlockMs  : longTaskTbtMs,
        maxLongTaskMs,
        updateToPaintSamples  : updateToPaintLatenciesMs.length,
        updateToPaintP50Ms    : round2(percentile(updateToPaintLatenciesMs, 50)),
        updateToPaintP95Ms    : round2(percentile(updateToPaintLatenciesMs, 95)),
        updateToPaintMaxMs    : updateToPaintLatenciesMs.length > 0
            ? Math.round(Math.max(...updateToPaintLatenciesMs) * 100) / 100
            : null
    };
}

/**
 * @summary Verifies that Neo and React executed identical step counts across all four workload phases
 * in every pair and matched the planned schedule.
 * @param {Object[]} pairData
 * @param {{steadyTop: Number, rapidScrollDown: Number, rapidScrollUp: Number, filterAndSettle: Number, total: Number}} expectedStepCounts
 * @returns {{
 *   expected: Object,
 *   matched: Boolean,
 *   mismatches: String[],
 *   perPair: Object[]
 * }}
 */
export function evaluatePhaseStepParity(pairData, expectedStepCounts) {
    const mismatches = [];
    const perPair    = [];

    for (const entry of pairData) {
        const pairNum    = entry.pair;
        const neoSteps   = entry.neo?.phaseStepCounts ?? null;
        const reactSteps = entry.react?.phaseStepCounts ?? null;
        let pairMatched  = Boolean(neoSteps && reactSteps);

        for (const phaseName of LIVE_STREAM_PHASE_NAMES) {
            const exp   = expectedStepCounts?.[phaseName];
            const nVal  = neoSteps?.[phaseName];
            const rVal  = reactSteps?.[phaseName];

            if (nVal !== rVal) {
                pairMatched = false;
                mismatches.push(`pair ${pairNum} phase "${phaseName}" step mismatch (Neo=${nVal ?? 'missing'} vs React=${rVal ?? 'missing'})`);
            } else if (typeof exp === 'number' && nVal !== exp) {
                pairMatched = false;
                mismatches.push(`pair ${pairNum} phase "${phaseName}" step count ${nVal} !== expected ${exp}`);
            }
        }

        perPair.push({
            pair   : pairNum,
            matched: pairMatched,
            neo    : neoSteps ? {...neoSteps} : null,
            react  : reactSteps ? {...reactSteps} : null
        });
    }

    return {
        expected: {...expectedStepCounts},
        matched : mismatches.length === 0 && perPair.length > 0,
        mismatches,
        perPair
    };
}

/**
 * @summary Evaluates fixed-rate stream throughput as a pass/fail check rather than a scored race,
 * confirming both arms delivered all expected updates, applied 100%, drained to zero pending, and
 * sustained at least `minRateRatio * targetUpdatesPerSec` over active stream time.
 * @param {Object[]} pairData
 * @param {Object} [options]
 * @param {Number} [options.targetUpdatesPerSec=defaultUpdatesPerSec]
 * @param {Number} [options.minRateRatio=0.95]
 * @returns {{
 *   passed: Boolean,
 *   targetUpdatesPerSec: Number,
 *   minRateRatio: Number,
 *   minRequiredUpdatesPerSec: Number,
 *   neo: Object,
 *   react: Object,
 *   failures: String[]
 * }}
 */
export function evaluateThroughputCheck(pairData, {
    targetUpdatesPerSec = defaultUpdatesPerSec,
    minRateRatio        = 0.95
} = {}) {
    const minRequiredUpdatesPerSec = Math.round(targetUpdatesPerSec * minRateRatio * 100) / 100;
    const failures                 = [];

    const evalSide = (arm) => {
        const rates               = [];
        let allDeliveredAndDrained = true;
        let sidePassed             = Array.isArray(pairData) && pairData.length > 0;

        for (const entry of pairData) {
            const delivery = entry?.[arm]?.streamDelivery;
            if (!delivery) {
                allDeliveredAndDrained = false;
                sidePassed             = false;
                failures.push(`pair ${entry.pair} ${arm} missing streamDelivery telemetry`);
                continue;
            }

            const rate = delivery.effectiveUpdatesPerSec;
            if (typeof rate === 'number' && Number.isFinite(rate)) {
                rates.push(rate);
            }

            const deliveredOk = delivery.expectedUpdates > 0
                && delivery.delivered === delivery.expectedUpdates
                && delivery.applied === delivery.delivered
                && delivery.pendingAfterDrain === 0;

            if (!deliveredOk) {
                allDeliveredAndDrained = false;
                sidePassed             = false;
                failures.push(
                    `pair ${entry.pair} ${arm} delivery/drain check failed ` +
                    `(expected=${delivery.expectedUpdates}, delivered=${delivery.delivered}, applied=${delivery.applied}, pendingAfterDrain=${delivery.pendingAfterDrain})`
                );
            }

            if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < minRequiredUpdatesPerSec) {
                sidePassed = false;
                failures.push(
                    `pair ${entry.pair} ${arm} throughput ${rate ?? 'missing'} updates/s < required ${minRequiredUpdatesPerSec} updates/s`
                );
            }
        }

        return {
            passed                 : sidePassed,
            allDeliveredAndDrained,
            medianUpdatesPerSec    : round2(median(rates)),
            minUpdatesPerSec       : rates.length > 0 ? round2(Math.min(...rates)) : null,
            maxUpdatesPerSec       : rates.length > 0 ? round2(Math.max(...rates)) : null
        };
    };

    const neo   = evalSide('neo');
    const react = evalSide('react');

    return {
        passed: neo.passed && react.passed && failures.length === 0,
        targetUpdatesPerSec,
        minRateRatio,
        minRequiredUpdatesPerSec,
        neo,
        react,
        failures
    };
}

/**
 * @summary Summarizes emitted ticks, rendered ticks reaching the screen, counted latency ticks,
 * and visible-row update coverage across pairs for both arms.
 * @param {Object[]} pairData
 * @param {Number[]} phaseOffsetsMs
 * @returns {Object}
 */
export function summarizeStreamAccounting(pairData, phaseOffsetsMs = []) {
    const summarizeArm = (arm) => {
        const runs = pairData.map(p => p?.[arm]).filter(Boolean);
        return {
            emittedTicksMedian                 : round2(median(runs.map(r => r.tickAccounting?.emittedTicks))),
            renderedTicksMedian                : round2(median(runs.map(r => r.tickAccounting?.renderedTicks))),
            renderedTickPctMedian              : round2(median(runs.map(r => r.tickAccounting?.renderedTickPct))),
            countedTicksMedian                 : round2(median(runs.map(r => r.tickAccounting?.countedTicks))),
            visibleRowUpdateCountMedian        : round2(median(runs.map(r => r.visibleRowUpdates?.visibleRowUpdateCount))),
            visibleRowUpdatePctMedian          : round2(median(runs.map(r => r.visibleRowUpdates?.visibleRowUpdatePct))),
            steadyTopVisibleRowUpdatePctMedian : round2(median(runs.map(r => r.visibleRowUpdates?.steadyTopVisibleRowUpdatePct)))
        };
    };

    return {
        phaseOffsetsMs: [...phaseOffsetsMs],
        neo           : summarizeArm('neo'),
        react         : summarizeArm('react')
    };
}

/**
 * @summary Builds the primary paired Neo-vs-React comparison summaries from pair results.
 * @param {Object[]} pairData
 * @param {Number} plannedPairs
 * @returns {Object[]}
 */
export function buildLiveStreamMetrics(pairData, plannedPairs) {
    return LIVE_STREAM_METRIC_SPECS.map(spec => pairedComparisonSummary(
        pairData.map(p => ({
            neo  : p.neo ? spec.extract(p.neo) : null,
            react: p.react ? spec.extract(p.react) : null
        })),
        {
            label        : spec.label,
            unit         : spec.unit,
            lowerIsBetter: spec.lowerIsBetter,
            plannedPairs
        }
    ));
}

/**
 * @summary Resolves paired run parameters from environment overrides using publication-compliant defaults.
 * Exploratory overrides remain runnable without altering `LIVE_STREAM_PUBLICATION_POLICY`.
 * @param {Object} [env=process.env]
 * @param {Object} [options]
 * @param {String} [options.repoRoot=process.cwd()]
 * @returns {{
 *   pairs: Number,
 *   durationMs: Number,
 *   warmup: Boolean,
 *   warmupMs: Number,
 *   hz: Number,
 *   updatesPerSec: Number,
 *   maxLoad: Number,
 *   allowBusyHost: Boolean,
 *   outputDir: String,
 *   controlReps: Number
 * }}
 */
export function resolveLiveStreamRunConfig(env = process.env, {repoRoot = process.cwd()} = {}) {
    const pairs         = parsePositiveIntEnv(env.LIVE_STREAM_PAIRS, LIVE_STREAM_PUBLICATION_POLICY.minPairs, 'LIVE_STREAM_PAIRS');
    const durationMs    = parsePositiveIntEnv(env.LIVE_STREAM_DURATION_MS, DEFAULT_LIVE_STREAM_DURATION_MS, 'LIVE_STREAM_DURATION_MS');
    const warmupRaw     = env.LIVE_STREAM_WARMUP?.trim().toLowerCase();
    const warmup        = warmupRaw === undefined || warmupRaw === '' ? true : !['0', 'false', 'no'].includes(warmupRaw);
    const warmupMs      = parsePositiveIntEnv(env.LIVE_STREAM_WARMUP_MS, DEFAULT_LIVE_STREAM_WARMUP_MS, 'LIVE_STREAM_WARMUP_MS');
    const hz            = parsePositiveIntEnv(env.LIVE_STREAM_HZ, defaultStreamHz, 'LIVE_STREAM_HZ');
    const updatesPerSec = parsePositiveIntEnv(env.LIVE_STREAM_UPDATES_PER_SEC, defaultUpdatesPerSec, 'LIVE_STREAM_UPDATES_PER_SEC');
    const maxLoad       = parsePositiveNumberEnv(env.LIVE_STREAM_MAX_LOAD, LIVE_STREAM_PUBLICATION_POLICY.maxLoad, 'LIVE_STREAM_MAX_LOAD');
    const allowBusyHost = isTruthyEnv(env.LIVE_STREAM_ALLOW_BUSY_HOST) || isTruthyEnv(env.ALLOW_BUSY_HOST);
    const controlReps   = parsePositiveIntEnv(env.LIVE_STREAM_CONTROL_REPS, DEFAULT_LIVE_STREAM_CONTROL_REPS, 'LIVE_STREAM_CONTROL_REPS');
    const rawOutDir     = env.LIVE_STREAM_OUTPUT_DIR?.trim();
    const outputDir     = rawOutDir
        ? path.resolve(repoRoot, rawOutDir)
        : path.join(repoRoot, DEFAULT_LIVE_STREAM_OUTPUT_REL_DIR);

    return {
        pairs,
        durationMs,
        warmup,
        warmupMs,
        hz,
        updatesPerSec,
        maxLoad,
        allowBusyHost,
        outputDir,
        controlReps
    };
}

/**
 * @summary Runs the pre-run quiet-host guard using the caller's requested run settings so exploratory
 * overrides (`LIVE_STREAM_MAX_LOAD`, `LIVE_STREAM_ALLOW_BUSY_HOST=1`, or `ALLOW_BUSY_HOST=1`) remain executable
 * while stricter host limits continue to reject busy hosts up front.
 * @param {Object} options
 * @param {{maxLoad: Number, allowBusyHost: Boolean}} options.runConfig
 * @param {Number[]} [options.loadavg=os.loadavg()]
 * @returns {{quiet: Boolean, contaminated: Boolean, publishable: Boolean, maxLoad: Number, loadavg: Number[]}}
 */
export function checkLiveStreamQuietHost({
    runConfig,
    loadavg = os.loadavg()
}) {
    return assertQuietHost({
        maxLoad      : runConfig.maxLoad,
        allowBusyHost: runConfig.allowBusyHost,
        loadavg
    });
}

/**
 * @summary Builds a `live-stream-ticker` benchmark receipt via the shared `buildReceipt` writer while
 * enforcing `LIVE_STREAM_PUBLICATION_POLICY`, phase step-count parity, and the fixed-rate throughput check.
 * @param {Object} options
 * @param {Number} options.pairs
 * @param {Boolean} options.warmup
 * @param {Number} [options.durationMs=DEFAULT_LIVE_STREAM_DURATION_MS]
 * @param {Object|null} options.parity
 * @param {Object[]} options.metrics
 * @param {Object|null} options.host
 * @param {Object|null} options.quietCheck
 * @param {Object} [options.versions]
 * @param {Object|null} [options.observedVersions=null]
 * @param {String[]} [options.notes=[]]
 * @param {String} [options.generatedAt]
 * @param {Object|null} [options.phaseSummary=null]
 * @param {Object|null} [options.throughputCheck=null]
 * @param {Object|null} [options.streamAccounting=null]
 * @returns {Object}
 */
export function buildLiveStreamReceipt({
    pairs,
    warmup,
    durationMs       = DEFAULT_LIVE_STREAM_DURATION_MS,
    parity,
    metrics,
    host,
    quietCheck,
    versions,
    observedVersions = null,
    notes            = [],
    generatedAt,
    phaseSummary     = null,
    throughputCheck  = null,
    streamAccounting = null
}) {
    const baseReceipt = buildReceipt({
        suite            : 'live-stream-ticker',
        pairs,
        warmup,
        parity,
        metrics,
        host,
        quietCheck,
        versions,
        observedVersions,
        notes,
        generatedAt,
        publicationPolicy: {
            minPairs     : LIVE_STREAM_PUBLICATION_POLICY.minPairs,
            requireWarmup: LIVE_STREAM_PUBLICATION_POLICY.requireWarmup,
            maxLoad      : LIVE_STREAM_PUBLICATION_POLICY.maxLoad
        }
    });

    const policyFailures = [];

    if (durationMs < LIVE_STREAM_PUBLICATION_POLICY.minDurationMs) {
        policyFailures.push(
            `timed stream duration (${durationMs}ms) below publication minimum (${LIVE_STREAM_PUBLICATION_POLICY.minDurationMs}ms)`
        );
    }

    if (phaseSummary && phaseSummary.matched !== true) {
        const detail = Array.isArray(phaseSummary.mismatches) && phaseSummary.mismatches.length > 0
            ? phaseSummary.mismatches.join('; ')
            : 'phase step counts did not match between Neo and React';
        policyFailures.push(`phase step-count mismatch (${detail})`);
    }

    if (throughputCheck && throughputCheck.passed !== true) {
        const detail = Array.isArray(throughputCheck.failures) && throughputCheck.failures.length > 0
            ? throughputCheck.failures.join('; ')
            : 'stream throughput check failed';
        policyFailures.push(`stream throughput check failed (${detail})`);
    }

    const floorFailures = [...baseReceipt.floorFailures, ...policyFailures];

    return {
        ...baseReceipt,
        publishable      : floorFailures.length === 0,
        floorFailures,
        publicationPolicy: {...LIVE_STREAM_PUBLICATION_POLICY},
        ...(phaseSummary ? {phaseSummary} : {}),
        ...(throughputCheck ? {throughputCheck} : {}),
        ...(streamAccounting ? {streamAccounting} : {})
    };
}
