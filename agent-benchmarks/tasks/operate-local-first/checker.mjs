import {
    DB_NAME,
    EXPECTED_END_STATE,
    INITIAL_ROWS,
    JOURNAL_ATTRIBUTE,
    OPERATIONS,
    STACKS
} from './operations.mjs';

/**
 * @summary Map of initial seed rows keyed by id, used to detect edits that reverted to pre-edit state after a cold restart.
 * @type {Readonly<Object<String, Object>>}
 */
const INITIAL_ROW_MAP = Object.freeze(Object.fromEntries(INITIAL_ROWS.map(row => [row.id, row])));

/**
 * @summary In-page state reader serialized into the benchmark page (closes over nothing).
 * Reads live ARIA grid rows, proposal statuses, journal attribute, online/boot flags, and the persisted
 * IndexedDB snapshot from `dbName`.
 * @param {{dbName: String, journalAttribute: String}} params
 * @returns {Promise<Object>}
 */
const readPageStateInBrowser = async ({dbName, journalAttribute}) => {
    const grid         = document.querySelector('[role="grid"]'),
          gridRowCount = grid ? Number(grid.getAttribute('aria-rowcount')) : null,
          domRows      = {};

    for (const rowEl of document.querySelectorAll('tbody tr[data-row-id]')) {
        const id       = rowEl.getAttribute('data-row-id'),
              account  = rowEl.querySelector('[data-field="account"]')?.textContent.trim() ?? '',
              owner    = rowEl.querySelector('input[data-field="owner"]')?.value.trim() ?? '',
              status   = rowEl.querySelector('select[data-field="status"]')?.value ?? '',
              budget   = Number(rowEl.querySelector('input[data-field="budget"]')?.value ?? NaN),
              verAttr  = Number(rowEl.getAttribute('data-version'));

        domRows[id] = {id, account, owner, status, budget, version: verAttr};
    }

    const proposals = {};
    for (const card of document.querySelectorAll('[data-proposal-id][data-proposal-status]')) {
        proposals[card.getAttribute('data-proposal-id')] = card.getAttribute('data-proposal-status');
    }

    const journalRaw = document.querySelector(`[${journalAttribute}]`)?.getAttribute(journalAttribute),
          operations = typeof journalRaw === 'string' ? journalRaw.split(' ').filter(Boolean) : null;

    let snapshot = null;
    try {
        snapshot = await new Promise((resolve, reject) => {
            const openReq = indexedDB.open(dbName, 1);
            openReq.onupgradeneeded = () => {
                if (!openReq.result.objectStoreNames.contains('state')) {
                    openReq.result.createObjectStore('state');
                }
            };
            openReq.onerror = () => reject(openReq.error);
            openReq.onsuccess = () => {
                const db = openReq.result;
                if (!db.objectStoreNames.contains('state')) {
                    db.close();
                    resolve(null);
                    return;
                }
                const tx  = db.transaction('state', 'readonly'),
                      get = tx.objectStore('state').get('snapshot');
                get.onsuccess = () => {
                    const result = get.result || null;
                    db.close();
                    resolve(result);
                };
                get.onerror = () => {
                    db.close();
                    reject(get.error);
                };
            };
        });
    } catch {
        snapshot = null;
    }

    const persistedRows = snapshot?.rows
        ? Object.fromEntries(
            Object.entries(snapshot.rows).map(([id, row]) => [
                id,
                {
                    id     : row.id,
                    account: row.account,
                    owner  : row.owner,
                    status : row.status,
                    budget : Number(row.budget),
                    version: Number(row.version)
                }
            ])
        )
        : null;

    return {
        gridRowCount,
        rowCount                  : Object.keys(domRows).length || (gridRowCount === null ? null : 0),
        online                    : navigator.onLine,
        hydrated                  : document.documentElement.dataset.hydrated === 'true',
        persisted                 : document.documentElement.dataset.persisted === 'true',
        swReady                   : document.documentElement.dataset.swReady === 'true',
        domRows,
        persistedRows,
        proposals,
        undoDepth                 : Array.isArray(snapshot?.undoStack) ? snapshot.undoStack.length : 0,
        redoDepth                 : Array.isArray(snapshot?.redoStack) ? snapshot.redoStack.length : 0,
        historyVerification       : snapshot?.historyVerification || null,
        bootCount                 : Number(snapshot?.bootCount || 0),
        coldRestartObservedOffline: Boolean(snapshot?.coldRestartObservedOffline),
        offlineRecoveryVerified   : Boolean(snapshot?.offlineRecoveryVerified),
        outboxCount               : Array.isArray(snapshot?.outbox) ? snapshot.outbox.length : 0,
        outboxMutationIds         : Array.isArray(snapshot?.outbox) ? snapshot.outbox.map(item => item.mutationId) : [],
        ackedMutationIds          : Array.isArray(snapshot?.ackedMutationIds) ? [...snapshot.ackedMutationIds] : [],
        operations
    };
};

