import os   from 'node:os';
import path from 'node:path';
import {
    assertQuietHost,
    buildReceipt,
    DEFAULT_MAX_LOAD,
    isTruthyEnv,
    parsePositiveIntEnv,
    parsePositiveNumberEnv
} from '../utils/receipt-writer.mjs';

/**
 * @module tests/suites/local-first-receipt
 * @summary Run-configuration parser, fixed publication policy, and receipt builder for the
 * Local-First Cold-Restart & Offline IndexedDB benchmark suite. Reuses shared environment-parsing
 * and publication-policy gating directly from `tests/utils/receipt-writer.mjs`.
 */

/**
 * @summary Default gitignored output directory relative to the repository root so local runs never overwrite `reports/`.
 * @type {String}
 */
export const DEFAULT_LOCAL_FIRST_OUTPUT_REL_DIR = path.join('test-results', 'local-first');

/**
 * @summary Fixed publication conditions for the Local-First Cold-Restart & Offline IndexedDB comparison:
 * at least 5 alternating pairs, warm-up enabled, and 1-minute host load average <= 4
 * (while preserving any stricter requested host limit via `Math.min(requestedMaxLoad, maxLoad)`).
 * @type {Readonly<{minPairs: Number, requireWarmup: Boolean, maxLoad: Number}>}
 */
export const LOCAL_FIRST_PUBLICATION_POLICY = Object.freeze({
    minPairs     : 5,
    requireWarmup: true,
    maxLoad      : DEFAULT_MAX_LOAD
});

/**
 * @summary Absolute timing tolerance (in ms) within which paired latency differences in the Local-First
 * suite are scored as ties rather than spurious sub-millisecond wins or losses.
 * @type {Number}
 */
export const LOCAL_FIRST_TIMING_TIE_TOLERANCE_MS = 1;

/**
 * @summary Honest opening-paragraph context explaining the current full-50k cold-start bottleneck on both arms,
 * naming viewport-first painting as the next optimization step for both comparators, and disclosing that the
 * 25 sequential frame-paced edits end near 25 × 16.67 ms on both sides and cannot tell them apart once each
 * edit completes inside one frame.
 * @type {String}
 */
export const LOCAL_FIRST_COLD_START_OPENING_NOTE =
    'Under the current full-dataset cold load, both apps wait until all 50,000 rows are read from IndexedDB before painting (where React wins cold start); painting the first ~40 viewport rows first is the next step for both sides. Because each of the 25 sequential offline edits waits for a painted frame before dispatching the next, both arms are paced by the 60 Hz display cadence (~25 × 16.67 ms) and that total cannot tell them apart once each edit finishes inside one frame.';

/**
 * @summary Resolves paired run parameters from environment overrides using publication-compliant defaults.
 * Exploratory overrides remain runnable without altering `LOCAL_FIRST_PUBLICATION_POLICY`.
 * @param {Object} [env=process.env]
 * @param {Object} [options]
 * @param {String} [options.repoRoot=process.cwd()]
 * @returns {{
 *   pairs: Number,
 *   warmup: Boolean,
 *   maxLoad: Number,
 *   allowBusyHost: Boolean,
 *   outputDir: String
 * }}
 */
export function resolveLocalFirstRunConfig(env = process.env, {repoRoot = process.cwd()} = {}) {
    const pairs         = parsePositiveIntEnv(env.LOCAL_FIRST_PAIRS, LOCAL_FIRST_PUBLICATION_POLICY.minPairs, 'LOCAL_FIRST_PAIRS');
    const warmupRaw     = env.LOCAL_FIRST_WARMUP?.trim().toLowerCase();
    const warmup        = warmupRaw === undefined || warmupRaw === '' ? true : !['0', 'false', 'no'].includes(warmupRaw);
    const maxLoad       = parsePositiveNumberEnv(env.LOCAL_FIRST_MAX_LOAD, LOCAL_FIRST_PUBLICATION_POLICY.maxLoad, 'LOCAL_FIRST_MAX_LOAD');
    const allowBusyHost = isTruthyEnv(env.LOCAL_FIRST_ALLOW_BUSY_HOST) || isTruthyEnv(env.ALLOW_BUSY_HOST);
    const rawOutDir     = env.LOCAL_FIRST_OUTPUT_DIR?.trim();
    const outputDir     = rawOutDir
        ? path.resolve(repoRoot, rawOutDir)
        : path.join(repoRoot, DEFAULT_LOCAL_FIRST_OUTPUT_REL_DIR);

    return {pairs, warmup, maxLoad, allowBusyHost, outputDir};
}

/**
 * @summary Runs the pre-run quiet-host guard using the caller's requested run settings so exploratory
 * overrides (`LOCAL_FIRST_MAX_LOAD`, `LOCAL_FIRST_ALLOW_BUSY_HOST=1`, or `ALLOW_BUSY_HOST=1`) remain
 * executable while stricter host limits continue to reject busy hosts up front.
 * @param {Object} options
 * @param {{maxLoad: Number, allowBusyHost: Boolean}} options.runConfig
 * @param {Number[]} [options.loadavg=os.loadavg()]
 * @returns {{quiet: Boolean, contaminated: Boolean, publishable: Boolean, maxLoad: Number, loadavg: Number[]}}
 */
export function checkLocalFirstQuietHost({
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
 * @summary Builds a `local-first-idb` benchmark receipt by delegating directly to the shared `buildReceipt`
 * writer with `publicationPolicy: LOCAL_FIRST_PUBLICATION_POLICY` and the opening cold-start disclosure note.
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
 * @param {String|null} [options.openingNote=LOCAL_FIRST_COLD_START_OPENING_NOTE]
 * @param {String} [options.generatedAt]
 * @returns {Object}
 */
export function buildLocalFirstReceipt({
    pairs,
    warmup,
    parity,
    metrics,
    host,
    quietCheck,
    versions,
    observedVersions = null,
    notes            = [],
    openingNote      = LOCAL_FIRST_COLD_START_OPENING_NOTE,
    generatedAt
}) {
    return buildReceipt({
        suite            : 'local-first-idb',
        pairs,
        warmup,
        parity,
        metrics,
        host,
        quietCheck,
        versions,
        observedVersions,
        notes,
        openingNote,
        generatedAt,
        publicationPolicy: LOCAL_FIRST_PUBLICATION_POLICY
    });
}
