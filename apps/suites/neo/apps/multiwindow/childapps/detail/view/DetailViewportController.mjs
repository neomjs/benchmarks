import Controller             from '../../../../../node_modules/neo.mjs/src/controller/Component.mjs';
import {getSharedOrdersStore} from '../../../store/SharedOrders.mjs';

/**
 * @summary Keeps Window 2's live summary readouts synchronized with the single SharedWorker store.
 * @class MultiWindowDetail.view.DetailViewportController
 * @extends Neo.controller.Component
 */
class DetailViewportController extends Controller {
    static config = {
        /**
         * @member {String} className='MultiWindowDetail.view.DetailViewportController'
         * @protected
         */
        className: 'MultiWindowDetail.view.DetailViewportController'
    }

    /**
     * @summary Unsubscribes shared store listeners cleanly when Window 2 closes.
     * @param {...*} args
     */
    destroy(...args) {
        let me = this;

        if (me.storeListeners) {
            getSharedOrdersStore().un({...me.storeListeners});
            me.storeListeners = null
        }

        super.destroy(...args)
    }

    /**
     * @summary Subscribes to the shared store and hydrates initial Window 2 summary metrics.
     */
    onComponentConstructed() {
        super.onComponentConstructed();

        let me    = this,
            store = getSharedOrdersStore();

        me.storeListeners = {
            filter    : me.syncSummary,
            load      : me.syncSummary,
            rowsChange: me.syncSummary,
            scope     : me
        };

        store.on({...me.storeListeners});
        me.syncSummary()
    }

    /**
     * @summary Recomputes live summary aggregates from the shared store's active items without hydrating records.
     */
    syncSummary() {
        let me      = this,
            store   = getSharedOrdersStore(),
            summary = store.getActiveSummary(),
            mapping = {
                'detail-row-count'     : String(summary.rowCount),
                'detail-revised-count' : String(summary.revisedCount),
                'detail-total-notional': String(summary.totalNotional),
                'detail-filter-state'  : store.activeRegion,
                'detail-sort-state'    : store.activeSortMode,
                'detail-revision'      : store.revisionTag
            };

        for (const [reference, value] of Object.entries(mapping)) {
            const label = me.getReference(reference);

            if (label) {
                label.text = value
            }
        }
    }
}

export default Neo.setupClass(DetailViewportController);
