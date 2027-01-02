/**
 * @module tests/utils/stats
 * @summary Pure, dependency-free statistical primitives, neutral paired Neo-vs-React comparison summaries,
 * and deterministic alternating paired-run schedules shared across all Epic #44 benchmark suites.
 */

/**
 * @summary Filters an input iterable/array down to sorted finite numeric samples without mutating the caller's array.
 * @param {Number[]} values
 * @returns {Number[]}
 */
function toSortedFinite(values) {
    if (!Array.isArray(values) || values.length === 0) {
        return [];
    }
    return values
        .filter(value => typeof value === 'number' && Number.isFinite(value))
        .sort((a, b) => a - b);
}

/**
 * @summary Computes the R-7 / NumPy linear-interpolation percentile on a pre-sorted non-empty finite array.
 * @param {Number[]} sorted Non-empty ascending array of finite numbers.
 * @param {Number} p Percentile in `[0, 100]`.
 * @returns {Number}
 */
function percentileSorted(sorted, p) {
    if (sorted.length === 1) {
        return sorted[0];
    }
    const rank   = (p / 100) * (sorted.length - 1);
    const lower  = Math.floor(rank);
    const upper  = Math.ceil(rank);
    if (lower === upper) {
        return sorted[lower];
    }
    const weight = rank - lower;
    return sorted[lower] + (sorted[upper] - sorted[lower]) * weight;
}

/**
 * @summary Computes the `p`-th percentile (0..100) using standard R-7 / NumPy linear interpolation.
 * Sorts a copy of finite values and returns `null` (never `NaN`) when no finite values are provided.
 * @param {Number[]} values
 * @param {Number} p Percentile in `[0, 100]`.
 * @returns {Number|null}
 */
export function percentile(values, p) {
    if (typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 100) {
        throw new RangeError(`Percentile p must be a finite number in [0, 100], got ${p}.`);
    }
    const sorted = toSortedFinite(values);
    if (sorted.length === 0) {
        return null;
    }
    return percentileSorted(sorted, p);
}

/**
 * @summary Computes the median (50th percentile) of finite samples, returning `null` on empty input.
 * @param {Number[]} values
 * @returns {Number|null}
 */
export function median(values) {
    return percentile(values, 50);
}

/**
 * @summary Computes the arithmetic mean of finite samples, returning `null` on empty input.
 * @param {Number[]} values
 * @returns {Number|null}
 */
export function mean(values) {
    const sorted = toSortedFinite(values);
    if (sorted.length === 0) {
        return null;
    }
    let sum = 0;
    for (const value of sorted) {
        sum += value;
    }
    return sum / sorted.length;
}

/**
 * @summary Computes the interquartile range (`p75 - p25`) of finite samples, returning `null` on empty input.
 * @param {Number[]} values
 * @returns {Number|null}
 */
export function iqr(values) {
    const sorted = toSortedFinite(values);
    if (sorted.length === 0) {
        return null;
    }
    return percentileSorted(sorted, 75) - percentileSorted(sorted, 25);
}

/**
 * @summary Produces a complete null-safe descriptive summary for a set of numeric benchmark samples.
 * @param {Number[]} values
 * @returns {{
 *   count: Number,
 *   min: Number|null,
 *   p25: Number|null,
 *   median: Number|null,
 *   mean: Number|null,
 *   p75: Number|null,
 *   p95: Number|null,
 *   p99: Number|null,
 *   max: Number|null,
 *   iqr: Number|null
 * }}
 */