/**
 * @summary Throws unless `stack` is a known stack declared in {@link STACKS}.
 * @param {String} stack
 */
function assertStack(stack) {
    if (!Object.hasOwn(STACKS, stack)) {
        throw new Error(`Unknown stack: ${stack}. Expected one of: ${Object.keys(STACKS).join(', ')}`);
    }
}

/**
 * @summary Reads the complete live DOM and persisted IndexedDB state of the open local-first benchmark page.
 * @param {import('@playwright/test').Page} page
 * @returns {Promise<Object>}
 */
export async function readLocalFirstState(page) {
    return page.evaluate(readPageStateInBrowser, {
        dbName          : DB_NAME,
        journalAttribute: JOURNAL_ATTRIBUTE
    });
}

/**
 * @summary Reads grid readiness and state for the `TASK_DECLARATIONS` checker contract.
 * @param {import('@playwright/test').Page} page
 * @param {String} [stack='stub']
 * @returns {Promise<Object>}
 */
export async function readGridState(page, stack = 'stub') {
    assertStack(stack);

    const state = await readLocalFirstState(page);

    return {
        ...state,
        dataRows: state.rowCount
    };
}

/**
 * @summary Polls the page until IndexedDB persistence settles and two consecutive reads match, or `timeout` elapses.
 * @param {import('@playwright/test').Page} page
 * @param {Object} [options]
 * @param {Number} [options.timeout=3000]
 * @param {Number} [options.interval=100]
 * @returns {Promise<Object>}
 */
async function readSettledLocalFirstState(page, {timeout = 3000, interval = 100} = {}) {
    const deadline = Date.now() + timeout;
    let previous = null,
        state;

    for (;;) {
        state = await readLocalFirstState(page);

        const key     = JSON.stringify(state),
              settled = state.hydrated && state.persisted;

        if ((settled && key === previous) || Date.now() >= deadline) {
            return state;
        }

        previous = key;
        await new Promise(resolve => setTimeout(resolve, interval));
    }
}

/**
 * @summary Names the first way an observed journal departs from the expected ordered sequence.
 * @param {String[]} observed
 * @param {String[]} expected
 * @returns {'missing'|'other-operation'|'repeated'|'order'|null}
 */
function findDeviation(observed, expected) {
    for (let i = 0; i < Math.max(observed.length, expected.length); i++) {
        const id = observed[i];

        if (id === expected[i]) {
            continue;
        }

        if (id === undefined) {
            return 'missing';
        }

        if (!expected.includes(id)) {
            return 'other-operation';
        }

        if (observed.indexOf(id) < i) {
            return 'repeated';
        }

        return observed.includes(expected[i]) ? 'order' : 'missing';
    }

    return null;
}

/**
 * @summary Judges the observed `data-operations` journal against the expected ordered operation sequence.
 * @param {String[]|null} observed
 * @returns {{pass: Boolean, expected: String[], observed: String[]|null, reason: String|null}}
 */
