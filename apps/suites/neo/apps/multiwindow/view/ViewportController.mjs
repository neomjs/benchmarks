import Controller             from '../../../node_modules/neo.mjs/src/controller/Component.mjs';
import {getSharedOrdersStore} from '../store/SharedOrders.mjs';

/**
 * @summary Orchestrates Window 1 (Master) benchmark actions against the shared SharedWorker store and opens Window 2.
 * @class MultiWindow.view.ViewportController
 * @extends Neo.controller.Component
 */
class ViewportController extends Controller {
    static config = {
        /**
         * @member {String} className='MultiWindow.view.ViewportController'
         * @protected
         */
        className: 'MultiWindow.view.ViewportController'
    }

    /**
     * @summary Unsubscribes store listeners when the Master window controller is destroyed.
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
     * @summary Applies the next deterministic 1,000-row bulk batch mutation to the shared store.
     */
    onBulkUpdateClick() {
        getSharedOrdersStore().applyBulkBatchEdit()
    }

    /**
     * @summary Subscribes to shared store changes and renders initial Master status readouts.
     */
    onComponentConstructed() {
        super.onComponentConstructed();

        let me    = this,
            store = getSharedOrdersStore();

        me.storeListeners = {
            filter    : me.syncMasterReadouts,
            load      : me.syncMasterReadouts,
            rowsChange: me.syncMasterReadouts,
            scope     : me
        };

        store.on({...me.storeListeners});
        me.syncMasterReadouts()
    }

    /**
     * @summary Applies the next deterministic single-row edit to anchor row `id = 1`.
     */
    onEditSingleRowClick() {
        getSharedOrdersStore().applySingleRowEdit()
    }

    /**
     * @summary Clears the region filter so all 50,000 rows are active across both windows.
     */
    onFilterAllClick() {
        getSharedOrdersStore().setRegionFilter('ALL')
    }

    /**
     * @summary Filters the shared store to `region === 'EMEA'` across both windows.
     */
    onFilterEmeaClick() {
        getSharedOrdersStore().setRegionFilter('EMEA')
    }

    /**
     * @summary Opens the live synchronized Detail/Summary child application in a second browser window.
     * @returns {Promise<void>}
     */
    async onOpenDetailWindowClick() {
        let {windowId} = this.component;

        await Neo.Main.windowOpen({
            url           : './childapps/detail/index.html',
            windowFeatures: 'width=1280,height=800',
            windowId,
            windowName    : 'multiWindowDetail'
        })
    }

    /**
     * @summary Restores default `id` ascending sort order across both windows.
     */
    onSortIdAscClick() {
        getSharedOrdersStore().setSortMode('id:ASC')
    }

    /**
     * @summary Sorts the shared store by `notional` descending across both windows.
     */
    onSortNotionalDescClick() {
        getSharedOrdersStore().setSortMode('notional:DESC')
    }

    /**
     * @summary Synchronizes the Master window toolbar row-count and revision readout labels with the shared store.
     */
    syncMasterReadouts() {
        let me             = this,
            store          = getSharedOrdersStore(),
            rowCountLabel  = me.getReference('master-row-count'),
            revisionLabel  = me.getReference('master-revision');

        if (rowCountLabel) {
            rowCountLabel.text = String(store.getCount())
        }

        if (revisionLabel) {
            revisionLabel.text = store.revisionTag
        }
    }
}

export default Neo.setupClass(ViewportController);
