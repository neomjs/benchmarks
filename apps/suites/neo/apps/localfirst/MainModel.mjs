import Model from '../../node_modules/neo.mjs/src/data/Model.mjs';

/**
 * @summary Record schema for the 50,000-row Local-First IndexedDB benchmark table.
 * @class LocalFirst.MainModel
 * @extends Neo.data.Model
 */
class MainModel extends Model {
    static config = {
        /**
         * @member {String} className='LocalFirst.MainModel'
         * @protected
         */
        className: 'LocalFirst.MainModel',
        /**
         * @member {Object[]} fields
         */
        fields: [
            {name: 'id',       type: 'Int'},
            {name: 'sku',      type: 'String'},
            {name: 'title',    type: 'String'},
            {name: 'category', type: 'String'},
            {name: 'status',   type: 'String'},
            {name: 'quantity', type: 'Int'},
            {name: 'price',    type: 'Float'},
            {name: 'notes',    type: 'String'},
            {name: 'revision', type: 'Int'}
        ],
        /**
         * @member {String} keyProperty='id'
         */
        keyProperty: 'id'
    }
}

export default Neo.setupClass(MainModel);