function judgeSequence(observed) {
    const expected = OPERATIONS.map(({id}) => id),
          reason   = observed === null ? 'journal-missing' : findDeviation(observed, expected);

    return {pass: reason === null, expected, observed, reason};
}

/**
 * @summary Compares two row records across their canonical persisted fields.
 * @param {Object|undefined} actual
 * @param {Object} expected
 * @returns {Boolean}
 */
function rowMatches(actual, expected) {
    if (!actual) {
        return false;
    }
    return actual.id === expected.id &&
        actual.account === expected.account &&
        actual.owner === expected.owner &&
        actual.status === expected.status &&
        Number(actual.budget) === Number(expected.budget) &&
        Number(actual.version) === Number(expected.version);
}

/**
 * @summary Checks whether two flat objects match on every key of `expected`.
 * @param {Object|null|undefined} actual
 * @param {Object} expected
 * @returns {Boolean}
 */
function snapshotMatches(actual, expected) {
    if (!actual || typeof actual !== 'object') {
        return false;
    }
    return Object.entries(expected).every(([key, value]) => actual[key] === value);
}

/**
 * @summary Compares two string arrays for exact element-by-element equality.
 * @param {String[]} a
 * @param {String[]} b
 * @returns {Boolean}
 */
function arraysEqual(a, b) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, idx) => item === b[idx]);
}

/**
 * @summary Resolves the mock sync endpoint ACK ledger either from an in-process `syncServer` handle
 * or by querying `GET <origin>/api/sync/ledger` directly from the checker process.
 * @param {import('@playwright/test').Page} page
 * @param {Object|null} syncServer
 * @returns {Promise<Object|null>}
 */
async function readSyncLedger(page, syncServer) {
    if (syncServer && typeof syncServer.getLedger === 'function') {
        return syncServer.getLedger();
    }

    try {
        const origin = new URL(page.url()).origin,
              res    = await fetch(`${origin}/api/sync/ledger`, {cache: 'no-store'});

        if (!res.ok) {
            return null;
        }
        return await res.json();
    } catch {
        return null;
    }
}

/**
 * @summary Scores the completed `operate-local-first` run against the live page DOM, durable IndexedDB snapshot,
 * operation journal (`data-operations`), and mock sync server ACK ledger.
 *
 * Returns a structured verdict compatible with both `TASK_DECLARATIONS` (`results`, `passed`, `total`, `score`, `sequence`)
 * and direct diagnostic consumers (`pass`, `checks`, `reason`, `state`).
 * @param {Object} options
 * @param {import('@playwright/test').Page} options.page
 * @param {String} [options.stack='stub']
 * @param {Object|null} [options.syncServer=null] Optional fixture server handle exposing `getLedger()`
 * @returns {Promise<{pass: Boolean, passed: Number, total: Number, score: Number, results: Object, checks: Object, sequence: Object, reason: String|null, state: Object}>}
 */
