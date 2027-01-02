import Model from '../../../node_modules/neo.mjs/src/data/Model.mjs';

const
    claudePattern = /claude|anthropic|opus|sonnet|haiku|fable/i,
    geminiPattern = /gemini/i,
    kimiPattern   = /kimi|moonshot/i,
    openaiPattern = /gpt|codex|openai|\bo[134](?:[-.]|$)/i;

/**
 * @summary Represents one folded benchmark cell row from `summary.json` for `Explorer.store.ResultRows`.
 *
 * Captures cell identity (`task`, `arm`, `harness`, `model`, derived `family`), exact run/pass/fail counts,
 * comparability status, spread metrics (`wallTimeMs`, `timeToGreenMs`, `tokens`, `turns`, `costUsd`),
 * pinned `engine` and `skills`, and optional per-run provenance (`runDetails`).
 *
 * @class Explorer.model.ResultRow
 * @extends Neo.data.Model
 */
class ResultRow extends Model {
    static config = {
        /**
         * @member {String} className='Explorer.model.ResultRow'
         * @protected
         */
        className: 'Explorer.model.ResultRow',
        /**
         * @member {Object[]} fields
         */
        fields: [{
            name: 'arm',
            type: 'String'
        }, {
            name: 'comparable',
            type: 'Boolean'
        }, {
            name: 'costDisplay',
            type: 'String'
        }, {
            name: 'costMedian',
            type: 'Float'
        }, {
            name: 'costUsd',
            type: 'Object'
        }, {
            name: 'engine',
            type: 'String'
        }, {
            name: 'failed',
            type: 'Integer'
        }, {
            name: 'family',
            type: 'String'
        }, {
            name: 'harness',
            type: 'String'
        }, {
            name: 'id',
            type: 'String'
        }, {
            name: 'model',
            type: 'String'
        }, {
            name: 'passed',
            type: 'Integer'
        }, {
            name: 'passRateDisplay',
            type: 'String'
        }, {
            name: 'runDetails',
            type: 'Array'
        }, {
            name: 'runs',
            type: 'Integer'
        }, {
            name: 'skills',
            type: 'String'
        }, {
            name: 'statusLabel',
            type: 'String'
        }, {
            name: 'successRate',
            type: 'Float'
        }, {
            name: 'task',
            type: 'String'
        }, {
            name: 'timeToGreenDisplay',
            type: 'String'
        }, {
            name: 'timeToGreenMedian',
            type: 'Float'
        }, {
            name: 'timeToGreenMs',
            type: 'Object'
        }, {
            name: 'tokens',
            type: 'Object'
        }, {
            name: 'tokensDisplay',
            type: 'String'
        }, {
            name: 'tokensMedian',
            type: 'Float'
        }, {
            name: 'turns',
            type: 'Object'
        }, {
            name: 'turnsDisplay',
            type: 'String'
        }, {
            name: 'turnsMedian',
            type: 'Float'
        }, {
            name: 'wallTimeDisplay',
            type: 'String'
        }, {
            name: 'wallTimeMedian',
            type: 'Float'
        }, {
            name: 'wallTimeMs',
            type: 'Object'
        }]
    }

    /**
     * @summary Derives a canonical model family label from a model identifier and harness name.
     * @param {String|null} model   The reported or requested model identifier
     * @param {String|null} harness The benchmark harness identifier
     * @returns {String}
     */
    static deriveFamily(model, harness) {
        let modelText   = String(model   || ''),
            harnessText = String(harness || '');

        if (claudePattern.test(modelText)) {
            return 'Claude'
        }

        if (geminiPattern.test(modelText)) {
            return 'Gemini'
        }

        if (kimiPattern.test(modelText)) {
            return 'Kimi'
        }

        if (openaiPattern.test(modelText)) {
            return 'OpenAI'
        }

        if (claudePattern.test(harnessText)) {
            return 'Claude'
        }

        if (geminiPattern.test(harnessText)) {
            return 'Gemini'
        }

        if (kimiPattern.test(harnessText)) {
            return 'Kimi'
        }

        if (openaiPattern.test(harnessText)) {
            return 'OpenAI'
        }

        return 'Other'
    }

    /**
     * @summary Formats a single numeric value according to decimal precision.
     * @param {Number} value    The finite numeric value to format
     * @param {Number} decimals Number of decimal places (`0` formats with thousands separators)
     * @returns {String}
     */
    static formatNumber(value, decimals) {
        if (decimals === 0) {
            return Math.round(value).toLocaleString('en-US')
        }

        return value.toFixed(decimals)
    }

