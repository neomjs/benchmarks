import Order        from '../model/Order.mjs';
import Store        from '../../../node_modules/neo.mjs/src/data/Store.mjs';
import StoreManager from '../../../node_modules/neo.mjs/src/manager/Store.mjs';
import {
    bulkBatchSize,
    computeSummary,
    createBulkBatchEdits,
    createSingleRowEdit,
    defaultRowCount,
    defaultSeed,
    generateDataset
} from '../../../../shared/multiWindow/dataset.mjs';

const sharedStoreId = 'multiwindow-shared-orders';

/**
 * @summary Single Turbo Mode store hosted in the SharedWorker and shared directly by both Master and Detail grids.
 * @class MultiWindow.store.SharedOrders
 * @extends Neo.data.Store
 */
class SharedOrders extends Store {
    static config = {
        /**
         * @member {String} className='MultiWindow.store.SharedOrders'
         * @protected
         */
        className: 'MultiWindow.store.SharedOrders',
        /**
         * @member {Boolean} autoInitRecords=false
         */
        autoInitRecords: false,
        /**
         * @member {Object[]} filters
         * @reactive
         */
        filters: [{
            operator: '===',
            property: 'region',
            value   : null
        }],
        /**
         * @member {String} keyProperty='id'
         */
        keyProperty: 'id',
        /**
         * @member {Neo.data.Model} model=Order
         * @reactive
         */
        model: Order
    }

    /**
     * @summary Active region filter code (`'ALL'` or `'EMEA'`).
     * @member {String} activeRegion='ALL'
     */
    activeRegion = 'ALL'
    /**
     * @summary Active sort descriptor (`'id:ASC'` or `'notional:DESC'`).
     * @member {String} activeSortMode='id:ASC'
     */
    activeSortMode = 'id:ASC'
    /**
     * @summary Monotonic counter for 1,000-row bulk batch mutations.
     * @member {Number} bulkRevision=0
     */
    bulkRevision = 0
    /**
     * @summary Human-readable revision token matching the latest mutation (`'initial'`, `'single:N'`, `'bulk:N'`).
     * @member {String} revisionTag='initial'
     */
    revisionTag = 'initial'
    /**
     * @summary Monotonic counter for single-row edits.
     * @member {Number} singleRevision=0
     */
    singleRevision = 0

    /**
     * @summary Applies the next deterministic single-row edit to anchor row `id = 1` in place without hydrating rows.
     * @returns {Object} The applied delta patch.
     */
    applySingleRowEdit() {
        let me    = this,
            patch = createSingleRowEdit(++me.singleRevision),
            {id, ...values} = patch;

        me.revisionTag = `single:${me.singleRevision}`;
        me.updateRows([{key: id, values}]);

        return patch
    }

    /**
     * @summary Applies the next deterministic 1,000-row bulk batch mutation as one Turbo Mode `updateRows` batch.
     * @returns {Object[]} The applied delta patches.
     */
    applyBulkBatchEdit() {
        let me      = this,
            patches = createBulkBatchEdits(bulkBatchSize, ++me.bulkRevision, 1),
            changes = new Array(patches.length);

        for (let index = 0; index < patches.length; index++) {
            const {id, ...values} = patches[index];
            changes[index] = {key: id, values}
        }

        me.revisionTag = `bulk:${me.bulkRevision}`;
        me.updateRows(changes);

        return patches
    }

    /**
     * @summary Computes the active summary metrics directly from `items` without hydrating Turbo Mode records.
     * @returns {{rowCount: Number, revisedCount: Number, totalNotional: Number}}
     */
    getActiveSummary() {
        return computeSummary(this.items)
    }

    /**
     * @summary Loads the deterministic 50,000-row baseline dataset once into the shared Turbo Mode store.
     */
    loadBaselineDataset() {
        let me = this;

        if (me.getCount() === 0) {
            me.add(generateDataset(defaultRowCount, defaultSeed), false)
        }
    }

    /**
     * @summary Applies or clears the active region filter across every grid bound to this shared store.
     * @param {String} region `'ALL'` or a region code such as `'EMEA'`.
     */
    setRegionFilter(region) {
        let me           = this,
            normalized   = region || 'ALL',
            regionFilter = me.getFilter('region');

        me.activeRegion = normalized;

        if (regionFilter) {
            regionFilter.value = normalized === 'ALL' ? null : normalized
        }
    }

    /**
     * @summary Applies the requested sort mode across every grid bound to this shared store.
     * @param {'id:ASC'|'notional:DESC'} sortMode Target sort specification.
     */
    setSortMode(sortMode) {
        let me = this;

        me.activeSortMode = sortMode;

        if (sortMode === 'notional:DESC') {
            me.sort({direction: 'DESC', property: 'notional'})
        } else {
            me.sort({direction: 'ASC', property: 'id'})
        }
    }
}

SharedOrders = Neo.setupClass(SharedOrders);

/**
 * @summary Returns the single SharedWorker `MultiWindow.store.SharedOrders` instance, creating and populating it once.
 * @returns {MultiWindow.store.SharedOrders}
 */
export function getSharedOrdersStore() {
    let store = StoreManager.get(sharedStoreId);

    if (!store) {
        store = Neo.create(SharedOrders, {id: sharedStoreId});
        store.loadBaselineDataset()
    }

    return store
}

export default SharedOrders;
