import ResultRow from '../model/ResultRow.mjs';
import Store     from '../../../node_modules/neo.mjs/src/data/Store.mjs';

/**
 * @summary Holds folded benchmark cell rows with reactive Neo.data.Store filters for task, model family, and harness.
 *
 * @class Explorer.store.ResultRows
 * @extends Neo.data.Store
 */
class ResultRows extends Store {
    static config = {
        /**
         * @member {String} className='Explorer.store.ResultRows'
         * @protected
         */
        className: 'Explorer.store.ResultRows',
        /**
         * @member {Object[]} filters
         */
        filters: [{
            operator: '===',
            property: 'task',
            value   : null
        }, {
            operator: '===',
            property: 'family',
            value   : null
        }, {
            operator: '===',
            property: 'harness',
            value   : null
        }],
        /**
         * @member {Neo.data.Model} model=ResultRow
         */
        model: ResultRow
    }
}

export default Neo.setupClass(ResultRows);
