import Model from './MainModel.mjs';
import Store from '../../node_modules/neo.mjs/src/data/Store.mjs';
import {
    defaultColumns,
    defaultRows,
    generateDataset
} from '../../../shared/liveStream/streamGenerator.mjs';

/**
 * @summary Parses an optional positive integer URL query parameter from `Neo.config.url?.search`.
 * @param {String} key
 * @param {Number} fallback
 * @returns {Number}
 */
function resolveQueryInt(key, fallback) {
    const raw    = new URLSearchParams(Neo.config.url?.search || '').get(key),
          parsed = raw ? Number.parseInt(raw, 10) : NaN;

    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * @class LiveStream.MainStore
 * @extends Neo.data.Store
 * @summary Turbo-mode (`autoInitRecords: false`) deterministic Store populated from the shared paired-lcg-v1 seed generator.
 */
class MainStore extends Store {
    static config = {
        /**
         * @member {String} className='LiveStream.MainStore'
         * @protected
         */
        className: 'LiveStream.MainStore',
        /**
         * @member {Number} amountColumns_=defaultColumns
         * @reactive
         */
        amountColumns_: defaultColumns,
        /**
         * @member {Number} amountRows_=defaultRows
         * @reactive
         */
        amountRows_: defaultRows,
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
        }, {
            property: 'lastname',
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
     * @summary Applies optional `?rows=` and `?cols=` URL overrides before initial dataset generation.
     * @param {Object} config
     */
    construct(config) {
        const rows = resolveQueryInt('rows', config.amountRows ?? defaultRows),
              cols = resolveQueryInt('cols', config.amountColumns ?? defaultColumns);

        super.construct({
            ...config,
            amountRows   : rows,
            amountColumns: cols
        });
    }

    /**
     * @summary Prevents duplicate dataset generation when the internal `allItems` mirror collection is created.
     * @param {Object} config
     * @returns {Neo.collection.Base}
     * @protected
     */
    createAllItems(config) {
        config.preventDataGeneration = true;
        return super.createAllItems(config);
    }

    /**
     * @summary Regenerates the deterministic dataset when `amountColumns` changes at runtime.
     * @param {Number} value
     * @param {Number} oldValue
     * @protected
     */
    afterSetAmountColumns(value, oldValue) {
        if (this.model) {
            this.model.amountColumns = value;
        }

        if (oldValue !== undefined && !this.preventDataGeneration) {
            this.loadDeterministicDataset(this.amountRows, value);
        }
    }

    /**
     * @summary Loads the deterministic dataset when `amountRows` initializes or changes.
     * @param {Number} value
     * @param {Number} oldValue
     * @protected
     */
    afterSetAmountRows(value, oldValue) {
        if (this.preventDataGeneration) {
            return;
        }

        this.loadDeterministicDataset(value, this.amountColumns);
    }

    /**
     * @summary Populates the Store in Turbo Mode using the shared paired-lcg-v1 seeded generator.
     * @param {Number} amountRows
     * @param {Number} amountColumns
     */
    loadDeterministicDataset(amountRows, amountColumns) {
        let me    = this,
            start = performance.now(),
            data  = generateDataset(amountRows, amountColumns);

        if (me.items?.length > 0) {
            me.clearSilent();
        }

        me.add(data, false);
        me.lastDatasetLoadMs = Math.round(performance.now() - start);
    }
}

export default Neo.setupClass(MainStore);
