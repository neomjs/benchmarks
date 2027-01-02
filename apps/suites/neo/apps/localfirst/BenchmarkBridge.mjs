import Base          from '../../node_modules/neo.mjs/src/core/Base.mjs';
import {datasetSize} from '../../../shared/localFirst/dataset.mjs';

/**
 * @summary App Worker coordinator bridging Main Thread benchmark commands with `Neo.worker.Data` IndexedDB storage
 * and the virtualized grid.
 * @class LocalFirst.BenchmarkBridge
 * @extends Neo.core.Base
 * @singleton
 */
class BenchmarkBridge extends Base {
    static config = {
        /**
         * @member {String} className='LocalFirst.BenchmarkBridge'
         * @protected
         */
        className: 'LocalFirst.BenchmarkBridge',
        /**
         * @member {Object} remote
         * @protected
         */
        remote: {
            main: [
                'applyEdits',
                'applySingleEdit',
                'getRowsByIds',
                'getState',
                'probeWorkers',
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
     * @member {Neo.controller.Application|null} app=null
     * @protected
     */
    app = null
    /**
     * @member {Promise<Object>|null} dataServicePromise=null
     * @protected
     */
    dataServicePromise = null
    /**
     * @member {Number} editCount=0
     * @protected
     */
    editCount = 0
    /**
     * @member {Boolean} hydrated=false
     * @protected
     */
    hydrated = false
    /**
     * @member {Number|null} lastEditId=null
     * @protected
     */
    lastEditId = null
    /**
     * @member {String} lastEditNote=''
     * @protected
     */
    lastEditNote = ''
    /**
     * @member {Number} lastDataWorkerStorageMs=0
     * @protected
     */
    lastDataWorkerStorageMs = 0
    /**
     * @member {Number} lastStorageMs=0
     * @protected
     */
    lastStorageMs = 0
    /**
     * @member {String} storageState='loading'
     * @protected
     */
    storageState = 'loading'
    /**
     * @member {LocalFirst.view.Viewport|null} viewport=null
     * @protected
     */
    viewport = null

    /**
     * @summary Loads `LocalFirst.data.IndexedDbService` inside `Neo.worker.Data` and awaits its remote proxy registration.
     * @returns {Promise<Object>}
     * @protected
     */
    ensureDataService() {
        let me = this;

        if (!me.dataServicePromise) {
            me.dataServicePromise = (async () => {
                const loaded = await Neo.worker.Data.loadModule({
                    path: 'apps/localfirst/data/IndexedDbService'
                });

                if (!loaded?.success) {
                    throw new Error(`Failed to load Data Worker IndexedDbService: ${loaded?.error || 'unknown error'}`);
                }

                const start = performance.now();

                while (performance.now() - start < 15000) {
                    const service = globalThis.LocalFirst?.data?.IndexedDbService;

                    if (service?.hydrateSnapshot) {
                        return service;
                    }

                    await new Promise(resolve => setTimeout(resolve, 10));
                }

                throw new Error('Timed out waiting for LocalFirst.data.IndexedDbService remote proxy in App Worker');
            })();
        }

        return me.dataServicePromise;
    }

    /**
     * @summary Resolves the active `LocalFirst.view.Viewport` and its `MainStore`.
     * @returns {Promise<{grid: LocalFirst.view.GridContainer, store: LocalFirst.MainStore, viewport: LocalFirst.view.Viewport}>}
     * @protected
     */
    async resolveViews() {
        const start = performance.now();

        while (performance.now() - start < 15000) {
            const app      = this.app || Neo.appsByName?.LocalFirst?.[0] || Object.values(Neo.apps || {})[0];
            const viewport = this.viewport || app?.mainView;
            const grid     = viewport?.getReference('grid');
            const store    = grid?.store;

            if (viewport?.mounted && grid && store) {
                this.app      = app;
                this.viewport = viewport;
                return {grid, store, viewport};
            }

            await new Promise(resolve => setTimeout(resolve, 10));
        }

        throw new Error('Timed out waiting for LocalFirst viewport and grid mount');
    }

    /**
     * @summary Hydrates the grid automatically from Data Worker IndexedDB on cold startup.
     * @param {Neo.controller.Application} [app]
     * @returns {Promise<Object>}
     */
    async bootAndHydrate(app) {
        let me = this;

        if (app) {
            me.app = app;
        }

        const [service, {store, viewport}] = await Promise.all([
            me.ensureDataService(),
            me.resolveViews()
        ]);

        const hydrateStart = performance.now();
        const snapshot     = await service.hydrateSnapshot({});

        me.editCount               = snapshot.editCount;
        me.lastEditId              = snapshot.lastEditId;
        me.lastEditNote            = snapshot.lastEditNote || '';
        me.lastDataWorkerStorageMs = snapshot.storageMs;
        me.lastStorageMs           = Number((performance.now() - hydrateStart).toFixed(2));
        me.storageState            = snapshot.rowCount > 0 ? 'hydrated' : 'empty';
        me.hydrated                = true;

        if (snapshot.rowCount > 0) {
            store.replaceDataset(snapshot.rows);
        }

        await viewport.setHydrationState({
            editCount   : me.editCount,
            hydrated    : true,
            lastEditId  : me.lastEditId,
            lastEditNote: me.lastEditNote,
            rowCount    : store.getCount(),
            storageState: me.storageState
        });

        return me.getState();
    }

    /**
     * @summary Seeds 50,000 deterministic rows into Data Worker IndexedDB and renders them in the grid.
     * @param {Object} [data]
     * @param {Number} [data.count=datasetSize]
     * @returns {Promise<Object>}
     */
    async seedDataset({count = datasetSize} = {}) {
        let me = this;

        const [service, {store, viewport}] = await Promise.all([
            me.ensureDataService(),
            me.resolveViews()
        ]);

        const result = await service.seedDataset({count});

        store.replaceDataset(result.rows);

        me.editCount     = 0;
        me.lastEditId    = null;
        me.lastEditNote  = '';
        me.lastStorageMs = result.storageMs;
        me.storageState  = 'hydrated';
        me.hydrated      = true;

        await viewport.setHydrationState({
            editCount   : me.editCount,
            hydrated    : true,
            lastEditId  : null,
            lastEditNote: '',
            rowCount    : store.getCount(),
            storageState: me.storageState
        });

        return {
            ...me.getState(),
            durability: result.durability
        };
    }

    /**
     * @summary Applies and persists a batch of keyed edits via Data Worker IndexedDB and updates the grid.
     * @param {Object} data
     * @param {Object[]} data.edits
     * @returns {Promise<Object>}
     */
    async applyEdits({edits}) {
        let me = this;

        const [service, {store, viewport}] = await Promise.all([
            me.ensureDataService(),
            me.resolveViews()
        ]);

        const persisted = await service.applyKeyedEdits({edits});

        for (const edit of edits) {
            store.applyRowEdit(edit);
        }

        const lastEdit   = edits.length > 0 ? edits[edits.length - 1] : null;
        me.editCount     = persisted.editCount;
        me.lastEditId    = lastEdit ? lastEdit.id : me.lastEditId;
        me.lastEditNote  = lastEdit ? lastEdit.notes : me.lastEditNote;
        me.lastStorageMs = persisted.storageMs;

        await viewport.setHydrationState({
            editCount   : me.editCount,
            hydrated    : me.hydrated,
            lastEditId  : me.lastEditId,
            lastEditNote: me.lastEditNote,
            rowCount    : store.getCount(),
            storageState: me.storageState
        });

        return {
            ...me.getState(),
            durability: persisted.durability,
            storageMs : persisted.storageMs
        };
    }

    /**
     * @summary Applies and persists one incremental keyed edit via Data Worker IndexedDB, updates the grid store
     * and status bar VDOM, and awaits VDOM delta completion.
     * @param {Object} data
     * @param {Object} data.edit
     * @returns {Promise<Object>}
     */
    async applySingleEdit({edit}) {
        let me = this;

        const [service, {grid, store, viewport}] = await Promise.all([
            me.ensureDataService(),
            me.resolveViews()
        ]);

        const persisted = await service.applyKeyedEdit({edit});

        store.applyRowEdit(edit);

        me.editCount     = persisted.editCount;
        me.lastEditId    = edit.id;
        me.lastEditNote  = edit.notes;
        me.lastStorageMs = persisted.storageMs;

        const updates = [
            viewport.setHydrationState({
                editCount   : me.editCount,
                hydrated    : me.hydrated,
                lastEditId  : me.lastEditId,
                lastEditNote: me.lastEditNote,
                rowCount    : store.getCount(),
                storageState: me.storageState
            })
        ];

        if (grid?.body?.promiseUpdate && (grid.body.needsUpdate || grid.body.isUpdating)) {
            updates.push(grid.body.promiseUpdate());
        }

        await Promise.all(updates);

        return {
            ...me.getState(),
            durability: persisted.durability,
            storageMs : persisted.storageMs
        };
    }

    /**
     * @summary Returns requested rows either from the live App Worker store or directly from Data Worker IndexedDB.
     * @param {Object} data
     * @param {Boolean} [data.fromIndexedDb=false]
     * @param {Number[]} data.ids
     * @returns {Promise<Object[]>}
     */
    async getRowsByIds({fromIndexedDb = false, ids}) {
        if (fromIndexedDb) {
            const service = await this.ensureDataService();
            return service.getPersistedRowsByIds({ids});
        }

        const {store} = await this.resolveViews();
        return store.getPlainRowsByIds(ids);
    }

    /**
     * @summary Returns the current hydration and storage state summary.
     * @returns {Object}
     */
    getState() {
        const app      = this.app || Neo.appsByName?.LocalFirst?.[0] || Object.values(Neo.apps || {})[0];
        const viewport = this.viewport || app?.mainView;
        const grid     = viewport?.getReference('grid');
        const store    = grid?.store;

        return {
            arm                    : 'neo',
            editCount              : this.editCount,
            hydrated               : this.hydrated,
            lastDataWorkerStorageMs: this.lastDataWorkerStorageMs,
            lastEditId             : this.lastEditId,
            lastEditNote           : this.lastEditNote,
            lastStorageMs          : this.lastStorageMs,
            rowCount               : store?.getCount() ?? 0,
            storageState           : this.storageState,
            workerId               : Neo.workerId
        };
    }

    /**
     * @summary Executes untimed uncached network probes across live App Worker and Data Worker globals.
     * @param {Object} data
     * @param {String} data.baseUrl
     * @returns {Promise<Object[]>}
     */
    async probeWorkers({baseUrl}) {
        let appProbe;

        try {
            const response = await fetch(`${baseUrl}&global=neoAppWorker`, {cache: 'no-store'});

            appProbe = {
                global  : 'neoAppWorker',
                ok      : true,
                status  : response.status,
                workerId: Neo.workerId
            };
        } catch (error) {
            appProbe = {
                error   : error?.message || String(error),
                global  : 'neoAppWorker',
                ok      : false,
                workerId: Neo.workerId
            };
        }

        const service   = await this.ensureDataService();
        const dataProbe = await service.probeOffline({url: `${baseUrl}&global=neoDataWorker`});

        return [appProbe, dataProbe];
    }
}

export default Neo.setupClass(BenchmarkBridge);
