import {isDescriptor, mergeFrom} from '../../../node_modules/neo.mjs/src/core/ConfigSymbols.mjs';
import Button                    from '../../../node_modules/neo.mjs/src/button/Base.mjs';
import Component                 from '../../../node_modules/neo.mjs/src/component/Base.mjs';
import Container                 from '../../../node_modules/neo.mjs/src/container/Base.mjs';
import EmptyState                from '../../../node_modules/neo.mjs/src/component/EmptyState.mjs';
import GridContainer             from '../../../node_modules/neo.mjs/src/grid/Container.mjs';
import Label                     from '../../../node_modules/neo.mjs/src/component/Label.mjs';
import StatusBadge               from '../../../node_modules/neo.mjs/src/component/StatusBadge.mjs';
import Toolbar                   from '../../../node_modules/neo.mjs/src/toolbar/Base.mjs';

/**
 * @summary Provenance detail panel displaying cell-level pins and per-run records for the selected benchmark cell.
 *
 * Opens when a row in `Explorer.view.ResultsGrid` is selected. Displays harness version, resolved/requested
 * model ID, Engine & skills pins, exit status, pass/fail outcome, verification failure count, wall time,
 * time-to-green, tokens, turns, and cost for every run, while gracefully falling back to cell-level provenance
 * when an older `summary.json` row omits `runDetails`.
 *
 * @class Explorer.view.DetailPanel
 * @extends Neo.container.Base
 */
class DetailPanel extends Container {
    static config = {
        /**
         * @member {String} className='Explorer.view.DetailPanel'
         * @protected
         */
        className: 'Explorer.view.DetailPanel',
        /**
         * @member {String[]} cls=['explorer-detail-panel']
         */
        cls: ['explorer-detail-panel'],
        /**
         * @member {Object} items
         */
        items: {
            [isDescriptor]: true,
            clone         : 'deep',
            merge         : 'deep',
            value         : {
                'detail-header-toolbar': {
                    module: Toolbar,
                    cls   : ['explorer-detail-header'],
                    flex  : 'none',
                    weight: 10,
                    items : [{
                        module   : Label,
                        bind     : {text: 'detailHeading'},
                        cls      : ['explorer-detail-title'],
                        reference: 'detail-title'
                    }, {
                        module   : StatusBadge,
                        bind     : {
                            state: 'detailComparableState',
                            text : 'detailComparableText'
                        },
                        cls      : ['explorer-detail-badge'],
                        iconCls  : false,
                        reference: 'detail-status-badge'
                    }, '->', {
                        module   : Button,
                        cls      : ['explorer-detail-close'],
                        handler  : 'onCloseDetailPanel',
                        reference: 'detail-close-button',
                        text     : 'Close'
                    }]
                },
                'detail-cell-summary': {
                    module: Component,
                    bind  : {text: 'detailCellSummary'},
                    cls   : ['explorer-detail-summary'],
                    flex  : 'none',
                    weight: 20
                },
                'run-details-grid': {
                    module     : GridContainer,
                    [mergeFrom]: 'runDetailsGridConfig',
                    bind       : {
                        cls  : data => data.hasRunDetails ? ['explorer-run-details-grid'] : ['explorer-run-details-grid', 'explorer-is-hidden'],
                        store: 'stores.runDetails'
                    },
                    body       : {
                        bufferColumnRange: 16
                    },
                    columns    : [{
                        dataField: 'runLabel',
                        renderer : 'up.renderRunPlainCell',
                        text     : 'Run',
                        width    : 64
                    }, {
                        dataField: 'outcomeDisplay',
                        renderer : 'up.renderRunOutcomeCell',
                        text     : 'Outcome',
                        width    : 126
                    }, {
                        dataField: 'exitDisplay',
                        renderer : 'up.renderRunExitCell',
                        text     : 'Exit Status',
                        width    : 176
                    }, {
                        cellAlign: 'right',
                        dataField: 'verificationFailuresDisplay',
                        renderer : 'up.renderRunVerifyFailsCell',
                        text     : 'Verify Fails',
                        width    : 102
                    }, {
                        dataField: 'harnessVersion',
                        renderer : 'up.renderRunPlainCell',
                        text     : 'Harness Ver',
                        width    : 112
                    }, {
                        dataField: 'modelDisplay',
                        renderer : 'up.renderRunPlainCell',
                        text     : 'Model ID',
                        width    : 200
                    }, {
                        dataField: 'engine',
                        renderer : 'up.renderRunPlainCell',
                        text     : 'Engine Pin',
                        width    : 168
                    }, {
                        dataField: 'skills',
                        renderer : 'up.renderRunPlainCell',
                        text     : 'Skills Pin',
                        width    : 175
                    }, {
                        cellAlign: 'right',
                        dataField: 'wallTimeDisplay',
                        renderer : 'up.renderRunMetricCell',
                        text     : 'Wall Time',
                        width    : 98
                    }, {
                        cellAlign: 'right',
                        dataField: 'timeToGreenDisplay',
                        renderer : 'up.renderRunMetricCell',
                        text     : 'Time to Green',
                        width    : 116
                    }, {
                        cellAlign: 'right',
                        dataField: 'tokensDisplay',
                        renderer : 'up.renderRunMetricCell',
                        text     : 'Tokens',
                        width    : 96
                    }, {
                        cellAlign: 'right',
                        dataField: 'turnsDisplay',
                        renderer : 'up.renderRunMetricCell',
                        text     : 'Turns',
                        width    : 74
                    }, {
                        cellAlign: 'right',
                        dataField: 'costDisplay',
                        renderer : 'up.renderRunMetricCell',
                        text     : 'Cost USD',
                        width    : 94
                    }, {
                        dataField: 'comparableDisplay',
                        renderer : 'up.renderRunComparableCell',
                        text     : 'Comparable',
                        width    : 124
                    }],
                    flex       : 1,
                    rowHeight  : 34,
                    view       : {
                        selectionModel: null
                    },
                    weight     : 30
                },
                'detail-legacy-empty': {
                    module     : EmptyState,
                    bind       : {hidden: data => data.hasRunDetails},
                    cls        : ['explorer-detail-fallback'],
                    description: 'This summary.json row does not carry per-run runDetails entries. Cell-level provenance is shown above; regenerate with npm run agent-benchmark:summary to include per-run provenance.',
                    flex       : 1,
                    text       : 'Per-run provenance not exported for this cell',
                    ui         : 'plain',
                    weight     : 40
                }
            }
        },
        /**
         * Optional override config merged into the per-run provenance `Neo.grid.Container`.
         * @member {Object|null} runDetailsGridConfig_=null
         * @reactive
         */
        runDetailsGridConfig_: {
            [isDescriptor]: true,
            merge         : 'deep',
            value         : null
        }
    }

