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
import {pairedComparisonSummary} from '../utils/stats.mjs';

/**
 * @module tests/suites/multi-window-receipt
 * @summary Run-configuration parser, fixed publication policy, single-row-per-question metric definitions,
 * and receipt builder for the Multi-Window Shared-State Sync benchmark suite.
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
 * @summary Window process arrangements benchmarked symmetrically on both Neo and React.
 * - `popup`: Window 2 opened via `window.open()` (same renderer process / shared V8 isolate).
 * - `independent`: Window 2 opened directly by its own URL via `context.newPage()` (separate renderer process / distinct V8 isolate).
 * @type {ReadonlyArray<'popup'|'independent'>}
 */
export const MULTI_WINDOW_WINDOW_ARRANGEMENTS = Object.freeze(['popup', 'independent']);

const ARRANGEMENT_LABELS = Object.freeze({
    popup      : 'popup, same-process',
    independent: 'independent, separate-process'
});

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
 * @summary Primary receipt metric specifications — exactly one row per distinct benchmark question
 * (four unified post-paint sync actions + one settled post-GC isolate-deduplicated JS heap metric)
 * for each of the two measured window process arrangements (`popup` and `independent`).
 * Secondary diagnostics belong in `multi-window-details.json`, never in the primary win/loss table.
 * @type {ReadonlyArray<Object>}
 */
export const MULTI_WINDOW_PRIMARY_METRIC_SPECS = Object.freeze(
    MULTI_WINDOW_WINDOW_ARRANGEMENTS.flatMap(arrangement => {
        const suffix = ARRANGEMENT_LABELS[arrangement];
        return [
            Object.freeze({
                arrangement,
                question     : 'single-row-edit',
                label        : `Single-row edit post-paint latency (${suffix})`,
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : run => run.scenarios.singleRowEdit.paintLatencyMs.median
            }),
            Object.freeze({
                arrangement,
                question     : 'bulk-batch-1000',
                label        : `Bulk 1,000-row post-paint latency (${suffix})`,
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : run => run.scenarios.bulkBatch1000.paintLatencyMs.median
            }),
            Object.freeze({
                arrangement,
                question     : 'filter-region',
                label        : `Filter (ALL -> EMEA) post-paint latency (${suffix})`,
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : run => run.scenarios.filterRegion.paintLatencyMs.median
            }),
            Object.freeze({
                arrangement,
                question     : 'sort-notional',
                label        : `Sort (id:ASC -> notional:DESC) post-paint latency (${suffix})`,
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : run => run.scenarios.sortNotional.paintLatencyMs.median
            }),
            Object.freeze({
                arrangement,
                question     : 'settled-js-heap',
                label        : `Settled post-GC JS heap (${suffix})`,
                unit         : 'MiB',
                lowerIsBetter: true,
                extract      : run => run.heap.postWorkloadSettled.deduplicatedUsedMiB
            })
        ];
    })
);

/**
 * @summary Secondary diagnostic metric specifications recorded only in `multi-window-details.json`
 * (DOM-valid sub-timings, Long Task blocking, per-window RAF deltas, and unforced heap checkpoints).
 * @type {ReadonlyArray<Object>}
 */
