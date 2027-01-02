import os from 'node:os';
import {
    assertQuietHost,
    buildReceipt,
    DEFAULT_MAX_LOAD
} from '../utils/receipt-writer.mjs';

/**
 * @module tests/suites/canvas-grid-receipt
 * @summary Run-configuration parser, fixed publication policy, and receipt builder for the
 * OffscreenCanvas + 100k Grid contention suite. Keeps exploratory environment overrides usable
 * while enforcing the canvas comparison's publication conditions independently of requested run settings.
 */

/**
 * @summary Fixed publication conditions for the OffscreenCanvas + 100k Grid comparison:
 * at least 5 alternating pairs, warm-up enabled, and 1-minute host load average <= 4
 * (while preserving any stricter requested host limit via `Math.min(requestedMaxLoad, maxLoad)`).
 * @type {Readonly<{minPairs: Number, requireWarmup: Boolean, maxLoad: Number}>}
 */
export const CANVAS_GRID_PUBLICATION_POLICY = Object.freeze({
    minPairs     : 5,
    requireWarmup: true,
    maxLoad      : DEFAULT_MAX_LOAD
});

/**
 * @summary Parses a positive integer environment override with a default fallback.
 * @param {String|undefined} raw
 * @param {Number} fallback
 * @param {String} name
 * @returns {Number}
 */
function parsePositiveIntEnv(raw, fallback, name) {
    if (raw === undefined || raw === '') return fallback;
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new RangeError(`${name} must be a positive integer, got "${raw}".`);
    }
    return parsed;
}

/**
 * @summary Parses a positive finite numeric environment override with a default fallback.
 * @param {String|undefined} raw
 * @param {Number} fallback
 * @param {String} name
 * @returns {Number}
 */
function parsePositiveNumberEnv(raw, fallback, name) {
    if (raw === undefined || raw === '') return fallback;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new RangeError(`${name} must be a positive finite number, got "${raw}".`);
    }
    return parsed;
}

/**
 * @summary Resolves paired run parameters from environment overrides using publication-compliant defaults.
 * Exploratory overrides remain runnable without altering `CANVAS_GRID_PUBLICATION_POLICY`.
 * @param {Object} [env=process.env]
 * @returns {{pairs: Number, warmup: Boolean, maxLoad: Number, allowBusyHost: Boolean}}
 */
export function resolveCanvasGridRunConfig(env = process.env) {
    const pairs         = parsePositiveIntEnv(env.CANVAS_GRID_PAIRS, CANVAS_GRID_PUBLICATION_POLICY.minPairs, 'CANVAS_GRID_PAIRS');
    const warmupRaw     = env.CANVAS_GRID_WARMUP?.trim().toLowerCase();
    const warmup        = warmupRaw === undefined || warmupRaw === '' ? true : !['0', 'false', 'no'].includes(warmupRaw);
    const maxLoad       = parsePositiveNumberEnv(env.CANVAS_GRID_MAX_LOAD, CANVAS_GRID_PUBLICATION_POLICY.maxLoad, 'CANVAS_GRID_MAX_LOAD');
    const busyRaw       = env.CANVAS_GRID_ALLOW_BUSY_HOST?.trim().toLowerCase();
    const allowBusyHost = busyRaw === '1' || busyRaw === 'true' || busyRaw === 'yes';

    return {pairs, warmup, maxLoad, allowBusyHost};
}

/**
 * @summary Runs the pre-run quiet-host guard using the caller's requested run settings so exploratory
 * overrides (`CANVAS_GRID_MAX_LOAD` or `CANVAS_GRID_ALLOW_BUSY_HOST=1`) remain executable while stricter
 * host limits continue to reject busy hosts up front.
 * @param {Object} options
 * @param {{maxLoad: Number, allowBusyHost: Boolean}} options.runConfig
 * @param {Number[]} [options.loadavg=os.loadavg()]
 * @returns {{quiet: Boolean, contaminated: Boolean, publishable: Boolean, maxLoad: Number, loadavg: Number[]}}
 */
export function checkCanvasGridQuietHost({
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
 * @summary Builds a `canvas-grid` benchmark receipt via the shared `buildReceipt` writer while always
 * enforcing `CANVAS_GRID_PUBLICATION_POLICY` independently of the requested run settings.
 * @param {Object} options
 * @param {Number} options.pairs
 * @param {Boolean} options.warmup
 * @param {Object|null} options.parity
 * @param {Object[]} options.metrics
 * @param {Object|null} options.host
 * @param {Object|null} options.quietCheck
 * @param {Object} [options.versions]
 * @param {Object|null} [options.observedVersions=null]
 * @param {String[]} [options.notes=[]]
 * @param {String} [options.generatedAt]
 * @returns {Object}
 */
export function buildCanvasGridReceipt({
    pairs,
    warmup,
    parity,
    metrics,
    host,
    quietCheck,
    versions,
    observedVersions = null,
    notes            = [],
    generatedAt
}) {
    return buildReceipt({
        suite            : 'canvas-grid',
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
        publicationPolicy: CANVAS_GRID_PUBLICATION_POLICY
    });
}
