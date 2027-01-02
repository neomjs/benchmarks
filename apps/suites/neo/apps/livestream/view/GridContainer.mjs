import BaseGridContainer             from '../../../node_modules/neo.mjs/src/grid/Container.mjs';
import Button                        from '../../../node_modules/neo.mjs/src/button/Base.mjs';
import MainStore                     from '../MainStore.mjs';
import StreamController              from '../StreamController.mjs';
import {GRID_LAYOUT, defaultColumns} from '../../../../shared/liveStream/streamGenerator.mjs';

/**
 * @class LiveStream.view.GridContainer
 * @extends Neo.grid.Container
 * @summary High-frequency 50,000 × 50 Neo.mjs Grid container paired with Turbo-mode Store and App Worker stream updates.
 */
class GridContainer extends BaseGridContainer {
    static config = {
        /**
         * @member {String} className='LiveStream.view.GridContainer'
         * @protected
         */
        className: 'LiveStream.view.GridContainer',
        /**
         * @member {Number} amountColumns_=defaultColumns
         * @reactive
         */
        amountColumns_: defaultColumns,
        /**
         * @member {Object} body
         */
        body: {
            bufferColumnRange: 3,
            bufferRowRange   : 5
        },
        /**
         * @member {Object} columnDefaults
         */
        columnDefaults: {
            cellAlign           : 'right',
            defaultSortDirection: 'DESC',
            width               : 108
        },
        /**
         * @member {Number} rowHeight=GRID_LAYOUT.rowHeight
         */
        rowHeight: GRID_LAYOUT.rowHeight,
        /**
         * @member {Neo.data.Store} store=MainStore
         * @reactive
         */
        store: MainStore
    }

    /**
     * @summary Registers the grid with the App Worker `StreamController` singleton on construction.
     */
    onConstructed() {
        super.onConstructed();
        StreamController.registerGrid(this);
    }

    /**
     * @summary Configures the 50-column schema matching the React + AG Grid comparator.
     * @param {Number} value
     * @param {Number} oldValue
     * @protected
     */
    afterSetAmountColumns(value, oldValue) {
        const colsParam = new URLSearchParams(Neo.config.url?.search || '').get('cols'),
              cols      = (oldValue === undefined && colsParam && Number.isInteger(Number(colsParam)) && Number(colsParam) >= 7)
                  ? Number(colsParam)
                  : value;

        let columns = [
            {dataField: 'id', text: '#', width: 60},
            {cellAlign: 'left', dataField: 'firstname', defaultSortDirection: 'ASC', text: 'Firstname', width: 150},
            {cellAlign: 'left', dataField: 'lastname',  defaultSortDirection: 'ASC', text: 'Lastname',  width: 150},
            {
                cellAlign: 'left',
                dataField: 'countAction',
                text     : 'Action',
                width    : 140,
                component: ({record}) => ({
                    module: Button,
                    handler() {
                        record.counter++;
                    },
                    text : record.firstname + ' ++',
                    width: 120
                })
            },
            {dataField: 'counter', text: 'Counter', width: 100},
            {type: 'progress', dataField: 'progress', text: 'Progress', width: 140}
        ];

        for (let i = 7; i <= cols; i++) {
            columns.push({dataField: 'number' + i, text: 'Number ' + i});
        }

        this.columns = columns;

        if (this.store && typeof this.store !== 'function' && this.store.amountColumns !== cols) {
            this.store.amountColumns = cols;
        }
    }
}

export default Neo.setupClass(GridContainer);
