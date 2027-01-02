/**
 * @module apps/suites/shared/multiWindow/dataset
 * @summary Deterministic 50,000-row trading-ledger dataset, shared layout/column contracts, delta payload builders,
 * and summary aggregation shared identically by both the Neo.mjs SharedWorker and React + AG Grid + BroadcastChannel
 * multi-window comparators.
 */

/**
 * @summary Default dataset size used by both multi-window comparators.
 * @type {Number}
 */
export const defaultRowCount = 50000;

/**
 * @summary Default deterministic PRNG seed so every comparator and verification run builds identical rows.
 * @type {Number}
 */
export const defaultSeed = 55001;

/**
 * @summary Default row count mutated in each bulk-batch benchmark operation.
 * @type {Number}
 */
export const bulkBatchSize = 1000;

/**
 * @summary Locked viewport, toolbar, header, and row geometry shared by Neo.mjs and React + AG Grid so both
 * windows render the exact same row height (`32px`) and identical visible row counts.
 * @type {Readonly<{headerHeight: Number, rowHeight: Number, toolbarHeight: Number, viewport: Readonly<{height: Number, width: Number}>}>}
 */
export const GRID_LAYOUT = Object.freeze({
    headerHeight : 36,
    rowHeight    : 32,
    toolbarHeight: 48,
    viewport     : Object.freeze({
        height: 800,
        width : 1280
    })
});

/**
 * @summary Canonical 10-column schema shared identically by both Neo.mjs `OrdersGrid` and React `AgGridReact`.
 * @type {ReadonlyArray<Readonly<{align: 'left'|'right', field: String, headerName: String, width: Number}>>}
 */
export const COLUMNS = Object.freeze([
    Object.freeze({align: 'right', field: 'id',       headerName: '#',        width: 75}),
    Object.freeze({align: 'left',  field: 'code',     headerName: 'Order',    width: 115}),
    Object.freeze({align: 'left',  field: 'account',  headerName: 'Account',  width: 155}),
    Object.freeze({align: 'left',  field: 'region',   headerName: 'Region',   width: 90}),
    Object.freeze({align: 'left',  field: 'desk',     headerName: 'Desk',     width: 120}),
    Object.freeze({align: 'right', field: 'price',    headerName: 'Price',    width: 100}),
    Object.freeze({align: 'right', field: 'quantity', headerName: 'Qty',      width: 95}),
    Object.freeze({align: 'right', field: 'notional', headerName: 'Notional', width: 125}),
    Object.freeze({align: 'left',  field: 'status',   headerName: 'Status',   width: 105}),
    Object.freeze({align: 'right', field: 'revision', headerName: 'Rev',      width: 75})
]);

/**
 * @summary Canonical region values distributed across the dataset.
 * @type {String[]}
 */
export const regions = ['AMER', 'EMEA', 'APAC', 'LATAM'];

/**
 * @summary Canonical desk names distributed across the dataset.
 * @type {String[]}
 */
export const desks = ['Equities', 'FX', 'Rates', 'Credit', 'Commodities', 'Crypto'];

/**
 * @summary Canonical order lifecycle statuses distributed across the dataset.
 * @type {String[]}
 */
export const statuses = ['Active', 'Review', 'Escalated', 'Settled'];

const accountPrefixes = [
    'Alpha', 'Apex', 'Beacon', 'Citadel', 'Delta', 'Helios', 'Meridian', 'Nimbus',
    'Orion', 'Polaris', 'Quantum', 'Summit', 'Vanguard', 'Vertex', 'Zenith'
];

/**
 * @summary Creates a deterministic Mulberry32 pseudo-random generator returning floats in `[0, 1)`.
 * @param {Number} seed Integer seed value.
 * @returns {Function} Zero-arg PRNG function.
 */