export const MULTI_WINDOW_SECONDARY_METRIC_SPECS = Object.freeze(
    MULTI_WINDOW_WINDOW_ARRANGEMENTS.flatMap(arrangement => {
        const suffix = ARRANGEMENT_LABELS[arrangement];
        return [
            Object.freeze({
                arrangement,
                label        : `Single-row edit DOM-valid latency (${suffix})`,
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : run => run.scenarios.singleRowEdit.syncLatencyMs.median
            }),
            Object.freeze({
                arrangement,
                label        : `Bulk 1,000-row DOM-valid latency (${suffix})`,
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : run => run.scenarios.bulkBatch1000.syncLatencyMs.median
            }),
            Object.freeze({
                arrangement,
                label        : `Bulk 1,000-row combined Long Task blocking (${suffix})`,
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : run => run.scenarios.bulkBatch1000.combinedLongTaskBlockingMs.mean
            }),
            Object.freeze({
                arrangement,
                label        : `Filter (ALL -> EMEA) DOM-valid latency (${suffix})`,
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : run => run.scenarios.filterRegion.syncLatencyMs.median
            }),
            Object.freeze({
                arrangement,
                label        : `Sort (id:ASC -> notional:DESC) DOM-valid latency (${suffix})`,
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : run => run.scenarios.sortNotional.syncLatencyMs.median
            }),
            Object.freeze({
                arrangement,
                label        : `Sort combined Long Task blocking (${suffix})`,
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : run => run.scenarios.sortNotional.combinedLongTaskBlockingMs.mean
            }),
            Object.freeze({
                arrangement,
                label        : `Sort Window 1 max RAF delta (${suffix})`,
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : run => run.scenarios.sortNotional.window1MaxRafDeltaMs.median
            }),
            Object.freeze({
                arrangement,
                label        : `Sort Window 2 max RAF delta (${suffix})`,
                unit         : 'ms',
                lowerIsBetter: true,
                extract      : run => run.scenarios.sortNotional.window2MaxRafDeltaMs.median
            }),
            Object.freeze({
                arrangement,
                label        : `Initial unforced JS heap (${suffix})`,
                unit         : 'MiB',
                lowerIsBetter: true,
                extract      : run => run.heap.initialUnforced.deduplicatedUsedMiB
            }),
            Object.freeze({
                arrangement,
                label        : `Post-workload unforced JS heap (${suffix})`,
                unit         : 'MiB',
                lowerIsBetter: true,
                extract      : run => run.heap.postWorkloadUnforced.deduplicatedUsedMiB
            })
        ];
    })
);

/**
 * @summary Builds paired comparison summaries for a list of metric specs over structured multi-arrangement pair data.
 * @param {Object[]} pairData
 * @param {Number} plannedPairs
 * @param {ReadonlyArray<Object>} specs
 * @returns {Object[]}
 */
function buildMetricsFromSpecs(pairData, plannedPairs, specs) {
    return specs.map(spec => pairedComparisonSummary(
        pairData.map(pair => {
            const bucket = pair?.arrangements?.[spec.arrangement];
            return {
                neo  : bucket?.neo ? spec.extract(bucket.neo) : null,
                react: bucket?.react ? spec.extract(bucket.react) : null
            };
        }),
        {
            label        : spec.label,
            unit         : spec.unit,
            lowerIsBetter: spec.lowerIsBetter,
            plannedPairs
        }
    ));
}

/**
 * @summary Builds the primary receipt metric rows (one row per distinct question per window arrangement).
 * @param {Object[]} pairData
 * @param {Number} plannedPairs
 * @returns {Object[]}
 */
export function buildMultiWindowMetrics(pairData, plannedPairs) {
    return buildMetricsFromSpecs(pairData, plannedPairs, MULTI_WINDOW_PRIMARY_METRIC_SPECS);
}

/**
 * @summary Builds the secondary diagnostic metric rows stored exclusively in `multi-window-details.json`.
 * @param {Object[]} pairData
 * @param {Number} plannedPairs
 * @returns {Object[]}
 */
export function buildMultiWindowSecondaryMetrics(pairData, plannedPairs) {
    return buildMetricsFromSpecs(pairData, plannedPairs, MULTI_WINDOW_SECONDARY_METRIC_SPECS);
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
    const allowBusyHost = isTruthyEnv(env.MULTI_WINDOW_ALLOW_BUSY_HOST);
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
 * @summary Builds a `multi-window-sync` benchmark receipt by delegating directly to the shared `buildReceipt`
 * writer with `publicationPolicy: MULTI_WINDOW_PUBLICATION_POLICY`.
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
    return buildReceipt({
        suite            : 'multi-window-sync',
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
        publicationPolicy: MULTI_WINDOW_PUBLICATION_POLICY
    });
}