export function summarizeSamples(values) {
    const sorted = toSortedFinite(values);
    if (sorted.length === 0) {
        return {
            count : 0,
            min   : null,
            p25   : null,
            median: null,
            mean  : null,
            p75   : null,
            p95   : null,
            p99   : null,
            max   : null,
            iqr   : null
        };
    }

    let sum = 0;
    for (const value of sorted) {
        sum += value;
    }

    const p25 = percentileSorted(sorted, 25);
    const p75 = percentileSorted(sorted, 75);

    return {
        count : sorted.length,
        min   : sorted[0],
        p25,
        median: percentileSorted(sorted, 50),
        mean  : sum / sorted.length,
        p75,
        p95   : percentileSorted(sorted, 95),
        p99   : percentileSorted(sorted, 99),
        max   : sorted[sorted.length - 1],
        iqr   : p75 - p25
    };
}

/**
 * @summary Returns true when `value` is a finite numeric measurement.
 * @param {*} value
 * @returns {Boolean}
 */
function isFiniteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value);
}

/**
 * @summary Neutrally compares paired Neo and React observations (`[{neo, react}, ...]`) against the
 * planned pair count. Failed or missing sides stay visible in `failedPairs` and disqualify their pair
 * instead of collapsing silently into an uneven sample pool. Incomplete sets and medians contradicted
 * by pair-level majority (`pairWins`) never declare a winner (`winner: null`).
 * @param {Array<{neo: Number|null|undefined, react: Number|null|undefined}>} pairSamples
 * @param {Object} [options]
 * @param {Number} [options.plannedPairs=pairSamples.length] Total planned pairs expected for a complete comparison.
 * @param {Boolean} [options.lowerIsBetter=true] True for latency/memory/blocking metrics; false for FPS/throughput.
 * @param {String} [options.unit='ms'] Display unit label.
 * @param {String} [options.label=''] Metric display name.
 * @param {Number} [options.tieTolerance=0] Non-negative absolute tolerance within which differences count as ties (neither a win nor a loss).
 * @returns {{
 *   label: String,
 *   unit: String,
 *   lowerIsBetter: Boolean,
 *   plannedPairs: Number,
 *   completePairs: Number,
 *   failedPairs: Array<{pair: Number, neo: Number|null, react: Number|null, missing: String[]}>,
 *   complete: Boolean,
 *   pairWins: {neo: Number, react: Number, ties: Number},
 *   neo: ReturnType<typeof summarizeSamples>,
 *   react: ReturnType<typeof summarizeSamples>,
 *   deltaMedian: Number|null,
 *   ratio: Number|null,
 *   winner: 'neo'|'react'|'tie'|null,
 *   winnerReason: 'complete-consensus'|'tie'|'incomplete-pairs'|'median-pair-disagreement'
 * }}
 */
