import Model from '../../../node_modules/neo.mjs/src/data/Model.mjs';

/**
 * @summary Schema definition for the deterministic 50,000-row order ledger shared across Neo.mjs windows.
 * @class MultiWindow.model.Order
 * @extends Neo.data.Model
 */
class Order extends Model {
    static config = {
        /**
         * @member {String} className='MultiWindow.model.Order'
         * @protected
         */
        className: 'MultiWindow.model.Order',
        /**
         * @member {Object[]} fields
         */
        fields: [
            {name: 'id',       type: 'Int'},
            {name: 'code',     type: 'String'},
            {name: 'account',  type: 'String'},
            {name: 'region',   type: 'String'},
            {name: 'desk',     type: 'String'},
            {name: 'price',    type: 'Float'},
            {name: 'quantity', type: 'Int'},
            {name: 'notional', type: 'Int'},
            {name: 'status',   type: 'String'},
            {name: 'revision', type: 'Int'}
        ]
    }
}

export default Neo.setupClass(Order);