    /**
     * @summary Formats a `{median, min, max, n}` spread object as `median (min–max)` with optional partial-coverage tag.
     * @param {Object|null} spread  Spread object emitted by `generate-agent-benchmark-summary.mjs`
     * @param {Object}      options Formatting options
     * @returns {String}
     */
    static formatSpread(spread, options={}) {
        let {decimals = 0, prefix = '', scale = 1, suffix = '', totalRuns = null} = options,
            coverage, maxText, medianText, minText;

        if (!spread || typeof spread.median !== 'number' || !Number.isFinite(spread.median)) {
            return 'n/a'
        }

        medianText = `${prefix}${ResultRow.formatNumber(spread.median * scale, decimals)}${suffix}`;
        minText    = `${prefix}${ResultRow.formatNumber(spread.min    * scale, decimals)}`;
        maxText    = `${prefix}${ResultRow.formatNumber(spread.max    * scale, decimals)}${suffix}`;
        coverage   = totalRuns && typeof spread.n === 'number' && spread.n < totalRuns ? ` [n=${spread.n}]` : '';

        return `${medianText} (${minText}\u2013${maxText})${coverage}`
    }

    /**
     * @summary Converts a raw `summary.json` row object into a normalized record payload for `Explorer.store.ResultRows`.
     * @param {Object} row   Raw row entry from `summary.json`
     * @param {Number} index Zero-based row position used as deterministic fallback key
     * @returns {Object}
     */
    static fromSummaryRow(row, index) {
        let runs        = Number.isFinite(row.runs)   ? row.runs   : 0,
            passed      = Number.isFinite(row.passed) ? row.passed : 0,
            failed      = Math.max(0, runs - passed),
            successRate = typeof row.successRate === 'number' && Number.isFinite(row.successRate)
                ? row.successRate
                : (runs > 0 ? passed / runs : 0),
            pct         = Math.round(successRate * 100),
            comparable  = row.comparable !== false,
            task        = String(row.task    || 'unknown'),
            arm         = String(row.arm     || 'unknown'),
            harness     = String(row.harness || 'unknown'),
            model       = String(row.model   || 'unknown'),
            family      = ResultRow.deriveFamily(model, harness),
            statusLabel = !comparable ? 'Not comparable' : (failed > 0 ? 'Has failures' : 'All passed');

        return {
            arm,
            comparable,
            costDisplay       : ResultRow.formatSpread(row.costUsd,       {decimals: 2, prefix: '$', totalRuns: runs}),
            costMedian        : typeof row.costUsd?.median === 'number' ? row.costUsd.median : null,
            costUsd           : row.costUsd ?? null,
            engine            : row.engine || 'n/a',
            failed,
            family,
            harness,
            id                : `${task}::${arm}::${harness}::${model}::${index}`,
            model,
            passed,
            passRateDisplay   : `${passed}/${runs} (${pct}%, ${failed} failed)`,
            runDetails        : Array.isArray(row.runDetails) ? row.runDetails : [],
            runs,
            skills            : row.skills || 'n/a',
            statusLabel,
            successRate,
            task,
            timeToGreenDisplay: ResultRow.formatSpread(row.timeToGreenMs, {decimals: 1, scale: 0.001, suffix: 's', totalRuns: runs}),
            timeToGreenMedian : typeof row.timeToGreenMs?.median === 'number' ? row.timeToGreenMs.median : null,
            timeToGreenMs     : row.timeToGreenMs ?? null,
            tokens            : row.tokens ?? null,
            tokensDisplay     : ResultRow.formatSpread(row.tokens,        {decimals: 0, totalRuns: runs}),
            tokensMedian      : typeof row.tokens?.median === 'number' ? row.tokens.median : null,
            turns             : row.turns ?? null,
            turnsDisplay      : ResultRow.formatSpread(row.turns,         {decimals: 0, totalRuns: runs}),
            turnsMedian       : typeof row.turns?.median === 'number' ? row.turns.median : null,
            wallTimeDisplay   : ResultRow.formatSpread(row.wallTimeMs,    {decimals: 1, scale: 0.001, suffix: 's', totalRuns: runs}),
            wallTimeMedian    : typeof row.wallTimeMs?.median === 'number' ? row.wallTimeMs.median : null,
            wallTimeMs        : row.wallTimeMs ?? null
        }
    }
}

export default Neo.setupClass(ResultRow);