export function pairedComparisonSummary(pairSamples, {
    plannedPairs,
    lowerIsBetter = true,
    unit          = 'ms',
    label         = '',
    tieTolerance  = 0
} = {}) {
    if (!Array.isArray(pairSamples)) {
        throw new TypeError('pairedComparisonSummary requires an array of {neo, react} pair objects.');
    }

    const targetPairs = plannedPairs === undefined ? pairSamples.length : plannedPairs;
    if (plannedPairs !== undefined && (!Number.isSafeInteger(plannedPairs) || plannedPairs < 1)) {
        throw new RangeError(`plannedPairs must be a positive integer, got ${plannedPairs}.`);
    }
    if (typeof tieTolerance !== 'number' || !Number.isFinite(tieTolerance) || tieTolerance < 0) {
        throw new RangeError(`tieTolerance must be a non-negative finite number, got ${tieTolerance}.`);
    }

    const completeNeo   = [];
    const completeReact = [];
    const failedPairs   = [];
    let   neoAhead      = 0;
    let   reactAhead    = 0;
    let   pairTies      = 0;

    for (let i = 0; i < pairSamples.length; i++) {
        const entry = pairSamples[i];
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
            throw new TypeError(`Pair entry at index ${i} must be a {neo, react} object.`);
        }

        const pair    = i + 1;
        const neoOk   = isFiniteNumber(entry.neo);
        const reactOk = isFiniteNumber(entry.react);

        if (neoOk && reactOk) {
            completeNeo.push(entry.neo);
            completeReact.push(entry.react);

            if (Math.abs(entry.neo - entry.react) <= tieTolerance) {
                pairTies++;
            } else if (lowerIsBetter ? entry.neo < entry.react : entry.neo > entry.react) {
                neoAhead++;
            } else {
                reactAhead++;
            }
        } else {
            const missing = [];
            if (!neoOk) missing.push('neo');
            if (!reactOk) missing.push('react');
            failedPairs.push({
                pair,
                neo  : neoOk ? entry.neo : null,
                react: reactOk ? entry.react : null,
                missing
            });
        }
    }

    for (let pair = pairSamples.length + 1; pair <= targetPairs; pair++) {
        failedPairs.push({
            pair,
            neo    : null,
            react  : null,
            missing: ['neo', 'react']
        });
    }

    const completePairs = completeNeo.length;
    const complete      = targetPairs > 0 && completePairs === targetPairs && failedPairs.length === 0;
    const neo           = summarizeSamples(completeNeo);
    const react         = summarizeSamples(completeReact);

    let deltaMedian  = null;
    let ratio        = null;
    let winner       = null;
    let winnerReason = 'incomplete-pairs';

    if (neo.median !== null && react.median !== null) {
        deltaMedian = neo.median - react.median;
        if (react.median !== 0) {
            ratio = neo.median / react.median;
        } else {
            ratio = neo.median === 0 ? 1 : null;
        }
    }

    if (complete && neo.median !== null && react.median !== null) {
        if (Math.abs(neo.median - react.median) <= tieTolerance) {
            winner       = 'tie';
            winnerReason = 'tie';
        } else {
            const medianLeader = lowerIsBetter
                ? (neo.median < react.median ? 'neo' : 'react')
                : (neo.median > react.median ? 'neo' : 'react');

            if (medianLeader === 'neo' && neoAhead > reactAhead) {
                winner       = 'neo';
                winnerReason = 'complete-consensus';
            } else if (medianLeader === 'react' && reactAhead > neoAhead) {
                winner       = 'react';
                winnerReason = 'complete-consensus';
            } else {
                winner       = null;
                winnerReason = 'median-pair-disagreement';
            }
        }
    }

    return {
        label,
        unit,
        lowerIsBetter: Boolean(lowerIsBetter),
        plannedPairs : targetPairs,
        completePairs,
        failedPairs,
        complete,
        pairWins     : {
            neo  : neoAhead,
            react: reactAhead,
            ties : pairTies
        },
        neo,
        react,
        deltaMedian,
        ratio,
        winner,
        winnerReason
    };
}

/**
 * @summary Builds the deterministic alternating paired-run execution schedule matching `scripts/run-paired-big-data.mjs`:
 * odd pairs execute `['neo', 'react']` and even pairs execute `['react', 'neo']`, tagging each arm entry with `warmup`.
 * @param {Number} [pairs=5] Positive integer count of paired runs.
 * @param {Object} [options]
 * @param {Boolean} [options.warmup=true] Whether each fresh-browser arm executes a discarded warm-up pass first.
 * @returns {Array<{pair: Number, position: Number, runIndex: Number, arm: 'neo'|'react', warmup: Boolean}>}
 */
export function buildAlternatingOrder(pairs = 5, {warmup = true} = {}) {
    if (!Number.isSafeInteger(pairs) || pairs < 1) {
        throw new RangeError(`pairs must be a positive integer, got ${pairs}.`);
    }

    const baseArms = ['neo', 'react'];
    const schedule = [];
    let   runIndex = 0;

    for (let pair = 1; pair <= pairs; pair++) {
        const order = pair % 2 === 1 ? baseArms : [...baseArms].reverse();
        order.forEach((arm, idx) => {
            runIndex++;
            schedule.push({
                pair,
                position: idx + 1,
                runIndex,
                arm,
                warmup: Boolean(warmup)
            });
        });
    }

    return schedule;
}
