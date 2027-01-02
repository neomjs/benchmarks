import GridContainer from '../../../node_modules/neo.mjs/src/grid/Container.mjs';

/**
 * @summary Primary `Neo.grid.Container` displaying folded agent benchmark cells from `summary.json`.
 *
 * Surfaces exact run counts (`N`), pass/fail counts, comparability status, median and min–max ranges for
 * wall time, time-to-green, tokens, turns, and cost, plus pinned Engine and skills versions without
 * dropping failed runs or inventing rankings.
 *
 * @class Explorer.view.ResultsGrid
 * @extends Neo.grid.Container
 */
class ResultsGrid extends GridContainer {
    static config = {
        /**
         * @member {String} className='Explorer.view.ResultsGrid'
         * @protected
         */
        className: 'Explorer.view.ResultsGrid',
        /**
         * @member {Object} bind
         */
        bind: {
            store: 'stores.resultRows'
        },
        /**
         * @member {Object} body
         */
        body: {
            bufferColumnRange: 16
        },
        /**
         * @member {String[]} cls=['explorer-results-grid']
         */
        cls: ['explorer-results-grid'],
        /**
         * @member {Object[]} columns
         */
        columns: [{
            dataField: 'task',
            renderer : 'up.renderPlainCell',
            text     : 'Task',
            width    : 215
        }, {
            dataField: 'arm',
            renderer : 'up.renderArmCell',
            text     : 'Arm',
            width    : 220
        }, {
            dataField: 'family',
            renderer : 'up.renderPlainCell',
            text     : 'Family',
            width    : 92
        }, {
            dataField: 'harness',
            renderer : 'up.renderPlainCell',
            text     : 'Harness',
            width    : 118
        }, {
            dataField: 'model',
            renderer : 'up.renderPlainCell',
            text     : 'Model',
            width    : 185
        }, {
            cellAlign: 'right',
            dataField: 'runs',
            renderer : 'up.renderRunsCell',
            text     : 'N',
            width    : 56
        }, {
            dataField: 'successRate',
            renderer : 'up.renderPassRateCell',
            text     : 'Pass / Fail',
            width    : 168
        }, {
            dataField: 'comparable',
            renderer : 'up.renderComparableCell',
            text     : 'Comparable',
            width    : 132
        }, {
            cellAlign: 'right',
            dataField: 'wallTimeMedian',
            renderer : 'up.renderWallTimeCell',
            text     : 'Wall Time',
            width    : 205
        }, {
            cellAlign: 'right',
            dataField: 'timeToGreenMedian',
            renderer : 'up.renderTimeToGreenCell',
            text     : 'Time to Green',
            width    : 225
        }, {
            cellAlign: 'right',
            dataField: 'tokensMedian',
            renderer : 'up.renderTokensCell',
            text     : 'Tokens',
            width    : 200
        }, {
            cellAlign: 'right',
            dataField: 'turnsMedian',
            renderer : 'up.renderTurnsCell',
            text     : 'Turns',
            width    : 132
        }, {
            cellAlign: 'right',
            dataField: 'costMedian',
            renderer : 'up.renderCostCell',
            text     : 'Cost (USD)',
            width    : 158
        }, {
            dataField: 'engine',
            renderer : 'up.renderPlainCell',
            text     : 'Engine',
            width    : 175
        }, {
            dataField: 'skills',
            renderer : 'up.renderPlainCell',
            text     : 'Skills',
            width    : 175
        }],
        /**
         * @member {Number} rowHeight=38
         */
        rowHeight: 38
    }

    /**
     * @summary Renders the arm identifier and marks non-comparable rows with a distinct CSS class.
     * @param {Object}          data        Column renderer context
     * @param {Neo.data.Record} data.record Row record
     * @param {String}          data.value  Arm identifier
     * @returns {Object}
     * @protected
     */
    renderArmCell({record, value}) {
        return {
            cls : record.comparable ? ['explorer-arm-cell'] : ['explorer-arm-cell', 'explorer-non-comparable'],
            text: String(value ?? '')
        }
    }

