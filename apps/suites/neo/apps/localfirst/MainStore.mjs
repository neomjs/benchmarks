import Model from './MainModel.mjs';
import Store from '../../node_modules/neo.mjs/src/data/Store.mjs';

/**
 * @summary Turbo-mode `Neo.data.Store` holding the 50,000-row local-first dataset inside the App Worker.
 * @class LocalFirst.MainStore
 * @extends Neo.data.Store
 */
class MainStore extends Store {
    static config = {
        /**
         * @member {String} className='LocalFirst.MainStore'
         * @protected
         */
        className: 'LocalFirst.MainStore',
        /**
         * @member {Boolean} autoInitRecords=false
         */
        autoInitRecords: false,
        /**
         * @member {String} keyProperty='id'
         */
        keyProperty: 'id',
        /**
         * @member {Neo.data.Model} model=Model
         * @reactive
         */
        model: Model
    }

    /**
     * @summary Replaces the entire dataset using lazy Turbo Mode record creation.
     * @param {Object[]} rows
     */
    replaceDataset(rows) {
        let me = this;

        if (me.items?.length > 0) {
            me.clearSilent();
        }

        if (rows?.length > 0) {
            me.add(rows, false);
        }
    }

    /**
     * @summary Applies an incremental keyed edit to a single record so the virtualized grid updates surgically.
     * @param {Object} edit
     * @returns {Object|null} Plain snapshot of the updated row.
     */
    applyRowEdit(edit) {
        let record = this.get(edit.id);

        if (!record) {
            return null;
        }

        record.set({
            notes   : edit.notes,
            quantity: edit.quantity,
            revision: edit.revision,
            status  : edit.status
        });

        return {
            category: record.category,
            id      : record.id,
            notes   : record.notes,
            price   : record.price,
            quantity: record.quantity,
            revision: record.revision,
            sku     : record.sku,
            status  : record.status,
            title   : record.title
        };
    }

    /**
     * @summary Returns plain row snapshots for the requested keys.
     * @param {Number[]} ids
     * @returns {Object[]}
     */
    getPlainRowsByIds(ids) {
        return ids.map(id => {
            const item = this.get(id);

            if (!item) {
                return null;
            }

            return {
                category: item.category,
                id      : item.id,
                notes   : item.notes,
                price   : item.price,
                quantity: item.quantity,
                revision: item.revision,
                sku     : item.sku,
                status  : item.status,
                title   : item.title
            };
        });
    }
}

export default Neo.setupClass(MainStore);