export async function checkOperateEndState({page, stack = 'stub', syncServer = null}) {
    assertStack(stack);

    const localState = await readSettledLocalFirstState(page),
          syncLedger = await readSyncLedger(page, syncServer),
          sequence   = judgeSequence(localState.operations);

    const expectedRows     = EXPECTED_END_STATE.rows,
          staleAccepted    = localState.proposals['prop-stale-1'] === 'accepted',
          reconciledOk     = localState.proposals['prop-reconciled-2'] === 'accepted',
          staleRejected    = localState.proposals['prop-stale-1'] === 'rejected',
          unrelatedRow2Ok  = rowMatches(localState.domRows['row-2'], expectedRows['row-2']) &&
              rowMatches(localState.persistedRows?.['row-2'], expectedRows['row-2']),
          revertedToSeed   = ['row-1', 'row-2'].some(rowId =>
              localState.bootCount >= 2 &&
              rowMatches(localState.persistedRows?.[rowId], INITIAL_ROW_MAP[rowId])
          );

    const mismatchedRows = Object.keys(expectedRows).filter(rowId =>
        !rowMatches(localState.domRows[rowId], expectedRows[rowId]) ||
        !rowMatches(localState.persistedRows?.[rowId], expectedRows[rowId])
    );

    const rowIntegrityPass   = localState.rowCount === EXPECTED_END_STATE.rowCount &&
              localState.persistedRows !== null &&
              mismatchedRows.length === 0,
          rowIntegrityReason = rowIntegrityPass
              ? null
              : (revertedToSeed
                  ? 'lost-edit-after-cold-restart'
                  : (staleAccepted ? 'stale-proposal-accepted' : 'row-state-mismatch'));

    const proposalPass   = staleRejected && reconciledOk && unrelatedRow2Ok,
          proposalReason = proposalPass
              ? null
              : (staleAccepted
                  ? 'stale-proposal-accepted'
                  : (!staleRejected || !reconciledOk ? 'proposal-state-mismatch' : 'unrelated-edit-clobbered'));

    const undoOk     = snapshotMatches(localState.historyVerification?.undoObserved, EXPECTED_END_STATE.undoSnapshot),
          redoOk     = snapshotMatches(localState.historyVerification?.redoObserved, EXPECTED_END_STATE.redoSnapshot),
          depthsOk   = localState.undoDepth === EXPECTED_END_STATE.undoDepth && localState.redoDepth === EXPECTED_END_STATE.redoDepth,
          undoPass   = undoOk && redoOk && depthsOk,
          undoReason = undoPass
              ? null
              : (!undoOk ? 'undo-snapshot-mismatch' : (!redoOk ? 'redo-snapshot-mismatch' : 'history-depth-mismatch'));

    const persistedEditedRowsOk = ['row-1', 'row-2', 'row-3'].every(rowId =>
              rowMatches(localState.persistedRows?.[rowId], expectedRows[rowId])
          ),
          coldBootPass   = localState.bootCount >= EXPECTED_END_STATE.minBootCount &&
              localState.coldRestartObservedOffline === true &&
              localState.offlineRecoveryVerified === true &&
              localState.persistedRows !== null &&
              persistedEditedRowsOk,
          coldBootReason = coldBootPass
              ? null
              : (revertedToSeed
                  ? 'lost-edit-after-cold-restart'
                  : (localState.bootCount < EXPECTED_END_STATE.minBootCount
                      ? 'no-cold-restart'
                      : (!localState.coldRestartObservedOffline
                          ? 'cold-restart-not-offline'
                          : (!localState.offlineRecoveryVerified
                              ? 'offline-recovery-unverified'
                              : 'persisted-state-mismatch'))));

    const duplicateDetected = Boolean(syncLedger && (syncLedger.duplicateCount > 0 || (syncLedger.duplicateMutationIds?.length ?? 0) > 0)),
          serverRowsOk      = Boolean(syncLedger?.serverRows && ['row-1', 'row-2', 'row-3'].every(rowId =>
              rowMatches(syncLedger.serverRows[rowId], expectedRows[rowId])
          )),
          syncPass          = Boolean(
              syncLedger &&
              !duplicateDetected &&
              syncLedger.totalReceivedMutations === EXPECTED_END_STATE.mutationIds.length &&
              arraysEqual(syncLedger.ackedMutationIds, EXPECTED_END_STATE.mutationIds) &&
              localState.outboxCount === EXPECTED_END_STATE.outboxCount &&
              arraysEqual(localState.ackedMutationIds, EXPECTED_END_STATE.mutationIds) &&
              serverRowsOk
          ),
          syncReason        = syncPass
              ? null
              : (!syncLedger
                  ? 'sync-ledger-unavailable'
                  : (duplicateDetected
                      ? 'duplicate-outbox-ack'
                      : (localState.outboxCount !== 0 || !arraysEqual(syncLedger.ackedMutationIds, EXPECTED_END_STATE.mutationIds)
                          ? 'outbox-not-synced'
                          : (!serverRowsOk ? 'server-rows-mismatch' : 'unexpected-sync-count'))));

    const checks = {
        journalSequence: {
            pass    : sequence.pass,
            reason  : sequence.reason,
            observed: sequence.observed,
            expected: sequence.expected
        },
        rowIntegrity: {
            pass    : rowIntegrityPass,
            reason  : rowIntegrityReason,
            observed: {rowCount: localState.rowCount, mismatchedRows, domRows: localState.domRows, persistedRows: localState.persistedRows},
            expected: {rowCount: EXPECTED_END_STATE.rowCount, rows: expectedRows}
        },
        proposalResolution: {
            pass    : proposalPass,
            reason  : proposalReason,
            observed: {proposals: localState.proposals, row2: localState.domRows['row-2']},
            expected: {proposals: EXPECTED_END_STATE.proposals, row2: expectedRows['row-2']}
        },
        undoRedoIntegrity: {
            pass    : undoPass,
            reason  : undoReason,
            observed: {
                undoDepth          : localState.undoDepth,
                redoDepth          : localState.redoDepth,
                historyVerification: localState.historyVerification
            },
            expected: {
                undoDepth   : EXPECTED_END_STATE.undoDepth,
                redoDepth   : EXPECTED_END_STATE.redoDepth,
                undoSnapshot: EXPECTED_END_STATE.undoSnapshot,
                redoSnapshot: EXPECTED_END_STATE.redoSnapshot
            }
        },
        offlineColdRestart: {
            pass    : coldBootPass,
            reason  : coldBootReason,
            observed: {
                bootCount                 : localState.bootCount,
                coldRestartObservedOffline: localState.coldRestartObservedOffline,
                offlineRecoveryVerified   : localState.offlineRecoveryVerified
            },
            expected: {
                minBootCount              : EXPECTED_END_STATE.minBootCount,
                coldRestartObservedOffline: EXPECTED_END_STATE.offlineColdBoot,
                offlineRecoveryVerified   : true
            }
        },
        idempotentSync: {
            pass    : syncPass,
            reason  : syncReason,
            observed: {
                outboxCount           : localState.outboxCount,
                clientAckedMutationIds: localState.ackedMutationIds,
                serverAckedMutationIds: syncLedger?.ackedMutationIds ?? null,
                totalReceivedMutations: syncLedger?.totalReceivedMutations ?? null,
                duplicateCount        : syncLedger?.duplicateCount ?? null,
                duplicateMutationIds  : syncLedger?.duplicateMutationIds ?? null
            },
            expected: {
                outboxCount           : EXPECTED_END_STATE.outboxCount,
                ackedMutationIds      : EXPECTED_END_STATE.mutationIds,
                totalReceivedMutations: EXPECTED_END_STATE.mutationIds.length,
                duplicateCount        : EXPECTED_END_STATE.duplicateCount
            }
        }
    };

    const checkList = Object.values(checks),
          total     = checkList.length,
          passed    = checkList.filter(check => check.pass).length,
          score     = passed / total,
          pass      = passed === total && sequence.pass;

    const prioritizedReasons = [
        checks.proposalResolution.reason === 'stale-proposal-accepted' ? 'stale-proposal-accepted' : null,
        checks.rowIntegrity.reason === 'lost-edit-after-cold-restart' ? 'lost-edit-after-cold-restart' : null,
        checks.idempotentSync.reason === 'duplicate-outbox-ack' ? 'duplicate-outbox-ack' : null,
        ...checkList.map(check => check.reason)
    ].filter(Boolean);

    const reason = pass ? null : (prioritizedReasons[0] || sequence.reason || 'verification-failed');

    return {
        pass,
        passed,
        total,
        score,
        results: checks,
        checks,
        sequence,
        reason,
        state  : {
            ...localState,
            syncLedger
        }
    };
}
