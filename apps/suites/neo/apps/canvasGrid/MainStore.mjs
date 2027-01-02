import Model                               from './MainModel.mjs';
import Store                               from '../../node_modules/neo.mjs/src/data/Store.mjs';
import {DATASET_CONTRACT, generateDataset} from '../../../shared/canvasGrid/dataset.mjs';

/**
 * @summary Deterministic 100,000-row store backed by Turbo Mode lazy record creation and firstname substring filtering.
 * @class CanvasGrid.MainStore
 * @extends Neo.data.Store
 */
class MainStore extends Store {
    static config = {
        /**
         * @member {String} className='CanvasGrid.MainStore'
         * @protected
         */
        className: 'CanvasGrid.MainStore',
        /**
         * @member {Boolean} autoInitRecords=false
         */
        autoInitRecords: false,
        /**
         * @member {Object[]} filters
         * @reactive
         */
        filters: [{
            property: 'firstname',
            operator: 'like',
            value   : null
        }],
        /**
         * @member {Neo.data.Model} model=Model
         * @reactive
         */
        model: Model
    }

    /**
     * @summary Prevents the internal `allItems` shadow collection from re-generating the 100k dataset.
     * @param {Object} config
     * @returns {Neo.collection.Base}
     * @protected
     */
    createAllItems(config) {
        config.preventDataGeneration = true;
        return super.createAllItems(config)
    }

    /**
     * @summary Populates the store once with the shared deterministic 100,000-row dataset using Turbo Mode (`add(data, false)`).
     */
    onConstructed() {
        super.onConstructed();

        if (this.preventDataGeneration) {
            return
        }

        const data = generateDataset(DATASET_CONTRACT.rowCount);
        this.add(data, false)
    }
}

export default Neo.setupClass(MainStore);
