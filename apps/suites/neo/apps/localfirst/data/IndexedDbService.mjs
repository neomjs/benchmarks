import Base                         from '../../../node_modules/neo.mjs/src/core/Base.mjs';
import {datasetSize}                from '../../../../shared/localFirst/dataset.mjs';
import {createLocalFirstIdbAdapter} from '../../../../shared/localFirst/idbHelpers.mjs';

/**
 * @summary Worker-native IndexedDB snapshot and keyed edit journal running inside `Neo.worker.Data`.
 * Consumes the shared IndexedDB adapter so schema, transactions, and merge logic stay identical to React
 * while keeping all IndexedDB I/O and 50,000-row structured cloning off the browser main thread.
 * @class LocalFirst.data.IndexedDbService
 * @extends Neo.core.Base
 * @singleton
 */
class IndexedDbService extends Base {
    static config = {
        /**
         * @member {String} className='LocalFirst.data.IndexedDbService'
         * @protected
         */
        className: 'LocalFirst.data.IndexedDbService',
        /**
         * @member {String} databaseName='local-first-benchmark-neo'
         * @protected
         */
        databaseName: 'local-first-benchmark-neo',
        /**
         * @member {Number} databaseVersion=1
         * @protected
         */
        databaseVersion: 1,
        /**
         * @member {Object} remote
         * @protected
         */
        remote: {
            app: [
                'applyKeyedEdit',
                'applyKeyedEdits',
                'getPersistedRowsByIds',
                'hydrateSnapshot',
                'probeOffline',
                'seedDataset'
            ]
        },
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * @member {Object|null} adapter=null
     * @protected
     */
    adapter = null

    /**
     * @summary Returns the lazily initialized shared IndexedDB adapter for this worker.
     * @returns {Object}
     * @protected
     */
    getAdapter() {
        if (!this.adapter) {
            this.adapter = createLocalFirstIdbAdapter({
                databaseName   : this.databaseName,
                databaseVersion: this.databaseVersion
            });
        }
        return this.adapter;
    }

    /**
     * @summary Seeds the deterministic 50,000-row snapshot into IndexedDB off the main thread.
     * @param {Object} [data]
     * @param {Number} [data.count=datasetSize]
     * @returns {Promise<Object>}
     */
    async seedDataset({count = datasetSize} = {}) {
        const result = await this.getAdapter().seedDataset(count);
        return {
            ...result,
            workerId: Neo.workerId
        };
    }

    /**
     * @summary Reads the persisted snapshot and keyed edit journal from IndexedDB inside the Data Worker.
     * @returns {Promise<Object>}
     */
    async hydrateSnapshot() {
        const result = await this.getAdapter().hydrateSnapshot();
        return {
            ...result,
            workerId: Neo.workerId
        };
    }

    /**
     * @summary Persists a single incremental keyed edit transaction inside the Data Worker.
     * @param {Object} data
     * @param {Object} data.edit
     * @returns {Promise<Object>}
     */
    async applyKeyedEdit({edit}) {
        return this.getAdapter().applyKeyedEdit(edit);
    }

    /**
     * @summary Persists a batch of keyed edits inside a single Data Worker IndexedDB transaction.
     * @param {Object} data
     * @param {Object[]} data.edits
     * @returns {Promise<Object>}
     */
    async applyKeyedEdits({edits}) {
        return this.getAdapter().applyKeyedEdits(edits);
    }

    /**
     * @summary Reads specific persisted rows directly from IndexedDB for durability verification.
     * @param {Object} data
     * @param {Number[]} data.ids
     * @returns {Promise<Object[]>}
     */
    async getPersistedRowsByIds({ids}) {
        return this.getAdapter().getPersistedRowsByIds(ids);
    }

    /**
     * @summary Executes an untimed uncached network probe directly inside the Data Worker global.
     * @param {Object} data
     * @param {String} data.url
     * @returns {Promise<Object>}
     */
    async probeOffline({url}) {
        try {
            const response = await fetch(url, {cache: 'no-store'});

            return {
                global  : 'neoDataWorker',
                ok      : true,
                status  : response.status,
                workerId: Neo.workerId
            };
        } catch (error) {
            return {
                error   : error?.message || String(error),
                global  : 'neoDataWorker',
                ok      : false,
                workerId: Neo.workerId
            };
        }
    }
}

export default Neo.setupClass(IndexedDbService);
