import os   from 'node:os';
import path from 'node:path';
import {
    assertQuietHost,
    buildReceipt,
    DEFAULT_MAX_LOAD
} from '../utils/receipt-writer.mjs';

/**
 * @module tests/suites/multi-window-receipt
 * @summary Run-configuration parser, fixed publication policy, and receipt builder for the
 * Multi-Window Shared-State Sync benchmark suite. Keeps exploratory environment overrides usable
 * while enforcing publication conditions independently of requested run settings.
 */

/**
 * @summary Default gitignored output directory relative to the repository root so local runs never overwrite `reports/`.
 * @type {String}
 */
export const DEFAULT_MULTI_WINDOW_OUTPUT_REL_DIR = path.join('test-results', 'multi-window');

/**
 * @summary Default measured sample count per scenario inside each fresh-browser arm run.
 * @type {Number}
 */
export const DEFAULT_MULTI_WINDOW_SAMPLES_PER_ARM = 3;

/**
 * @summary Fixed publication conditions for the Multi-Window Shared-State Sync comparison:
 * at least 5 alternating pairs, warm-up enabled, and 1-minute host load average <= 4
 * (while preserving any stricter requested host limit via `Math.min(requestedMaxLoad, maxLoad)`).
 * @type {Readonly<{minPairs: Number, requireWarmup: Boolean, maxLoad: Number}>}
 */
