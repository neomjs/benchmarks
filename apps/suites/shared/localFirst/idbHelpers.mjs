import {
    applyEditToRow,
    datasetSize,
    generateDataset,
    mergeRowsWithEdits
} from './dataset.mjs';

/**
 * @module apps/suites/shared/localFirst/idbHelpers
 * @summary Shared IndexedDB snapshot and keyed edit journal adapter used identically by Neo.mjs
 * inside `Neo.worker.Data` and by React on the browser main thread, requesting explicit strict
 * transaction durability (`{durability: 'strict'}`) on all readwrite commits on both sides.
 */

/**
 * @summary Explicit IndexedDB `IDBTransactionOptions` applied identically to all readwrite transactions
 * on both Neo.mjs and React so commits request OS-flushed durability rather than relaxed browser defaults.
 * @type {Readonly<{durability: 'strict'}>}
 */
export const IDB_WRITE_OPTIONS = Object.freeze({durability: 'strict'});

/**
 * @summary Wraps an `IDBRequest` in a Promise.
 * @param {IDBRequest} request
 * @returns {Promise<*>}
 */
function promisifyRequest(request) {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror   = () => reject(request.error || new Error('IndexedDB request failed'));
    });
}

/**
 * @summary Awaits completion of an `IDBTransaction`.
 * @param {IDBTransaction} tx
 * @returns {Promise<void>}
 */
function awaitTransaction(tx) {
    return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror    = () => reject(tx.error || new Error('IndexedDB transaction failed'));
        tx.onabort    = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    });
}

/**
 * @summary Creates a symmetric IndexedDB storage adapter for the given database name and schema version.
 * @param {Object} options
 * @param {String} options.databaseName
 * @param {Number} [options.databaseVersion=1]
 * @returns {{
 *   openDatabase: () => Promise<IDBDatabase>,
 *   seedDataset: (count?: Number) => Promise<Object>,
 *   hydrateSnapshot: () => Promise<Object>,
 *   applyKeyedEdits: (edits: Object[]) => Promise<Object>,
 *   applyKeyedEdit: (edit: Object) => Promise<Object>,
 *   getPersistedRowsByIds: (ids: Number[]) => Promise<Object[]>
 * }}
 */
