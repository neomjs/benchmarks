/**
 * @summary Shared deterministic 100,000-row virtualized grid dataset and column contract for both Neo.mjs and React canvas-grid comparators.
 */

export const FIRSTNAMES = Object.freeze([
    'Amanda', 'Andrew', 'Anthony', 'Ashley', 'Barbara', 'Brian', 'Carol', 'Charles',
    'Daniel', 'David', 'Elena', 'Emily', 'George', 'Hannah', 'James', 'Jennifer',
    'Jessica', 'John', 'Julia', 'Kevin', 'Liam', 'Linda', 'Lucas', 'Margaret',
    'Mary', 'Matthew', 'Michael', 'Nora', 'Oliver', 'Sarah', 'Sophia', 'Tobias'
]);

export const LASTNAMES = Object.freeze([
    'Adams', 'Allen', 'Anderson', 'Baker', 'Brown', 'Campbell', 'Carter', 'Clark',
    'Davis', 'Flores', 'Garcia', 'Green', 'Hall', 'Harris', 'Hill', 'Jackson',
    'Johnson', 'Jones', 'King', 'Lee', 'Lewis', 'Martin', 'Miller', 'Moore',
    'Nelson', 'Nguyen', 'Roberts', 'Scott', 'Smith', 'Taylor', 'Uhlig', 'Walker'
]);

export const SECTORS = Object.freeze([
    'Compute', 'Photonics', 'Robotics', 'Storage',
    'Telemetry', 'GridOps', 'Aero', 'Quantum'
]);

export const REGIONS = Object.freeze(['AMER', 'EMEA', 'APAC', 'LATAM']);

export const STATUSES = Object.freeze(['Active', 'Degraded', 'Standby', 'Calibrating']);

export const DATASET_CONTRACT = Object.freeze({
    version      : '1.0.0',
    rowCount     : 100000,
    columnCount  : 17,
    rowHeight    : 32,
    headerHeight : 36,
    seed         : 0x57C4A501,
    filterTargets: Object.freeze(['Amanda', 'Tobias', 'Sophia'])
});

export const COLUMNS = Object.freeze([
    {field: 'id',        headerName: '#',         width: 80,  type: 'Int',    align: 'right'},
    {field: 'symbol',    headerName: 'Symbol',    width: 105, type: 'String', align: 'left'},
    {field: 'sector',    headerName: 'Sector',    width: 115, type: 'String', align: 'left'},
    {field: 'region',    headerName: 'Region',    width: 85,  type: 'String', align: 'left'},
    {field: 'status',    headerName: 'Status',    width: 110, type: 'String', align: 'left'},
    {field: 'firstname', headerName: 'Firstname', width: 120, type: 'String', align: 'left'},
    {field: 'lastname',  headerName: 'Lastname',  width: 120, type: 'String', align: 'left'},
    {field: 'score',     headerName: 'Score',     width: 90,  type: 'Int',    align: 'right'},
    {field: 'latency',   headerName: 'Latency',   width: 90,  type: 'Int',    align: 'right'},
    {field: 'metric1',   headerName: 'Metric 1',  width: 95,  type: 'Int',    align: 'right'},
    {field: 'metric2',   headerName: 'Metric 2',  width: 95,  type: 'Int',    align: 'right'},
    {field: 'metric3',   headerName: 'Metric 3',  width: 95,  type: 'Int',    align: 'right'},
    {field: 'metric4',   headerName: 'Metric 4',  width: 95,  type: 'Int',    align: 'right'},
    {field: 'metric5',   headerName: 'Metric 5',  width: 95,  type: 'Int',    align: 'right'},
    {field: 'metric6',   headerName: 'Metric 6',  width: 95,  type: 'Int',    align: 'right'},
    {field: 'metric7',   headerName: 'Metric 7',  width: 95,  type: 'Int',    align: 'right'},
    {field: 'metric8',   headerName: 'Metric 8',  width: 95,  type: 'Int',    align: 'right'}
]);

