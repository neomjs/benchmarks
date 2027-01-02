import Model            from '../../node_modules/neo.mjs/src/data/Model.mjs';
import {defaultColumns} from '../../../shared/liveStream/streamGenerator.mjs';

/**
 * @class LiveStream.MainModel
 * @extends Neo.data.Model
 * @summary Record model for the 50,000 × 50 deterministic live-stream dataset.
 */
class MainModel extends Model {
    static config = {
        /**
         * @member {String} className='LiveStream.MainModel'
         * @protected
         */
        className: 'LiveStream.MainModel',
        /**
         * @member {Number} amountColumns_=defaultColumns
         * @reactive
         */
        amountColumns_: defaultColumns
    }

    /**
     * @summary Populates declared writable model fields (`id`, `counter`, `firstname`, `lastname`, `progress`, `number7..N`).
     * @param {Number} value
     * @param {Number} oldValue
     * @protected
     */
    afterSetAmountColumns(value, oldValue) {
        let fields = [
            {name: 'id',        type: 'Int'},
            {name: 'countAction'},
            {name: 'counter',   type: 'Int'},
            {name: 'firstname', type: 'String'},
            {name: 'lastname',  type: 'String'},
            {name: 'progress',  type: 'Int'}
        ];

        for (let i = 7; i <= value; i++) {
            fields.push({name: 'number' + i, type: 'Int'});
        }

        this.fields = fields;
    }
}

export default Neo.setupClass(MainModel);
