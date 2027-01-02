import Model from '../../../node_modules/neo.mjs/src/data/Model.mjs';

/**
 * @summary Represents one per-run provenance record inside a selected benchmark cell's detail panel.
 *
 * Surfaces harness version, resolved/requested model ID, Engine & skills pins, exit status, pass/fail outcome,
 * verification failure counts, and per-run wall time, time-to-green, tokens, turns, and cost.
 *
 * @class Explorer.model.RunDetail
 * @extends Neo.data.Model
 */
class RunDetail extends Model {
    static config = {
        /**
         * @member {String} className='Explorer.model.RunDetail'
         * @protected
         */
        className: 'Explorer.model.RunDetail',
        /**
         * @member {Object[]} fields
         */
        fields: [{
            name: 'comparable',
            type: 'Boolean'
        }, {
            name: 'comparableDisplay',
            type: 'String'
        }, {
            name: 'costDisplay',
            type: 'String'
        }, {
            name: 'endedAt',
            type: 'String'
        }, {
            name: 'engine',
            type: 'String'
        }, {
            name: 'exitDisplay',
            type: 'String'
        }, {
            name: 'harnessVersion',
            type: 'String'
        }, {
            name: 'id',
            type: 'String'
        }, {
            name: 'modelDisplay',
            type: 'String'
        }, {
            name: 'outcomeDisplay',
            type: 'String'
        }, {
            name: 'pass',
            type: 'Boolean'
        }, {
            name: 'requestedModel',
            type: 'String'
        }, {
            name: 'runLabel',
            type: 'String'
        }, {
            name: 'skills',
            type: 'String'
        }, {
            name: 'timeToGreenDisplay',
            type: 'String'
        }, {
            name: 'tokensDisplay',
            type: 'String'
        }, {
            name: 'turnsDisplay',
            type: 'String'
        }, {
            name: 'verificationFailuresDisplay',
            type: 'String'
        }, {
            name: 'wallTimeDisplay',
            type: 'String'
        }]
    }

    /**
     * @summary Formats a run's `exit` descriptor (`{code, signal, timedOut}`) for human inspection.
     * @param {Object|null} exit The run exit descriptor, or null when replayed without exit metadata
     * @returns {String}
     */
    static formatExit(exit) {
        if (!exit || typeof exit !== 'object') {
            return 'n/a'
        }

        if (exit.timedOut) {
            return exit.signal ? `timed out (${exit.signal})` : 'timed out'
        }

        if (exit.signal) {
            return `signal ${exit.signal}`
        }

        if (exit.code !== null && exit.code !== undefined) {
            return `code ${exit.code}`
        }

        return 'n/a'
    }

    /**
     * @summary Formats resolved and requested model identifiers without conflating a flag for a confirmed model.
     * @param {String|null} model          Resolved model ID from the transcript
     * @param {String|null} requestedModel Requested CLI `--model` flag, if any
     * @returns {String}
     */
    static formatModel(model, requestedModel) {
        if (model && requestedModel && requestedModel !== model) {
            return `${model} (req: ${requestedModel})`
        }

        if (model) {
            return model
        }

        if (requestedModel) {
            return `${requestedModel} (requested)`
        }

        return 'unknown'
    }

    /**
     * @summary Formats millisecond durations into seconds with one decimal place, or `'n/a'`.
     * @param {Number|null} ms Duration in milliseconds
     * @returns {String}
     */
    static formatMs(ms) {
        if (typeof ms !== 'number' || !Number.isFinite(ms)) {
            return 'n/a'
        }

        return `${(ms / 1000).toFixed(1)}s`
    }

    /**
     * @summary Formats pass/fail and runOutcome into a concise, transparent label.
     * @param {Boolean}     pass       Whether checks passed and the agent exited cleanly
     * @param {String|null} runOutcome Outcome classification (`passed`, `task_failed`, `launch_failure`, or null)
     * @returns {String}
     */
    static formatOutcome(pass, runOutcome) {
        let outcomeMap = {
            launch_failure: 'Launch failure',
            passed        : 'Passed',
            task_failed   : 'Task failed'
        };

        if (runOutcome && outcomeMap[runOutcome]) {
            return outcomeMap[runOutcome]
        }

        if (runOutcome) {
            return pass ? `Passed (${runOutcome})` : `Failed (${runOutcome})`
        }

        return pass ? 'Passed' : 'Failed'
    }

    /**
     * @summary Converts a raw `runDetails` entry from `summary.json` into a normalized store record payload.
     * @param {Object} detail Raw per-run provenance object
     * @param {Number} index  Zero-based index in the cell's `runDetails` array
     * @returns {Object}
     */
    static fromSummaryDetail(detail, index) {
        let pass        = detail.pass === true,
            comparable  = detail.comparable !== false,
            tokenTotal  = typeof detail.tokens === 'number'
                ? detail.tokens
                : (typeof detail.tokens?.total === 'number' ? detail.tokens.total : null),
            costValue   = typeof detail.costUsd === 'number' && Number.isFinite(detail.costUsd) ? detail.costUsd : null,
            turnsValue  = typeof detail.turns   === 'number' && Number.isFinite(detail.turns)   ? detail.turns   : null,
            verifyFails = typeof detail.verificationFailures === 'number' && Number.isFinite(detail.verificationFailures)
                ? detail.verificationFailures
                : null;

        return {
            comparable,
            comparableDisplay          : comparable ? 'Comparable' : 'Not comparable',
            costDisplay                : costValue   === null ? 'n/a' : `$${costValue.toFixed(2)}`,
            endedAt                    : detail.endedAt || 'n/a',
            engine                     : detail.engine  || 'n/a',
            exitDisplay                : RunDetail.formatExit(detail.exit),
            harnessVersion             : detail.harnessVersion || 'n/a',
            id                         : `run-${detail.run ?? index + 1}-${index}`,
            modelDisplay               : RunDetail.formatModel(detail.model, detail.requestedModel),
            outcomeDisplay             : RunDetail.formatOutcome(pass, detail.runOutcome),
            pass,
            requestedModel             : detail.requestedModel || 'n/a',
            runLabel                   : `#${detail.run ?? index + 1}`,
            skills                     : detail.skills || 'n/a',
            timeToGreenDisplay         : RunDetail.formatMs(detail.timeToGreenMs),
            tokensDisplay              : tokenTotal  === null ? 'n/a' : Math.round(tokenTotal).toLocaleString('en-US'),
            turnsDisplay               : turnsValue  === null ? 'n/a' : String(Math.round(turnsValue)),
            verificationFailuresDisplay: verifyFails === null ? 'n/a' : String(Math.round(verifyFails)),
            wallTimeDisplay            : RunDetail.formatMs(detail.wallTimeMs)
        }
    }
}

export default Neo.setupClass(RunDetail);