export const MULTI_WINDOW_PUBLICATION_POLICY = Object.freeze({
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
 * @summary Formats a 1m/5m/15m load-average tuple for floor-failure messages.
 * @param {Number[]|null|undefined} loadavg
 * @returns {String}
 */
function formatLoadAvg(loadavg) {
    if (!Array.isArray(loadavg) || loadavg.length === 0) {
        return '—';
    }
    return loadavg.map(value => (typeof value === 'number' && Number.isFinite(value) ? value.toFixed(2) : '—')).join(' / ');
}

/**
 * @summary Resolves paired run parameters from environment overrides using publication-compliant defaults.
 * Exploratory overrides remain runnable without altering `MULTI_WINDOW_PUBLICATION_POLICY`.
 * @param {Object} [env=process.env]
 * @param {Object} [options]
 * @param {String} [options.repoRoot=process.cwd()]
 * @returns {{
 *   pairs: Number,
 *   samplesPerArm: Number,
 *   warmup: Boolean,
 *   maxLoad: Number,
 *   allowBusyHost: Boolean,
 *   outputDir: String
 * }}
 */
export function resolveMultiWindowRunConfig(env = process.env, {repoRoot = process.cwd()} = {}) {
    const pairs         = parsePositiveIntEnv(env.MULTI_WINDOW_PAIRS, MULTI_WINDOW_PUBLICATION_POLICY.minPairs, 'MULTI_WINDOW_PAIRS');
    const samplesPerArm = parsePositiveIntEnv(env.MULTI_WINDOW_SAMPLES, DEFAULT_MULTI_WINDOW_SAMPLES_PER_ARM, 'MULTI_WINDOW_SAMPLES');
    const warmupRaw     = env.MULTI_WINDOW_WARMUP?.trim().toLowerCase();
    const warmup        = warmupRaw === undefined || warmupRaw === '' ? true : !['0', 'false', 'no'].includes(warmupRaw);
    const maxLoad       = parsePositiveNumberEnv(env.MULTI_WINDOW_MAX_LOAD, MULTI_WINDOW_PUBLICATION_POLICY.maxLoad, 'MULTI_WINDOW_MAX_LOAD');
    const busyRaw       = env.MULTI_WINDOW_ALLOW_BUSY_HOST?.trim().toLowerCase();
    const allowBusyHost = busyRaw === '1' || busyRaw === 'true' || busyRaw === 'yes';
    const rawOutDir     = env.MULTI_WINDOW_OUTPUT_DIR?.trim();
    const outputDir     = rawOutDir
        ? path.resolve(repoRoot, rawOutDir)
        : path.join(repoRoot, DEFAULT_MULTI_WINDOW_OUTPUT_REL_DIR);

    return {pairs, samplesPerArm, warmup, maxLoad, allowBusyHost, outputDir};
}

/**
 * @summary Runs the pre-run quiet-host guard using the caller's requested run settings so exploratory
 * overrides (`MULTI_WINDOW_MAX_LOAD` or `MULTI_WINDOW_ALLOW_BUSY_HOST=1`) remain executable while stricter
 * host limits continue to reject busy hosts up front.
 * @param {Object} options
 * @param {{maxLoad: Number, allowBusyHost: Boolean}} options.runConfig
 * @param {Number[]} [options.loadavg=os.loadavg()]
 * @returns {{quiet: Boolean, contaminated: Boolean, publishable: Boolean, maxLoad: Number, loadavg: Number[]}}
 */
export function checkMultiWindowQuietHost({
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
 * @summary Builds a `multi-window-sync` benchmark receipt via the shared `buildReceipt` writer while always
 * enforcing `MULTI_WINDOW_PUBLICATION_POLICY` independently of the requested run settings so both JSON and
 * Markdown receipts withhold publication on exploratory overrides (fewer than 5 pairs, disabled warm-up,
 * or 1-minute host load exceeding `Math.min(requestedMaxLoad, 4)`).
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
export function buildMultiWindowReceipt({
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
    const baseReceipt = buildReceipt({
        suite           : 'multi-window-sync',
        pairs,
        warmup,
        parity,
        metrics,
        host,
        quietCheck,
        versions,
        observedVersions,
        notes,
        generatedAt
    });

    const policyFailures   = [];
    const requestedMaxLoad = typeof quietCheck?.maxLoad === 'number' && Number.isFinite(quietCheck.maxLoad) && quietCheck.maxLoad > 0
        ? quietCheck.maxLoad
        : MULTI_WINDOW_PUBLICATION_POLICY.maxLoad;
    const effectiveMaxLoad = Math.min(requestedMaxLoad, MULTI_WINDOW_PUBLICATION_POLICY.maxLoad);

    if (pairs < MULTI_WINDOW_PUBLICATION_POLICY.minPairs) {
        policyFailures.push(
            `planned pairs (${pairs}) below publication minimum (${MULTI_WINDOW_PUBLICATION_POLICY.minPairs})`
        );
    }

    if (MULTI_WINDOW_PUBLICATION_POLICY.requireWarmup && !warmup) {
        policyFailures.push('warm-up disabled (publication requires warm-up enabled)');
    }

    const alreadyFlaggedPreRunBusy = baseReceipt.floorFailures.some(msg => msg.startsWith('host busy before run'));
    if (!alreadyFlaggedPreRunBusy) {
        const preLoad = Array.isArray(quietCheck?.loadavg) && typeof quietCheck.loadavg[0] === 'number' && Number.isFinite(quietCheck.loadavg[0])
            ? quietCheck.loadavg
            : (Array.isArray(host?.loadBefore) && typeof host.loadBefore[0] === 'number' && Number.isFinite(host.loadBefore[0])
                ? host.loadBefore
                : null);

        if (preLoad && preLoad[0] > effectiveMaxLoad) {
            policyFailures.push(
                `host busy before run (loadavg=${formatLoadAvg(preLoad)} > publication maxLoad=${effectiveMaxLoad})`
            );
        }
    }

    const alreadyFlaggedPostRunBusy = baseReceipt.floorFailures.some(msg => msg.startsWith('host busy after run'));
    if (!alreadyFlaggedPostRunBusy) {
        if (Array.isArray(host?.loadAfter) && typeof host.loadAfter[0] === 'number' && Number.isFinite(host.loadAfter[0])) {
            if (host.loadAfter[0] > effectiveMaxLoad) {
                policyFailures.push(
                    `host busy after run (loadAfter=${formatLoadAvg(host.loadAfter)} > publication maxLoad=${effectiveMaxLoad})`
                );
            }
        }
    }

    const floorFailures = [...baseReceipt.floorFailures, ...policyFailures];

    return {
        ...baseReceipt,
        publishable      : floorFailures.length === 0,
        floorFailures,
        publicationPolicy: {...MULTI_WINDOW_PUBLICATION_POLICY}
    };
}
