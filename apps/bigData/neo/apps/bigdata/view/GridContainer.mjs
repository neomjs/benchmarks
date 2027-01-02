import BaseGridContainer from '../../../node_modules/neo.mjs/src/grid/Container.mjs';
import Button            from '../../../node_modules/neo.mjs/src/button/Base.mjs';
import MainStore         from '../MainStore.mjs';

/**
 * @summary Big Data benchmark grid container whose columns synchronize with Data Worker row loads.
 * @class BigData.view.GridContainer
 * @extends Neo.grid.Container
 */
class GridContainer extends BaseGridContainer {
    static config = {
        /**
         * @member {String} className='BigData.view.GridContainer'
         * @protected
         */
        className: 'BigData.view.GridContainer',
        /**
         * @member {Number} amountColumns_=50
         * @reactive
         */
        amountColumns_: 50,
        /**
         * @member {Object} body
         */
        body: {
            bufferColumnRange: 3,
            bufferRowRange   : 5
        },
        /**
         * Default configs for each column
         * @member {Object} columnDefaults
         */
        columnDefaults: {
            cellAlign           : 'right',
            defaultSortDirection: 'DESC',
            width               : 100
        },
        /**
         * @member {Object[]} store=MainStore
         * @reactive
         */
        store: MainStore
    }

    /**
     * @summary Applies initial columns immediately and defers runtime column swaps until the Data Worker returns the new rows.
     * @param {Number} value
     * @param {Number} oldValue
     * @protected
     */
    afterSetAmountColumns(value, oldValue) {
        let me = this;

        if (oldValue === undefined) {
            me.columns = me.buildColumns(value)
        }

        me.store.amountColumns = value
    }

    /**
     * @summary Subscribes to store `columnsChange` notifications so column definitions update atomically with incoming Data Worker rows.
     * @param {Neo.data.Store} value
     * @param {Neo.data.Store} oldValue
     * @protected
     */
    afterSetStore(value, oldValue) {
        super.afterSetStore(value, oldValue);

        let me = this;

        oldValue?.un('columnsChange', me.onStoreColumnsChange, me);
        value   ?.on('columnsChange', me.onStoreColumnsChange, me)
    }

    /**
     * @summary Builds the column definitions for the requested column count.
     * @param {Number} amountColumns
     * @returns {Object[]}
     * @protected
     */
    buildColumns(amountColumns) {
        let i       = 7,
            columns = [
                {type: 'index', dataField: 'id', text: '#', width: 60},
                {cellAlign: 'left', dataField: 'firstname', defaultSortDirection: 'ASC', text: 'Firstname', width: 150},
                {cellAlign: 'left', dataField: 'lastname',  defaultSortDirection: 'ASC', text: 'Lastname',  width: 150},
                {cellAlign: 'left', dataField: 'countAction', text: 'Increase Counter', width: 150,  component: ({record}) => ({
                        module: Button,
                        handler() {record.counter++},
                        text  : record.firstname + ' ++',
                        width : 130
                    })},
                {type: 'animatedChange', dataField: 'counter', text: 'Counter'},
                {type: 'progress',       dataField: 'progress', text: 'Progress', width: 150}
            ];

        for (; i <= amountColumns; i++) {
            columns.push({dataField: 'number' + i, text: 'Number ' + i})
        }

        if (new URLSearchParams(Neo.config.url?.search).get('lockedColumns') === 'true') {
            columns.find(column => column.dataField === 'counter').locked = 'start';

            const endColumn = columns.find(column => column.dataField === 'number7');
            if (endColumn) {
                endColumn.locked = 'end'
            }
        }

        return columns
    }

    /**
     * @summary Replaces grid columns right before the store commits rows generated for a new column count.
     * @param {Object} data
     * @param {Number} data.amountColumns
     * @protected
     */
    onStoreColumnsChange({amountColumns}) {
        this.columns = this.buildColumns(amountColumns)
    }
}

export default Neo.setupClass(GridContainer);