/**
 * @summary Pure deterministic 32-bit integer hash mixer for reproducible O(1) row synthesis.
 * @param {Number} value
 * @returns {Number} Unsigned 32-bit integer
 */
function mix32(value) {
    let h = (value ^ DATASET_CONTRACT.seed) >>> 0;
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
    return (h ^ (h >>> 16)) >>> 0;
}

/**
 * @summary Deterministically computes row `index` (0-based) in O(1) without mutable PRNG state.
 * @param {Number} index Zero-based row index in `[0, rowCount)`.
 * @returns {Object}
 */
export function getRow(index) {
    const h1 = mix32(index + 1);
    const h2 = mix32((index + 1) * 2654435761);
    const h3 = mix32((index + 1) * 1597334677);

    return {
        id       : index + 1,
        symbol   : `SYM-${String(h1 % 64).padStart(3, '0')}`,
        sector   : SECTORS[(h1 >>> 6) & 7],
        region   : REGIONS[(h1 >>> 9) & 3],
        status   : STATUSES[(h1 >>> 11) & 3],
        firstname: FIRSTNAMES[(h1 >>> 13) & 31],
        lastname : LASTNAMES[(h1 >>> 18) & 31],
        score    : h2 % 10000,
        latency  : 1 + ((h2 >>> 14) % 500),
        metric1  : h3 % 100000,
        metric2  : (((h3 >>> 3) ^ h1) >>> 0) % 100000,
        metric3  : (((h3 >>> 6) ^ h2) >>> 0) % 100000,
        metric4  : (((h3 >>> 9) ^ (h1 >>> 4)) >>> 0) % 100000,
        metric5  : (((h3 >>> 12) ^ (h2 >>> 5)) >>> 0) % 100000,
        metric6  : (((h1 >>> 7) ^ (h2 >>> 8)) >>> 0) % 100000,
        metric7  : (((h2 >>> 11) ^ (h3 >>> 13)) >>> 0) % 100000,
        metric8  : (((h1 >>> 15) ^ (h3 >>> 17)) >>> 0) % 100000
    };
}

/**
 * @summary Generates the full deterministic dataset of `rowCount` records.
 * @param {Number} [rowCount=DATASET_CONTRACT.rowCount]
 * @returns {Object[]}
 */
export function generateDataset(rowCount = DATASET_CONTRACT.rowCount) {
    const records = new Array(rowCount);
    for (let i = 0; i < rowCount; i++) {
        records[i] = getRow(i);
    }
    return records;
}

/**
 * @summary Computes exact expected filtered row count and leading matches for a firstname filter value.
 * @param {String} query Substring matched case-insensitively against `firstname`.
 * @param {Number} [rowCount=DATASET_CONTRACT.rowCount]
 * @returns {{query: String, count: Number, firstMatch: Object|null, matchAt500: Object|null}}
 */
export function getExpectedFilterResult(query, rowCount = DATASET_CONTRACT.rowCount) {
    const needle = String(query || '').toLowerCase();
    let count      = 0;
    let firstMatch = null;
    let matchAt500 = null;

    for (let i = 0; i < rowCount; i++) {
        const row = getRow(i);
        if (!needle || row.firstname.toLowerCase().includes(needle)) {
            if (count === 0) firstMatch = row;
            if (count === 500) matchAt500 = row;
            count++;
        }
    }

    return {query, count, firstMatch, matchAt500};
}

/**
 * @summary Returns canonical contract + sample anchor rows for cross-arm parity verification.
 * @returns {Object}
 */
export function getDatasetContractSummary() {
    const lastIndex = DATASET_CONTRACT.rowCount - 1;
    const midIndex  = Math.floor(DATASET_CONTRACT.rowCount / 2);
    return {
        ...DATASET_CONTRACT,
        columnFields: COLUMNS.map(c => c.field),
        anchors     : {
            first: getRow(0),
            mid  : getRow(midIndex),
            last : getRow(lastIndex)
        }
    };
}
