import PendingCell from '../model/PendingCell.mjs';
import Store       from '../../../node_modules/neo.mjs/src/data/Store.mjs';

/**
 * @summary Holds declared pending models from `summary.json` with Neo.data.Store filters for family and harness.
 *
 * @class Explorer.store.PendingCells
 * @extends Neo.data.Store
 */
class PendingCells extends Store {
    static config = {
        /**
         * @member {String} className='Explorer.store.PendingCells'
         * @protected
         */
        className: 'Explorer.store.PendingCells',
        /**
         * @member {Object[]} filters
         */
        filters: [{
            operator: '===',
            property: 'family',
            value   : null
        }, {
            operator: '===',
            property: 'harness',
            value   : null
        }],
        /**
         * @member {Neo.data.Model} model=PendingCell
         */
        model: PendingCell
    }
}

export default Neo.setupClass(PendingCells);
