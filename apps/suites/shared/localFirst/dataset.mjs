/**
 * @module apps/suites/shared/localFirst/dataset
 * @summary Shared deterministic 50,000-row dataset, keyed edit sequences, column schema, and locked viewport
 * geometry consumed identically by both Neo.mjs and React Local-First IndexedDB benchmark comparators.
 */

/**
 * @summary Shared viewport, toolbar, row, and configured header geometry for both comparators
 * (rendered header is 36px on Neo and 37px on React including AG Grid's 1px header border).
 * @type {Readonly<{rowHeight: Number, headerHeight: Number, toolbarHeight: Number, viewport: Readonly<{width: Number, height: Number}>}>}
 */
export const GRID_LAYOUT = Object.freeze({
    rowHeight    : 32,
    headerHeight : 36,
    toolbarHeight: 48,
    viewport     : Object.freeze({
        width : 1280,
        height: 720
    })
});

/**
 * @summary Locked 9-column schema shared identically by Neo.mjs Grid and React AG Grid (total width 1110px < 1280px).
 * @type {ReadonlyArray<Readonly<{align: 'left'|'right', field: String, headerName: String, width: Number}>>}
 */
export const COLUMNS = Object.freeze([
    Object.freeze({align: 'right', field: 'id',       headerName: 'ID',       width: 75}),
    Object.freeze({align: 'left',  field: 'sku',      headerName: 'SKU',      width: 115}),
    Object.freeze({align: 'left',  field: 'title',    headerName: 'Title',    width: 190}),
    Object.freeze({align: 'left',  field: 'category', headerName: 'Category', width: 110}),
    Object.freeze({align: 'left',  field: 'status',   headerName: 'Status',   width: 100}),
    Object.freeze({align: 'right', field: 'quantity', headerName: 'Qty',      width: 80}),
    Object.freeze({align: 'right', field: 'price',    headerName: 'Price',    width: 90}),
    Object.freeze({align: 'left',  field: 'notes',    headerName: 'Notes',    width: 280}),
    Object.freeze({align: 'right', field: 'revision', headerName: 'Rev',      width: 70})
]);

export const datasetSize = 50000;

const categories = Object.freeze(['Compute', 'Storage', 'Network', 'Memory', 'Edge', 'Telemetry']);

const statuses = Object.freeze(['Active', 'Pending', 'Verified', 'Queued']);

const codenames = Object.freeze(['Atlas', 'Helios', 'Kepler', 'Lyra', 'Orion', 'Polaris', 'Vega', 'Zephyr']);

/**
 * @summary Generates a deterministic baseline row record for the given 1-based integer identifier.
 * @param {Number} id
 * @returns {Object}
 */
export function createRow(id) {
    const skuNumber = String(id).padStart(5, '0');

    return {
        id,
        sku     : `SKU-${skuNumber}`,
        title   : `Item ${skuNumber} - ${codenames[id % codenames.length]}`,
        category: categories[id % categories.length],
        status  : statuses[id % statuses.length],
        quantity: ((id * 17) % 500) + 1,
        price   : Number((10 + ((id * 37) % 990) + ((id % 99) / 100)).toFixed(2)),
        notes   : `Baseline record ${id}`,
        revision: 0
    };
}

/**
 * @summary Generates the deterministic baseline dataset of `count` rows.
 * @param {Number} [count=datasetSize]
 * @returns {Object[]}
 */
export function generateDataset(count = datasetSize) {
    const rows = new Array(count);

    for (let i = 0; i < count; i++) {
        rows[i] = createRow(i + 1);
    }

    return rows;
}

const initialEditIds = [
    1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    25, 100, 500, 1250, 2500,
    5000, 10000, 15000, 20000, 25000,
    30000, 35000, 40000, 45000, 50000
];

/**
 * @summary 25 deterministic keyed edits persisted online prior to cold offline restart.
 * Includes rows 1..10 (visible in the initial viewport) plus rows spanning the entire 50,000-row table.
 * @type {ReadonlyArray<Readonly<{id: Number, quantity: Number, status: String, notes: String, revision: Number}>>}
 */
export const initialKeyedEdits = Object.freeze(initialEditIds.map((id, index) => Object.freeze({
    id,
    quantity: 700 + index * 3,
    status  : 'Verified',
    notes   : `Durable edit ${index + 1} for row ${id}`,
    revision: 1
})));

const rapidEditIds = [
    1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    50, 250, 750, 1500, 3000,
    6000, 12000, 18000, 24000, 30000,
    36000, 42000, 46000, 48000, 50000
];

/**
 * @summary 25 deterministic keyed edits applied sequentially while offline with the origin stopped.
 * Rows 1..10 are visible in the initial viewport; all 25 update both IndexedDB and visible screen state.
 * @type {ReadonlyArray<Readonly<{id: Number, quantity: Number, status: String, notes: String, revision: Number}>>}
 */
export const rapidOfflineEdits = Object.freeze(rapidEditIds.map((id, index) => Object.freeze({
    id,
    quantity: 900 + index * 5,
    status  : 'Active',
    notes   : `Offline rapid edit ${index + 1} for row ${id}`,
    revision: 2
})));

/**
 * @summary 5 deterministic keyed edits used exclusively during the discarded warm-up pass.
 * @type {ReadonlyArray<Readonly<{id: Number, quantity: Number, status: String, notes: String, revision: Number}>>}
 */
export const warmupOfflineEdits = Object.freeze([1, 2, 3, 500, 50000].map((id, index) => Object.freeze({
    id,
    quantity: 810 + index * 4,
    status  : 'Active',
    notes   : `Warmup edit ${index + 1} for row ${id}`,
    revision: 2
})));

/**
 * @summary Applies an edit patch onto a baseline row object without mutating the input patch.
 * @param {Object} row
 * @param {Object} edit
 * @returns {Object}
 */
export function applyEditToRow(row, edit) {
    return {
        ...row,
        quantity: edit.quantity,
        status  : edit.status,
        notes   : edit.notes,
        revision: edit.revision
    };
}

/**
 * @summary Merges keyed edit journal entries onto a loaded row snapshot in O(rows + edits) time.
 * @param {Object[]} rows
 * @param {Object[]} edits
 * @returns {Object[]}
 */
export function mergeRowsWithEdits(rows, edits) {
    if (!edits || edits.length === 0) {
        return rows;
    }

    const editMap = new Map();

    for (const edit of edits) {
        editMap.set(edit.id, edit);
    }

    for (let i = 0; i < rows.length; i++) {
        const row  = rows[i];
        const edit = editMap.get(row.id);

        if (edit && edit.revision >= row.revision) {
            rows[i] = applyEditToRow(row, edit);
        }
    }

    return rows;
}