    /**
     * @summary Renders comparability status on an individual run row.
     * @param {Object}          data        Column renderer context
     * @param {Neo.data.Record} data.record Run detail record
     * @param {String}          data.value  Formatted comparability label
     * @returns {Object}
     * @protected
     */
    renderRunComparableCell({record, value}) {
        return {
            cls : record.comparable ? ['explorer-pill-comparable'] : ['explorer-pill-non-comparable'],
            text: String(value || 'n/a')
        }
    }

    /**
     * @summary Renders an individual run's exit status, emphasizing non-zero exits and timeouts.
     * @param {Object} data       Column renderer context
     * @param {String} data.value Formatted exit status string
     * @returns {Object}
     * @protected
     */
    renderRunExitCell({value}) {
        let text    = String(value || 'n/a'),
            isClean = text === 'code 0',
            isNa    = text === 'n/a';

        return {
            cls : isNa ? ['explorer-metric-na'] : (isClean ? ['explorer-exit-clean'] : ['explorer-exit-abnormal']),
            text
        }
    }

    /**
     * @summary Renders a numeric per-run metric cell, dimming `'n/a'`.
     * @param {Object} data       Column renderer context
     * @param {String} data.value Formatted metric string
     * @returns {Object}
     * @protected
     */
    renderRunMetricCell({value}) {
        let text = String(value || 'n/a');

        return {
            cls : text === 'n/a' ? ['explorer-metric-na'] : ['explorer-metric-cell'],
            text
        }
    }

    /**
     * @summary Renders an individual run's pass/fail outcome with semantic coloring.
     * @param {Object}          data        Column renderer context
     * @param {Neo.data.Record} data.record Run detail record
     * @param {String}          data.value  Formatted outcome string
     * @returns {Object}
     * @protected
     */
    renderRunOutcomeCell({record, value}) {
        return {
            cls : record.pass ? ['explorer-rate-all-pass'] : ['explorer-rate-all-fail'],
            text: String(value || 'n/a')
        }
    }

    /**
     * @summary Safely renders a plain text provenance field cell.
     * @param {Object} data       Column renderer context
     * @param {*}      data.value Field value
     * @returns {Object}
     * @protected
     */
    renderRunPlainCell({value}) {
        let text = value === null || value === undefined || value === '' ? 'n/a' : String(value);

        return {
            cls : text === 'n/a' ? ['explorer-metric-na'] : [],
            text
        }
    }

    /**
     * @summary Renders verification failure count, highlighting runs with one or more failed checks.
     * @param {Object} data       Column renderer context
     * @param {String} data.value Formatted verification failure count
     * @returns {Object}
     * @protected
     */
    renderRunVerifyFailsCell({value}) {
        let text    = String(value || 'n/a'),
            numeric = Number(text),
            cls     = text === 'n/a'
                ? ['explorer-metric-na']
                : (numeric > 0 ? ['explorer-rate-all-fail', 'explorer-metric-cell'] : ['explorer-metric-cell']);

        return {cls, text}
    }
}

export default Neo.setupClass(DetailPanel);
