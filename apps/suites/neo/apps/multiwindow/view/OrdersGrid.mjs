import BaseGridContainer      from '../../../node_modules/neo.mjs/src/grid/Container.mjs';
import {getSharedOrdersStore} from '../store/SharedOrders.mjs';
import {COLUMNS, GRID_LAYOUT} from '../../../../shared/multiWindow/dataset.mjs';

/**
 * @summary Virtualized 10-column orders grid bound directly to the shared SharedWorker store with locked 32px row height.
 * @class MultiWindow.view.OrdersGrid
 * @extends Neo.grid.Container
 */
class OrdersGrid extends BaseGridContainer {
    static config = {
        /**
         * @member {String} className='MultiWindow.view.OrdersGrid'
         * @protected
         */
        className: 'MultiWindow.view.OrdersGrid',
        /**
         * @member {String[]} cls=['multiwindow-grid']
         * @reactive
         */
        cls: ['multiwindow-grid'],
        /**
         * @member {Object} body={bufferColumnRange:2,bufferRowRange:5}
         */
        body: {
            bufferColumnRange: 2,
            bufferRowRange   : 5
        },
        /**
         * @member {Object} columnDefaults
         */
        columnDefaults: {
            cellAlign: 'right',
            width    : 110
        },
        /**
         * @member {Object[]} columns
         */
        columns: COLUMNS.map(({align, field, headerName, width}) => ({
            cellAlign: align,
            dataField: field,
            text     : headerName,
            width
        })),
        /**
         * @member {Number} flex=1
         */
        flex: 1,
        /**
         * @member {Number} rowHeight=GRID_LAYOUT.rowHeight
         */
        rowHeight: GRID_LAYOUT.rowHeight
    }

    /**
     * @summary Attaches the singleton shared store instance before construction finishes so the grid never owns or
     * destroys the SharedWorker store when an individual window closes.
     * @param {Object} config
     */
    construct(config) {
        if (!config.store) {
            config.store = getSharedOrdersStore()
        }

        super.construct(config)
    }
}

export default Neo.setupClass(OrdersGrid);
