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
 * @summary Neutrally compares paired Neo and React sample distributions, reporting both summaries,
 * exact median delta (`neo.median - react.median`), median ratio (`neo.median / react.median`),
 * and explicit winner (`'neo' | 'react' | 'tie' | null`) so losses always stand beside wins.
 * @param {Number[]} neoValues
 * @param {Number[]} reactValues
 * @param {Object} [options]
 * @param {Boolean} [options.lowerIsBetter=true] True for latency/memory/blocking metrics; false for FPS/throughput.
 * @param {String} [options.unit='ms'] Display unit label.
 * @param {String} [options.label=''] Metric display name.
 * @returns {{
 *   label: String,
 *   unit: String,
 *   lowerIsBetter: Boolean,
 *   neo: ReturnType<typeof summarizeSamples>,
 *   react: ReturnType<typeof summarizeSamples>,
 *   deltaMedian: Number|null,
 *   ratio: Number|null,
 *   winner: 'neo'|'react'|'tie'|null
 * }}
 */
export function pairedComparisonSummary(neoValues, reactValues, {
    lowerIsBetter = true,
    unit          = 'ms',
    label         = ''
} = {}) {
    const neo   = summarizeSamples(neoValues);
    const react = summarizeSamples(reactValues);

    let deltaMedian = null;
    let ratio       = null;
    let winner      = null;

    if (neo.median !== null && react.median !== null) {
        deltaMedian = neo.median - react.median;
        if (react.median !== 0) {
            ratio = neo.median / react.median;
        } else {
            ratio = neo.median === 0 ? 1 : null;
        }

        if (neo.median === react.median) {
            winner = 'tie';
        } else if (lowerIsBetter) {
            winner = neo.median < react.median ? 'neo' : 'react';
        } else {
            winner = neo.median > react.median ? 'neo' : 'react';
        }
    }

    return {
        label,
        unit,
        lowerIsBetter: Boolean(lowerIsBetter),
        neo,
        react,
        deltaMedian,
        ratio,
        winner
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