export function createSeededRandom(seed = defaultSeed) {
    let state = seed >>> 0;

    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

/**
 * @summary Formats an integer row id into its fixed-width order code (e.g. `1` → `'ORD-00001'`).
 * @param {Number} id Positive 1-based row id.
 * @returns {String}
 */
export function formatOrderCode(id) {
    return `ORD-${String(id).padStart(5, '0')}`
}

/**
 * @summary Generates a deterministic flat array of order rows with fixed anchor rows (`id` 1, 2, 3) so
 * single-row edits, EMEA filtering, and notional-descending sorting resolve to exact verifiable records.
 * @param {Number} [rowCount=defaultRowCount] Number of rows to generate.
 * @param {Number} [seed=defaultSeed] Deterministic PRNG seed.
 * @returns {Object[]}
 */
export function generateDataset(rowCount = defaultRowCount, seed = defaultSeed) {
    const nextRand = createSeededRandom(seed),
          rows     = new Array(rowCount);

    for (let index = 0; index < rowCount; index++) {
        const id = index + 1;

        if (id === 1) {
            rows[index] = {
                id,
                code    : formatOrderCode(id),
                account : 'Alpha Desk 01',
                region  : 'EMEA',
                desk    : 'Equities',
                price   : 100,
                quantity: 500,
                notional: 50000,
                status  : 'Active',
                revision: 0
            };
            continue
        }

        if (id === 2) {
            rows[index] = {
                id,
                code    : formatOrderCode(id),
                account : 'Apex Desk 02',
                region  : 'AMER',
                desk    : 'FX',
                price   : 1000,
                quantity: 10000,
                notional: 10000000,
                status  : 'Escalated',
                revision: 0
            };
            continue
        }

        if (id === 3) {
            rows[index] = {
                id,
                code    : formatOrderCode(id),
                account : 'Beacon Desk 03',
                region  : 'EMEA',
                desk    : 'Rates',
                price   : 950,
                quantity: 9500,
                notional: 9025000,
                status  : 'Active',
                revision: 0
            };
            continue
        }

        const region   = regions[Math.floor(nextRand() * regions.length)],
              desk     = desks[Math.floor(nextRand() * desks.length)],
              status   = statuses[Math.floor(nextRand() * statuses.length)],
              prefix   = accountPrefixes[Math.floor(nextRand() * accountPrefixes.length)],
              deskNum  = String((id % 64) + 1).padStart(2, '0'),
              price    = Math.round((10 + nextRand() * 480) * 100) / 100,
              quantity = 10 + Math.floor(nextRand() * 9500),
              notional = Math.round(price * quantity);

        rows[index] = {
            id,
            code    : formatOrderCode(id),
            account : `${prefix} Desk ${deskNum}`,
            region,
            desk,
            price,
            quantity,
            notional,
            status,
            revision: 0
        }
    }

    return rows
}

/**
 * @summary Builds a deterministic single-row delta patch targeting anchor row `id = 1` (`ORD-00001`).
 * @param {Number} [revision=1] Monotonic edit revision number.
 * @returns {{id: Number, price: Number, quantity: Number, notional: Number, status: String, revision: Number}}
 */
export function createSingleRowEdit(revision = 1) {
    const price    = Math.round((250 + revision * 1.25) * 100) / 100,
          quantity = 750 + revision * 10,
          notional = Math.round(price * quantity);

    return {
        id      : 1,
        price,
        quantity,
        notional,
        status  : revision % 2 === 1 ? 'Escalated' : 'Review',
        revision
    }
}

/**
 * @summary Builds a deterministic delta batch updating `count` consecutive rows (`startId..startId+count-1`)
 * while preserving the global (`id = 2`) and EMEA (`id = 3`) notional-descending sort maxima.
 * @param {Number} [count=bulkBatchSize] Number of rows in the batch.
 * @param {Number} [revision=1] Monotonic batch revision number.
 * @param {Number} [startId=1] First 1-based row id to update.
 * @returns {Array<{id: Number, price: Number, quantity: Number, notional: Number, status: String, revision: Number}>}
 */
export function createBulkBatchEdits(count = bulkBatchSize, revision = 1, startId = 1) {
    const patches = new Array(count);

    for (let offset = 0; offset < count; offset++) {
        const id = startId + offset;
        let price, quantity, status;

        if (id === 2) {
            price    = Math.round((1000 + revision * 1.5) * 100) / 100;
            quantity = 10000 + revision;
            status   = 'Escalated'
        } else if (id === 3) {
            price    = Math.round((950 + revision * 1.25) * 100) / 100;
            quantity = 9500 + revision;
            status   = 'Review'
        } else {
            price    = Math.round((50 + ((id * 17 + revision * 31) % 400) + ((id % 97) / 100)) * 100) / 100;
            quantity = 100 + ((id * 29 + revision * 13) % 4500);
            status   = statuses[(id + revision) % statuses.length]
        }

        patches[offset] = {
            id,
            price,
            quantity,
            notional: Math.round(price * quantity),
            status,
            revision
        }
    }

    return patches
}

/**
 * @summary Computes exact row count, revised row count (`revision > 0`), and total notional sum over an array of
 * raw row objects or hydrated records without allocating intermediate arrays or hydrating Turbo Mode records.
 * @param {Object[]} rows Active rows (or full dataset when paired with `regionFilter`).
 * @param {String} [regionFilter='ALL'] Optional region filter (`'ALL'` includes all rows).
 * @returns {{rowCount: Number, revisedCount: Number, totalNotional: Number}}
 */
export function computeSummary(rows, regionFilter = 'ALL') {
    let rowCount      = 0,
        revisedCount  = 0,
        totalNotional = 0;

    const filterActive = regionFilter && regionFilter !== 'ALL';

    for (let index = 0, len = rows.length; index < len; index++) {
        const row = rows[index];

        if (!row) continue;
        if (filterActive && row.region !== regionFilter) continue;

        rowCount++;
        if (row.revision > 0) {
            revisedCount++
        }
        totalNotional += row.notional
    }

    return {rowCount, revisedCount, totalNotional}
}
