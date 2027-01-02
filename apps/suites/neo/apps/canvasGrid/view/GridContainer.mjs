import BaseGridContainer           from '../../../node_modules/neo.mjs/src/grid/Container.mjs';
import MainStore                   from '../MainStore.mjs';
import {COLUMNS, DATASET_CONTRACT} from '../../../../shared/canvasGrid/dataset.mjs';

/**
 * @summary Virtualized 100,000-row Neo.grid.Container matched 1:1 in schema, row height, and buffering to the AG Grid comparator.
 * @class CanvasGrid.view.GridContainer
 * @extends Neo.grid.Container
 */
class GridContainer extends BaseGridContainer {
    static config = {
        /**
         * @member {String} className='CanvasGrid.view.GridContainer'
         * @protected
         */
        className: 'CanvasGrid.view.GridContainer',
        /**
         * @member {String[]} cls=['cg-neo-grid']
         * @reactive
         */
        cls: ['cg-neo-grid'],
        /**
         * @member {Object} body
         */
        body: {
            bufferColumnRange: 3,
            bufferRowRange   : 5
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
         * @member {Number} rowHeight=DATASET_CONTRACT.rowHeight
         */
        rowHeight: DATASET_CONTRACT.rowHeight,
        /**
         * @member {Neo.data.Store} store=MainStore
         * @reactive
         */
        store: MainStore
    }
}

export default Neo.setupClass(GridContainer);
