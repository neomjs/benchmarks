/**
 * @summary Ordered operational sequence, deterministic store fixtures, staged proposals, journal contract,
 * and expected end state for the `operate-local-first` Agent Operate benchmark task.
 *
 * The task exercises five local-first store capabilities in deterministic order:
 * 1. Local multi-row edits committed atomically to IndexedDB (`edit`).
 * 2. Staged-proposal conflict inspection: rejecting a stale-base proposal and accepting a current-base proposal
 *    without clobbering unrelated local edits (`resolveProposal`).
 * 3. Single-step undo/redo integrity over committed store transactions (`undo`, `redo`).
 * 4. Closing all browser windows and cold-restarting offline while recovering durable state and history
 *    from IndexedDB (`coldRestartOffline`).
 * 5. Reconnecting to a controlled local mock sync endpoint and flushing the outbox with idempotent,
 *    exactly-once acknowledgement (`reconnectAndSync`).
 */

/**
 * @summary Deep-freezes a plain object/array tree so task declarations stay immutable at runtime.
 * @param {*} value
 * @returns {*}
 */
function deepFreeze(value) {
    if (value && typeof value === 'object') {
        Object.values(value).forEach(child => deepFreeze(child));
        Object.freeze(value);
    }
    return value;
}

/**
 * @summary Canonical task identifier registered in `TASK_DECLARATIONS`.
 * @type {String}
 */
export const TASK_ID = 'operate-local-first';

/**
 * @summary URL query parameter enabling deterministic fixed-target journaling on the fixture page.
 * @type {String}
 */
export const FIXED_TARGETS_QUERY = 'targets=fixed';

/**
 * @summary HTML attribute holding the space-delimited ordered journal of completed operations.
 * @type {String}
 */
export const JOURNAL_ATTRIBUTE = 'data-operations';

/**
 * @summary IndexedDB database name persisted by the local-first store fixture.
 * @type {String}
 */
export const DB_NAME = 'neo-operate-local-first-db';

/**
 * @summary Document title of the local-first benchmark fixture page.
 * @type {String}
 */
export const APP_TITLE = 'Local-First Store & Staged Reconciliation Benchmark';

/**
 * @summary Ordered atomic operations recorded in the page journal (`data-operations`).
 * Steps 1 through 5 map deterministically onto these six journal entries.
 * @type {ReadonlyArray<{id: String, step: Number, button: String, summary: String}>}
 */
export const OPERATIONS = deepFreeze([
    {
        id     : 'edit',
        step   : 1,
        button : 'Commit Local Edits',
        summary: 'Edit deterministic store rows locally and persist to IndexedDB'
    },
    {
        id     : 'resolveProposal',
        step   : 2,
        button : 'Accept Reconciled Proposal',
        summary: 'Reject stale proposal and accept current-base proposal without losing unrelated edits'
    },
    {
        id     : 'undo',
        step   : 3,
        button : 'Undo',
        summary: 'Revert the latest committed transaction in a single step'
    },
    {
        id     : 'redo',
        step   : 3,
        button : 'Redo',
        summary: 'Restore the reverted transaction cleanly'
    },
    {
        id     : 'coldRestartOffline',
        step   : 4,
        button : 'Verify Offline Recovery',
        summary: 'Close all windows, cold-restart offline, and verify IndexedDB state and history recovery'
    },
    {
        id     : 'reconnectAndSync',
        step   : 5,
        button : 'Reconnect & Sync Outbox',
        summary: 'Reconnect to mock sync endpoint and verify idempotent outbox acknowledgement'
    }
]);

/**
 * @summary Deterministic seed rows loaded into the live store on first boot.
 * @type {ReadonlyArray<{id: String, account: String, owner: String, status: String, budget: Number, version: Number}>}
 */
export const INITIAL_ROWS = deepFreeze([
    {id: 'row-1', account: 'Northwind Logistics', owner: 'A. Vance',  status: 'Active', budget: 120000, version: 1},
    {id: 'row-2', account: 'Helios Robotics',     owner: 'M. Chen',   status: 'Review', budget: 240000, version: 1},
    {id: 'row-3', account: 'Kestrel BioLabs',     owner: 'R. Patel',  status: 'Active', budget: 185000, version: 1},
    {id: 'row-4', account: 'Cinder Gridworks',    owner: 'L. Gomez',  status: 'Paused', budget:  95000, version: 1},
    {id: 'row-5', account: 'Vanguard Marine',     owner: 'S. Okafor', status: 'Active', budget: 310000, version: 1},
    {id: 'row-6', account: 'Polaris Freight',     owner: 'K. Novak',  status: 'Review', budget: 150000, version: 1}
]);

