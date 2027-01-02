import {summarizeSamples} from '../../../../tests/utils/stats.mjs';

/**
 * @summary Shared renderer-thread telemetry accumulator for metering rAF callbacks, actual draw submissions,
 * phase progression, and frame-interval summaries backed by `tests/utils/stats.mjs`.
 */

const DROPPED_FRAME_THRESHOLD_MS = 33.3;

/**
 * @summary Rounds a finite number to 2 decimal places.
 * @param {Number|null} value
 * @returns {Number|null}
 */
function round2(value) {
    return typeof value === 'number' && Number.isFinite(value)
        ? Math.round(value * 100) / 100
        : null;
}

/**
 * @summary Projects a shared `summarizeSamples` result into rounded p50/p95/max/mean telemetry statistics.
 * @param {Number[]} values
 * @returns {{count: Number, p50: Number|null, p95: Number|null, max: Number|null, mean: Number|null}}
 */
function formatIntervalSummary(values) {
    const summary = summarizeSamples(values);
    return {
        count: summary.count,
        p50  : round2(summary.median),
        p95  : round2(summary.p95),
        max  : round2(summary.max),
        mean : round2(summary.mean)
    };
}

/**
 * @summary Creates a rendering-thread telemetry collector shared by Neo's Canvas Worker renderer and React's Main Thread canvas loop.
 * @param {String} threadName `'canvas-worker'` or `'main-thread'`
 * @returns {Object}
 */
export function createRendererTelemetry(threadName) {
    let windowStartMs     = performance.now();
    let rafCount          = 0;
    let drawCount         = 0;
    let phaseAdvanceCount = 0;
    let lastRafTs         = null;
    let lastDrawTs        = null;
    let lastFrameIndex    = 0;
    let lastPhase         = 0;
    let frozen            = false;
    let rafIntervals      = [];
    let drawIntervals     = [];
    let drawDurations     = [];

    return {
        /**
         * @summary Resets window counters and starts a clean telemetry measurement interval.
         */
        reset() {
            windowStartMs     = performance.now();
            rafCount          = 0;
            drawCount         = 0;
            phaseAdvanceCount = 0;
            lastRafTs         = null;
            lastDrawTs        = null;
            rafIntervals      = [];
            drawIntervals     = [];
            drawDurations     = [];
        },

        /**
         * @summary Updates frozen draw-state flag (used by negative-control verification while rAF continues ticking).
         * @param {Boolean} nextFrozen
         */
        setFrozen(nextFrozen) {
            frozen = Boolean(nextFrozen);
        },

        /**
         * @summary Records one requestAnimationFrame invocation on the rendering thread.
         * @param {Number} rafTimestamp
         */
        recordRaf(rafTimestamp) {
            const ts = typeof rafTimestamp === 'number' && Number.isFinite(rafTimestamp)
                ? rafTimestamp
                : performance.now();
            rafCount++;
            if (lastRafTs !== null) {
                const delta = ts - lastRafTs;
                if (delta >= 0) {
                    rafIntervals.push(delta);
                }
            }
            lastRafTs = ts;
        },

        /**
         * @summary Records one completed deterministic scene draw submission and phase advancement.
         * @param {Object} data
         * @param {Number} data.drawDurationMs
         * @param {Number} data.frameIndex
         * @param {Number} data.phase
         * @param {Boolean} data.phaseAdvanced
         * @param {Number} [data.completedAt]
         */
        recordDraw({drawDurationMs, frameIndex, phase, phaseAdvanced, completedAt = performance.now()}) {
            drawCount++;
            if (phaseAdvanced) {
                phaseAdvanceCount++;
            }
            if (lastDrawTs !== null) {
                const delta = completedAt - lastDrawTs;
                if (delta >= 0) {
                    drawIntervals.push(delta);
                }
            }
            lastDrawTs     = completedAt;
            lastFrameIndex = frameIndex;
            lastPhase      = phase;
            if (typeof drawDurationMs === 'number' && Number.isFinite(drawDurationMs)) {
                drawDurations.push(drawDurationMs);
            }
        },

        /**
         * @summary Returns an immutable serializable snapshot of rendering-thread metrics.
         * @returns {Object}
         */
        snapshot() {
            const elapsedMs         = Math.max(1, performance.now() - windowStartMs);
            const elapsedSec        = elapsedMs / 1000;
            const droppedRafFrames  = rafIntervals.filter(d => d > DROPPED_FRAME_THRESHOLD_MS).length;
            const droppedDrawFrames = drawIntervals.filter(d => d > DROPPED_FRAME_THRESHOLD_MS).length;

            return {
                thread           : threadName,
                frozen,
                elapsedMs        : round2(elapsedMs),
                rafCount,
                drawCount,
                phaseAdvanceCount,
                frameIndex       : lastFrameIndex,
                phase            : round2(lastPhase),
                effectiveRafFps  : round2(rafCount / elapsedSec),
                effectiveDrawFps : round2(drawCount / elapsedSec),
                droppedRafFrames,
                droppedDrawFrames,
                rafIntervalMs    : formatIntervalSummary(rafIntervals),
                drawIntervalMs   : formatIntervalSummary(drawIntervals),
                drawDurationMs   : formatIntervalSummary(drawDurations)
            };
        }
    };
}
