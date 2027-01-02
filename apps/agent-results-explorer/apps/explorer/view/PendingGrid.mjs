import GridContainer from '../../../node_modules/neo.mjs/src/grid/Container.mjs';

/**
 * @summary `Neo.grid.Container` displaying declared unmeasured models from `summary.json`'s `pending` array.
 *
 * Keeps pending declarations visibly surfaced directly from data rather than hardcoded UI labels.
 *
 * @class Explorer.view.PendingGrid
 * @extends Neo.grid.Container
 */
class PendingGrid extends GridContainer {
    static config = {
        /**
         * @member {String} className='Explorer.view.PendingGrid'
         * @protected
         */
        className: 'Explorer.view.PendingGrid',
        /**
         * @member {Object} bind
         */
        bind: {
            store: 'stores.pendingCells'
        },
        /**
         * @member {Object} body
         */
        body: {
            bufferColumnRange: 6
        },
        /**
         * @member {String[]} cls=['explorer-pending-grid']
         */
        cls: ['explorer-pending-grid'],
        /**
         * @member {Object[]} columns
         */
        columns: [{
            dataField: 'harness',
            renderer : 'up.renderPlainCell',
            text     : 'Harness',
            width    : 150
        }, {
            dataField: 'family',
            renderer : 'up.renderPlainCell',
            text     : 'Family',
            width    : 110
        }, {
            dataField: 'model',
            flex     : 1,
            minWidth : 200,
            renderer : 'up.renderPlainCell',
            text     : 'Pending Model'
        }, {
            dataField: 'reason',
            flex     : 1,
            minWidth : 180,
            renderer : 'up.renderReasonCell',
            text     : 'Reason'
        }, {
            dataField: 'since',
            renderer : 'up.renderPlainCell',
            text     : 'Since',
            width    : 140
        }],
        /**
         * @member {Number} rowHeight=34
         */
        rowHeight: 34,
        /**
         * @member {Object} view
         */
        view: {
            selectionModel: null
        }
    }

    /**
     * @summary Safely renders a plain text cell value.
     * @param {Object} data       Column renderer context
     * @param {*}      data.value Field value
     * @returns {Object}
     * @protected
     */
    renderPlainCell({value}) {
        return {
            text: value === null || value === undefined || value === '' ? 'n/a' : String(value)
        }
    }

    /**
     * @summary Renders a pending reason badge cell with subtle semantic emphasis.
     * @param {Object} data       Column renderer context
     * @param {String} data.value Pending reason from `pending.json`
     * @returns {Object}
     * @protected
     */
    renderReasonCell({value}) {
        return {
            cls : ['explorer-pending-reason'],
            text: String(value || 'n/a')
        }
    }
}

export default Neo.setupClass(PendingGrid);
