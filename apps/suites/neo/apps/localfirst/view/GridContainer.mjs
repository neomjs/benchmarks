import BaseGridContainer      from '../../../node_modules/neo.mjs/src/grid/Container.mjs';
import {COLUMNS, GRID_LAYOUT} from '../../../../shared/localFirst/dataset.mjs';
import MainStore              from '../MainStore.mjs';

/**
 * @summary Virtualized 50,000-row grid container with locked 32px row height for the Local-First benchmark.
 * @class LocalFirst.view.GridContainer
 * @extends Neo.grid.Container
 */
class GridContainer extends BaseGridContainer {
    static config = {
        /**
         * @member {String} className='LocalFirst.view.GridContainer'
         * @protected
         */
        className: 'LocalFirst.view.GridContainer',
        /**
         * @member {String[]} cls=['localfirst-grid']
         * @reactive
         */
        cls: ['localfirst-grid'],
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
            cellAlign: 'left',
            width    : 120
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
         * @member {Number} rowHeight=GRID_LAYOUT.rowHeight
         */
        rowHeight: GRID_LAYOUT.rowHeight,
        /**
         * @member {Neo.data.Store} store=MainStore
         * @reactive
         */
        store: MainStore,
        /**
         * @member {Boolean} useInternalId=false
         * @reactive
         */
        useInternalId: false
    }
}

export default Neo.setupClass(GridContainer);