export function createLocalFirstIdbAdapter({databaseName, databaseVersion = 1}) {
    let dbPromise = null;

    /**
     * @summary Opens and caches the IndexedDB handle with matched `rows` and `edits` object stores.
     * @returns {Promise<IDBDatabase>}
     */
    function openDatabase() {
        if (!dbPromise) {
            dbPromise = new Promise((resolve, reject) => {
                const request = indexedDB.open(databaseName, databaseVersion);

                request.onupgradeneeded = () => {
                    const db = request.result;

                    if (!db.objectStoreNames.contains('rows')) {
                        db.createObjectStore('rows', {keyPath: 'id'});
                    }

                    if (!db.objectStoreNames.contains('edits')) {
                        db.createObjectStore('edits', {keyPath: 'id'});
                    }
                };

                request.onsuccess = () => resolve(request.result);
                request.onerror   = () => {
                    dbPromise = null;
                    reject(request.error || new Error(`Failed to open IndexedDB database "${databaseName}"`));
                };
            });
        }

        return dbPromise;
    }

    /**
     * @summary Seeds the deterministic dataset snapshot in a single strict-durability readwrite IndexedDB batch transaction.
     * @param {Number} [count=datasetSize]
     * @returns {Promise<Object>}
     */
    async function seedDataset(count = datasetSize) {
        const start      = performance.now();
        const db         = await openDatabase();
        const rows       = generateDataset(count);
        const tx         = db.transaction(['rows', 'edits'], 'readwrite', IDB_WRITE_OPTIONS);
        const durability = tx.durability || IDB_WRITE_OPTIONS.durability;
        const rowsStore  = tx.objectStore('rows');
        const editsStore = tx.objectStore('edits');

        rowsStore.clear();
        editsStore.clear();

        for (let i = 0; i < rows.length; i++) {
            rowsStore.put(rows[i]);
        }

        await awaitTransaction(tx);

        return {
            durability,
            editCount   : 0,
            lastEditId  : null,
            lastEditNote: '',
            rowCount    : rows.length,
            rows,
            storageMs   : Number((performance.now() - start).toFixed(2))
        };
    }

    /**
     * @summary Reads the persisted snapshot and keyed edit journal from IndexedDB and merges edits in O(rows + edits).
     * @returns {Promise<Object>}
     */
    async function hydrateSnapshot() {
        const start      = performance.now();
        const db         = await openDatabase();
        const tx         = db.transaction(['rows', 'edits'], 'readonly');
        const rowsReq    = tx.objectStore('rows').getAll();
        const editsReq   = tx.objectStore('edits').getAll();
        const [rows, edits] = await Promise.all([
            promisifyRequest(rowsReq),
            promisifyRequest(editsReq)
        ]);

        await awaitTransaction(tx);
        mergeRowsWithEdits(rows, edits);

        const latestEdit = edits.reduce((best, item) => {
            if (!best) return item;
            const bestTs = best.updatedAt ?? 0;
            const itemTs = item.updatedAt ?? 0;
            return itemTs >= bestTs ? item : best;
        }, null);

        return {
            editCount   : edits.length,
            lastEditId  : latestEdit ? latestEdit.id : null,
            lastEditNote: latestEdit ? latestEdit.notes : '',
            rowCount    : rows.length,
            rows,
            storageMs   : Number((performance.now() - start).toFixed(2))
        };
    }

    /**
     * @summary Persists a batch of keyed edits inside a single strict-durability readwrite IndexedDB transaction.
     * @param {Object[]} edits
     * @returns {Promise<Object>}
     */
    async function applyKeyedEdits(edits) {
        const start        = performance.now();
        const db           = await openDatabase();
        const tx           = db.transaction(['rows', 'edits'], 'readwrite', IDB_WRITE_OPTIONS);
        const durability   = tx.durability || IDB_WRITE_OPTIONS.durability;
        const rowsStore    = tx.objectStore('rows');
        const editsStore   = tx.objectStore('edits');
        const existingRows = await Promise.all(
            edits.map(edit => promisifyRequest(rowsStore.get(edit.id)))
        );
        const updatedRows = [];
        const baseNow     = Date.now();

        for (let i = 0; i < edits.length; i++) {
            const edit     = edits[i];
            const existing = existingRows[i];

            if (!existing) {
                throw new Error(`Row ${edit.id} not found in IndexedDB rows store`);
            }

            const updated = applyEditToRow(existing, edit);

            rowsStore.put(updated);
            editsStore.put({...edit, updatedAt: baseNow + i});
            updatedRows.push(updated);
        }

        await awaitTransaction(tx);

        const countTx   = db.transaction('edits', 'readonly');
        const editCount = await promisifyRequest(countTx.objectStore('edits').count());

        await awaitTransaction(countTx);

        return {
            durability,
            editCount,
            rows     : updatedRows,
            storageMs: Number((performance.now() - start).toFixed(2))
        };
    }

    /**
     * @summary Persists a single incremental keyed edit inside a strict-durability readwrite IndexedDB transaction.
     * @param {Object} edit
     * @returns {Promise<Object>}
     */
    async function applyKeyedEdit(edit) {
        const start      = performance.now();
        const db         = await openDatabase();
        const tx         = db.transaction(['rows', 'edits'], 'readwrite', IDB_WRITE_OPTIONS);
        const durability = tx.durability || IDB_WRITE_OPTIONS.durability;
        const rowsStore  = tx.objectStore('rows');
        const editsStore = tx.objectStore('edits');
        const existing   = await promisifyRequest(rowsStore.get(edit.id));

        if (!existing) {
            throw new Error(`Row ${edit.id} not found in IndexedDB rows store`);
        }

        const updated = applyEditToRow(existing, edit);

        rowsStore.put(updated);
        editsStore.put({...edit, updatedAt: Date.now()});

        await awaitTransaction(tx);

        const countTx   = db.transaction('edits', 'readonly');
        const editCount = await promisifyRequest(countTx.objectStore('edits').count());

        await awaitTransaction(countTx);

        return {
            durability,
            editCount,
            row      : updated,
            storageMs: Number((performance.now() - start).toFixed(2))
        };
    }

    /**
     * @summary Reads specific persisted rows directly from IndexedDB for durability verification.
     * @param {Number[]} ids
     * @returns {Promise<Object[]>}
     */
    async function getPersistedRowsByIds(ids) {
        const db        = await openDatabase();
        const tx        = db.transaction('rows', 'readonly');
        const rowsStore = tx.objectStore('rows');
        const results   = await Promise.all(
            ids.map(id => promisifyRequest(rowsStore.get(id)))
        );

        await awaitTransaction(tx);
        return results;
    }

    return {
        openDatabase,
        seedDataset,
        hydrateSnapshot,
        applyKeyedEdits,
        applyKeyedEdit,
        getPersistedRowsByIds
    };
}