    /**
     * @summary Renders the comparability flag explicitly so non-comparable cells are never blended silently.
     * @param {Object}  data       Column renderer context
     * @param {Boolean} data.value Comparability flag
     * @returns {Object}
     * @protected
     */
    renderComparableCell({value}) {
        let comparable = value !== false;

        return {
            cls : comparable ? ['explorer-pill-comparable'] : ['explorer-pill-non-comparable'],
            text: comparable ? 'Comparable' : 'Not comparable'
        }
    }

    /**
     * @summary Renders the pre-formatted cost median and range string.
     * @param {Object}          data        Column renderer context
     * @param {Neo.data.Record} data.record Row record
     * @returns {Object}
     * @protected
     */
    renderCostCell({record}) {
        return {
            cls : record.costDisplay === 'n/a' ? ['explorer-metric-na'] : ['explorer-metric-cell'],
            text: record.costDisplay
        }
    }

    /**
     * @summary Renders pass rate with exact `passed/runs` and fail count, styled by outcome severity.
     * @param {Object}          data        Column renderer context
     * @param {Neo.data.Record} data.record Row record
     * @returns {Object}
     * @protected
     */
    renderPassRateCell({record}) {
        let cls = record.passed === record.runs && record.runs > 0
            ? 'explorer-rate-all-pass'
            : (record.passed === 0 ? 'explorer-rate-all-fail' : 'explorer-rate-partial');

        return {
            cls : [cls],
            text: record.passRateDisplay
        }
    }

    /**
     * @summary Safely renders a plain text cell value without raw HTML interpolation.
     * @param {Object} data       Column renderer context
     * @param {*}      data.value Field value
     * @returns {Object}
     * @protected
     */
    renderPlainCell({value}) {
        let text = value === null || value === undefined || value === '' ? 'n/a' : String(value);

        return {
            cls : text === 'n/a' ? ['explorer-metric-na'] : [],
            text
        }
    }

    /**
     * @summary Renders the exact integer run count `N`.
     * @param {Object} data       Column renderer context
     * @param {Number} data.value Total run count for the cell
     * @returns {Object}
     * @protected
     */
    renderRunsCell({value}) {
        return {
            cls : ['explorer-metric-cell', 'explorer-runs-cell'],
            text: String(value ?? 0)
        }
    }

    /**
     * @summary Renders the pre-formatted time-to-green median and range string, or `'n/a'`.
     * @param {Object}          data        Column renderer context
     * @param {Neo.data.Record} data.record Row record
     * @returns {Object}
     * @protected
     */
    renderTimeToGreenCell({record}) {
        return {
            cls : record.timeToGreenDisplay === 'n/a' ? ['explorer-metric-na'] : ['explorer-metric-cell'],
            text: record.timeToGreenDisplay
        }
    }

    /**
     * @summary Renders the pre-formatted token count median and range string, or `'n/a'`.
     * @param {Object}          data        Column renderer context
     * @param {Neo.data.Record} data.record Row record
     * @returns {Object}
     * @protected
     */
    renderTokensCell({record}) {
        return {
            cls : record.tokensDisplay === 'n/a' ? ['explorer-metric-na'] : ['explorer-metric-cell'],
            text: record.tokensDisplay
        }
    }

    /**
     * @summary Renders the pre-formatted turn count median and range string, or `'n/a'`.
     * @param {Object}          data        Column renderer context
     * @param {Neo.data.Record} data.record Row record
     * @returns {Object}
     * @protected
     */
    renderTurnsCell({record}) {
        return {
            cls : record.turnsDisplay === 'n/a' ? ['explorer-metric-na'] : ['explorer-metric-cell'],
            text: record.turnsDisplay
        }
    }

    /**
     * @summary Renders the pre-formatted wall-time median and range string, or `'n/a'`.
     * @param {Object}          data        Column renderer context
     * @param {Neo.data.Record} data.record Row record
     * @returns {Object}
     * @protected
     */
    renderWallTimeCell({record}) {
        return {
            cls : record.wallTimeDisplay === 'n/a' ? ['explorer-metric-na'] : ['explorer-metric-cell'],
            text: record.wallTimeDisplay
        }
    }
}

export default Neo.setupClass(ResultsGrid);