/**
 * @summary Deterministic local row edits applied in Step 1 (`edit`).
 * @type {Readonly<Object<String, {owner?: String, status?: String, budget?: Number}>>}
 */
export const LOCAL_EDITS = deepFreeze({
    'row-1': {status: 'Approved', budget: 145000},
    'row-2': {owner: 'E. Rivera', budget: 265000}
});

/**
 * @summary Deterministic staged proposals evaluated in Step 2 (`resolveProposal`).
 * `prop-stale-1` targets stale v1 base versions and would overwrite unrelated edits on `row-2`; it must be rejected.
 * `prop-reconciled-2` targets current post-edit base versions (`row-1@2`, `row-3@1`) and merges cleanly.
 * @type {ReadonlyArray<{id: String, title: String, baseVersions: Object<String, Number>, policy: 'reject'|'accept', changes: Object<String, Object>}>}
 */
export const STAGED_PROPOSALS = deepFreeze([
    {
        id          : 'prop-stale-1',
        title       : 'Legacy Sync Proposal (Stale Base v1)',
        baseVersions: {'row-1': 1, 'row-2': 1},
        policy      : 'reject',
        changes     : {
            'row-1': {status: 'Escalated', budget: 110000},
            'row-2': {owner: 'Legacy Bot', budget: 200000}
        }
    },
    {
        id          : 'prop-reconciled-2',
        title       : 'Reconciled Assignment Proposal (Current Base)',
        baseVersions: {'row-1': 2, 'row-3': 1},
        policy      : 'accept',
        changes     : {
            'row-1': {owner: 'D. Morales'},
            'row-3': {status: 'Approved', budget: 198000}
        }
    }
]);

/**
 * @summary Expected outbox mutation identifiers acknowledged exactly once by the sync endpoint.
 * @type {ReadonlyArray<String>}
 */
export const EXPECTED_MUTATION_IDS = deepFreeze([
    'mut-edit-1',
    'mut-proposal-prop-reconciled-2'
]);

/**
 * @summary Stacks / adapter implementations declared for the task.
 * @type {Readonly<Object<String, {title: String}>>}
 */
export const STACKS = deepFreeze({
    stub: {title: APP_TITLE}
});

/**
 * @summary Exact verifiable end state after a clean 5-step execution.
 * @type {Readonly<Object>}
 */
export const EXPECTED_END_STATE = deepFreeze({
    rowCount: INITIAL_ROWS.length,
    rows    : {
        'row-1': {id: 'row-1', account: 'Northwind Logistics', owner: 'D. Morales', status: 'Approved', budget: 145000, version: 3},
        'row-2': {id: 'row-2', account: 'Helios Robotics',     owner: 'E. Rivera',  status: 'Review',   budget: 265000, version: 2},
        'row-3': {id: 'row-3', account: 'Kestrel BioLabs',     owner: 'R. Patel',   status: 'Approved', budget: 198000, version: 2},
        'row-4': {id: 'row-4', account: 'Cinder Gridworks',    owner: 'L. Gomez',   status: 'Paused',   budget:  95000, version: 1},
        'row-5': {id: 'row-5', account: 'Vanguard Marine',     owner: 'S. Okafor',  status: 'Active',   budget: 310000, version: 1},
        'row-6': {id: 'row-6', account: 'Polaris Freight',     owner: 'K. Novak',   status: 'Review',   budget: 150000, version: 1}
    },
    proposals: {
        'prop-stale-1'     : 'rejected',
        'prop-reconciled-2': 'accepted'
    },
    undoDepth      : 2,
    redoDepth      : 0,
    undoSnapshot   : {
        row1Owner : 'A. Vance',
        row1Status: 'Approved',
        row2Owner : 'E. Rivera',
        row3Status: 'Active',
        undoDepth : 1,
        redoDepth : 1
    },
    redoSnapshot   : {
        row1Owner : 'D. Morales',
        row1Status: 'Approved',
        row2Owner : 'E. Rivera',
        row3Status: 'Approved',
        undoDepth : 2,
        redoDepth : 0
    },
    minBootCount   : 2,
    offlineColdBoot: true,
    outboxCount    : 0,
    mutationIds    : EXPECTED_MUTATION_IDS,
    duplicateCount : 0,
    operations     : OPERATIONS.map(({id}) => id)
});
