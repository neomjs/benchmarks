import RunDetail from '../model/RunDetail.mjs';
import Store     from '../../../node_modules/neo.mjs/src/data/Store.mjs';

/**
 * @summary Holds per-run provenance records for the currently selected benchmark cell in `Explorer.view.DetailPanel`.
 *
 * @class Explorer.store.RunDetails
 * @extends Neo.data.Store
 */
class RunDetails extends Store {
    static config = {
        /**
         * @member {String} className='Explorer.store.RunDetails'
         * @protected
         */
        className: 'Explorer.store.RunDetails',
        /**
         * @member {Neo.data.Model} model=RunDetail
         */
        model: RunDetail
    }
}

export default Neo.setupClass(RunDetails);
