import Model     from '../../node_modules/neo.mjs/src/data/Model.mjs';
import {COLUMNS} from '../../../shared/canvasGrid/dataset.mjs';

/**
 * @summary Record model mapping the shared deterministic 17-column canvas-grid schema into Neo.data.Model.
 * @class CanvasGrid.MainModel
 * @extends Neo.data.Model
 */
class MainModel extends Model {
    static config = {
        /**
         * @member {String} className='CanvasGrid.MainModel'
         * @protected
         */
        className: 'CanvasGrid.MainModel',
        /**
         * @member {Object[]} fields
         */
        fields: COLUMNS.map(({field, type}) => ({name: field, type}))
    }
}

export default Neo.setupClass(MainModel);
