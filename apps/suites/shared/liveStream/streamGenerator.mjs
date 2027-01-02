/**
 * @module apps/suites/shared/liveStream/streamGenerator
 * @summary Shared deterministic dataset generator, locked grid layout geometry, configurable 60 Hz ticker stream
 * generator, queued-write control specification, and 4-arm delivery-vs-supersession replay harness consumed
 * identically by both Neo.mjs and React + AG Grid live-stream comparators.
 */

export const datasetRecipeVersion = 'paired-lcg-v1';
export const defaultRows          = 50000;
export const defaultColumns       = 50;
export const defaultSeedOffset    = 20261227;
export const defaultStreamHz      = 60;
export const defaultUpdatesPerSec = 1000;

/**
 * @summary Locked viewport and grid geometry shared by both Neo.mjs and React + AG Grid live-stream comparators
 * so row pitch, header height, toolbar height, and visible rows match 1:1.
 */
export const GRID_LAYOUT = Object.freeze({
    rowHeight    : 32,
    headerHeight : 36,
    toolbarHeight: 48,
    viewport     : Object.freeze({width: 1280, height: 720})
});

export const firstnames = Object.freeze([
    'Amanda', 'Andrew', 'Anthony', 'Ashley', 'Barbara', 'Betty', 'Brian', 'Carol', 'Charles', 'Christopher',
    'Daniel', 'David', 'Deborah', 'Donna', 'Elizabeth', 'Emily', 'George', 'Jack', 'James', 'Jennifer',
    'Jessica', 'Joe', 'John', 'Joseph', 'Joshua', 'Karen', 'Kenneth', 'Kelly', 'Kevin', 'Kimberly',
    'Linda', 'Lisa', 'Margaret', 'Mark', 'Mary', 'Matthew', 'Max', 'Melissa', 'Michael', 'Michelle',
    'Nancy', 'Patricia', 'Paul', 'Richard', 'Robert', 'Ronald', 'Sam', 'Sandra', 'Sarah', 'Stephanie',
    'Steven', 'Susan', 'Thomas', 'Timothy', 'Tobias', 'William'
]);

export const lastnames = Object.freeze([
    'Adams', 'Allen', 'Anderson', 'Baker', 'Brown', 'Campbell', 'Carter', 'Clark', 'Davis', 'Flores',
    'Garcia', 'Gonzales', 'Green', 'Hall', 'Harris', 'Hernandez', 'Hill', 'Jackson', 'Johnson', 'Jones',
    'King', 'Lee', 'Lewis', 'Lopez', 'Martin', 'Martinez', 'Miller', 'Mitchell', 'Moore', 'Nelson',
    'Nguyen', 'Perez', 'Rahder', 'Ramirez', 'Roberts', 'Rivera', 'Robinson', 'Rodriguez', 'Sanchez', 'Scott',
    'Smith', 'Taylor', 'Thomas', 'Thompson', 'Torres', 'Uhlig', 'Walker', 'Waters', 'White', 'Williams',
    'Wilson', 'Wright', 'Young'
]);

/**
 * Deterministic landmark IDs for the default 50,000 x 50 paired dataset:
 * - 1: row 0 (top of grid, Carol)
 * - 13: first row matching firstname="Amanda" (active filter target)
 * - 5001, 15001, 25001, 35001: scroll-stop sentinel rows
 */
export const defaultPinnedTargetIds = Object.freeze([1, 13, 5001, 15001, 25001, 35001]);

/**
 * Empirical queued unmounted writes control specification.
 */
export const queuedWriteControl = Object.freeze({
    rows                 : 50000,
    columns              : 50,
    targetRowIndex       : 15000,
    targetId             : 15001,
    expectedBaseline     : Object.freeze({number7: 5119, number8: 8036, number9: 2405}),
    write1               : Object.freeze({id: 15001, number7: 10002, number9: 10004}),
    write2               : Object.freeze({id: 15001, number7: 10003}),
    expectedFinal        : Object.freeze({number7: 10003, number8: 8036, number9: 10004}),
    staleNegativeExpected: Object.freeze({number7: 10003, number8: 8036, number9: 2405}),
    wheelStepsToUnmount  : 90,
    concurrentWheelCount : 9,
    concurrentWheelDeltaY: 160,
    settleCheckDelayMs   : 350
});

/**
 * Deterministic 60-tick / 1,000-updates replay control constants.
 */
export const controlReplayKeys = Object.freeze([
    1, 15001, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16
]);

export const controlReplayBatchSizes = Object.freeze([17, 17, 16]);

export const replayInterventions = Object.freeze([
    'intact',
    'drop-tick-31',
    'fold-31-into-32',
    'drop-tick-60'
]);

/**
 * @summary Creates the paired-lcg-v1 PRNG so both Neo and React
 * produce byte-for-byte identical row values for any `(rows, columns)` shape.
 * @param {Number} [rows=defaultRows]
 * @param {Number} [columns=defaultColumns]
 * @param {Number} [seedOffset=defaultSeedOffset]
 * @returns {Function} Next uniform float in `[0, 1)`.
 */
export function createSeededRandom(rows = defaultRows, columns = defaultColumns, seedOffset = defaultSeedOffset) {
    let seed = (rows + 17 * columns + seedOffset) >>> 0;

    return () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 4294967296;
    };
}

/**
 * @summary Generates the deterministic `amountRows × amountColumns` dataset matching the paired-lcg-v1 seed recipe.
 * @param {Number} [amountRows=defaultRows]
 * @param {Number} [amountColumns=defaultColumns]
 * @param {Number} [seedOffset=defaultSeedOffset]
 * @returns {Object[]}
 */
export function generateDataset(amountRows = defaultRows, amountColumns = defaultColumns, seedOffset = defaultSeedOffset) {
    const rand             = createSeededRandom(amountRows, amountColumns, seedOffset),
          amountFirstnames = firstnames.length,
          amountLastnames  = lastnames.length,
          records          = new Array(amountRows);

    for (let row = 0; row < amountRows; row++) {
        const record = {
            id       : row + 1,
            counter  : Math.round(rand() * 100),
            firstname: firstnames[Math.floor(rand() * amountFirstnames)],
            lastname : lastnames[Math.floor(rand() * amountLastnames)],
            progress : Math.round(rand() * 100)
        };

        for (let column = 7; column <= amountColumns; column++) {
            record['number' + column] = Math.round(rand() * 10000);
        }

        records[row] = record;
    }

    return records;
}

/**
 * @summary Computes the exact deterministic baseline record for a single zero-based row index
 * without retaining the full dataset in memory.
 * @param {Number} targetRowIndex
 * @param {Number} [amountRows=defaultRows]
 * @param {Number} [amountColumns=defaultColumns]
 * @param {Number} [seedOffset=defaultSeedOffset]
 * @returns {Object}
 */
export function getExpectedBaselineRow(
    targetRowIndex,
    amountRows    = defaultRows,
    amountColumns = defaultColumns,
    seedOffset    = defaultSeedOffset
) {
    if (!Number.isInteger(targetRowIndex) || targetRowIndex < 0 || targetRowIndex >= amountRows) {
        throw new RangeError(`targetRowIndex ${targetRowIndex} is out of bounds for amountRows=${amountRows}`);
    }

    const rand             = createSeededRandom(amountRows, amountColumns, seedOffset),
          amountFirstnames = firstnames.length,
          amountLastnames  = lastnames.length,
          drawsPerRow      = 4 + Math.max(0, amountColumns - 6);

    for (let row = 0; row < targetRowIndex; row++) {
        for (let draw = 0; draw < drawsPerRow; draw++) {
            rand();
        }
    }

    const record = {
        id       : targetRowIndex + 1,
        counter  : Math.round(rand() * 100),
        firstname: firstnames[Math.floor(rand() * amountFirstnames)],
        lastname : lastnames[Math.floor(rand() * amountLastnames)],
        progress : Math.round(rand() * 100)
    };

    for (let column = 7; column <= amountColumns; column++) {
        record['number' + column] = Math.round(rand() * 10000);
    }

    return record;
}

/**
 * @summary Computes the exact per-tick row update count for a given `tickId` (1-indexed)
 * so `hz` ticks emit exactly `updatesPerSec` updates per second without drift.
 * For `updatesPerSec = 1000, hz = 60`, this reproduces the exact `[17, 17, 16]` repeating pattern.
 * @param {Number} tickId 1-indexed tick number.
 * @param {Number} [hz=defaultStreamHz]
 * @param {Number} [updatesPerSec=defaultUpdatesPerSec]
 * @param {Number|null} [cellsPerTick=null] Explicit fixed batch size override when set.
 * @returns {Number}
 */
export function resolveTickBatchSize(tickId, hz = defaultStreamHz, updatesPerSec = defaultUpdatesPerSec, cellsPerTick = null) {
    if (Number.isInteger(cellsPerTick) && cellsPerTick > 0) {
        return cellsPerTick;
    }

    if (hz === 60 && updatesPerSec === 1000) {
        return controlReplayBatchSizes[(tickId - 1) % controlReplayBatchSizes.length];
    }

    const prevCumulative = Math.floor(((tickId - 1) * updatesPerSec) / hz),
          nextCumulative = Math.floor((tickId * updatesPerSec) / hz);

    return Math.max(1, nextCumulative - prevCumulative);
}

/**
 * @summary Encodes a tick number and slot offset into `number7` for deterministic timed-stream updates,
 * allowing DOM observers to decode the exact tick number directly from rendered cell text.
 * @param {Number} tickId 1-indexed tick number.
 * @param {Number} slotOffset 0-indexed offset within the tick batch.
 * @returns {Number}
 */
export function encodeStreamNumber7(tickId, slotOffset) {
    return 10000 + tickId * 100 + slotOffset;
}

/**
 * @summary Decodes the 1-indexed tick number from an encoded `number7` value (`>= 10100`), or `null` for baseline values.
 * @param {Number|String} value
 * @returns {Number|null}
 */
export function decodeStreamTickFromNumber7(value) {
    const parsed = Number(value);

    if (!Number.isFinite(parsed) || parsed < 10100) {
        return null;
    }

    return Math.floor((parsed - 10000) / 100);
}

/**
 * @summary Creates a deterministic configurable tick batch generator shared identically by both arms.
 * @param {Object} [options]
 * @param {Number} [options.amountRows=defaultRows]
 * @param {Number} [options.hz=defaultStreamHz]
 * @param {Number} [options.updatesPerSec=defaultUpdatesPerSec]
 * @param {Number|null} [options.cellsPerTick=null]
 * @param {Number} [options.seedOffset=defaultSeedOffset]
 * @param {Number[]} [options.pinnedTargetIds=defaultPinnedTargetIds]
 * @returns {Object}
 */
export function createStreamTickGenerator({
    amountRows      = defaultRows,
    hz              = defaultStreamHz,
    updatesPerSec   = defaultUpdatesPerSec,
    cellsPerTick    = null,
    seedOffset      = defaultSeedOffset,
    pinnedTargetIds = defaultPinnedTargetIds
} = {}) {
    const intervalMs = 1000 / hz,
          rand       = createSeededRandom(amountRows, updatesPerSec, seedOffset ^ 0x51a7f3);

    const validPinnedIds = pinnedTargetIds.filter(id => Number.isInteger(id) && id >= 1 && id <= amountRows);

    let tickId = 0;

    return {
        amountRows,
        hz,
        updatesPerSec,
        cellsPerTick,
        intervalMs,
        pinnedTargetIds: validPinnedIds,

        /**
         * @summary Generates the next deterministic tick payload containing unique partial row updates keyed by `id`.
         * @returns {{tickId: Number, dueTimeMs: Number, updateCount: Number, keys: Number[], updates: Object[]}}
         */
        nextTick() {
            tickId++;

            const batchSize = Math.min(amountRows, resolveTickBatchSize(tickId, hz, updatesPerSec, cellsPerTick)),
                  dueTimeMs = Math.round(((tickId - 1) * intervalMs) * 1000) / 1000,
                  seenIds   = new Set(),
                  keys      = [],
                  updates   = [];

            for (const pinnedId of validPinnedIds) {
                if (keys.length >= batchSize) break;
                if (!seenIds.has(pinnedId)) {
                    seenIds.add(pinnedId);
                    keys.push(pinnedId);
                }
            }

            while (keys.length < batchSize) {
                const candidate = 1 + Math.floor(rand() * amountRows);
                if (!seenIds.has(candidate)) {
                    seenIds.add(candidate);
                    keys.push(candidate);
                }
            }

            for (let slotOffset = 0; slotOffset < keys.length; slotOffset++) {
                const id = keys[slotOffset];
                updates.push({
                    id,
                    counter : (tickId * 7 + slotOffset) % 1000,
                    progress: (tickId * 3 + slotOffset * 5) % 101,
                    number7 : encodeStreamNumber7(tickId, slotOffset),
                    number8 : (tickId * 13 + slotOffset * 17) % 10000,
                    number9 : (tickId * 19 + slotOffset * 23) % 10000
                });
            }

            return {
                tickId,
                dueTimeMs,
                updateCount: updates.length,
                keys,
                updates
            };
        }
    };
}

/**
 * @summary Builds the deterministic 60-tick / 1,000-updates replay control schedule.
 * Each tick updates the first 17, 17, or 16 keys of `[1, 15001, 2, ..., 16]` with
 * `number7 = 10000 + 100 * tick + keyOffset`.
 * @param {Object} [options]
 * @param {Number} [options.ticks=60]
 * @param {Number} [options.durationMs=1000]
 * @returns {{ticks: Object[], expectedFinalByKey: Object<string, Number>, totalUpdates: Number, keys: Number[]}}
 */
export function buildControlReplaySchedule({ticks = 60, durationMs = 1000} = {}) {
    const schedule           = [],
          expectedFinalByKey = {},
          intervalMs         = durationMs / ticks;

    let totalUpdates = 0;

    for (let tickId = 1; tickId <= ticks; tickId++) {
        const count     = controlReplayBatchSizes[(tickId - 1) % controlReplayBatchSizes.length],
              dueTimeMs = Math.round(((tickId - 1) * intervalMs) * 1000) / 1000,
              keys      = controlReplayKeys.slice(0, count),
              updates   = [];

        for (let keyOffset = 0; keyOffset < count; keyOffset++) {
            const id      = keys[keyOffset],
                  number7 = encodeStreamNumber7(tickId, keyOffset);

            updates.push({
                id,
                number7,
                keyOffset,
                updateId: `t${tickId}:k${id}:number7`
            });

            expectedFinalByKey[String(id)] = number7;
            totalUpdates++;
        }

        schedule.push({
            tickId,
            dueTimeMs,
            updateCount: updates.length,
            keys,
            updates
        });
    }

    return {
        ticks: schedule,
        expectedFinalByKey,
        totalUpdates,
        keys : [...controlReplayKeys]
    };
}

/**
 * @summary Compares observed final `number7` values by key against the replay schedule's expected final values.
 * @param {Object<string, Number|null|undefined>} actualByKey
 * @param {Object<string, Number>} expectedFinalByKey
 * @returns {{finalRowsWrong: Number, mismatches: Object[]}}
 */
export function evaluateReplayOutcome(actualByKey, expectedFinalByKey) {
    const mismatches = [];

    for (const [key, expected] of Object.entries(expectedFinalByKey)) {
        const actual = actualByKey[key];
        if (actual !== expected) {
            mismatches.push({
                key     : Number(key),
                expected,
                actual  : actual ?? null
            });
        }
    }

    return {
        finalRowsWrong: mismatches.length,
        mismatches
    };
}

/**
 * @summary Creates a delivery, supersession, application, and pending-queue telemetry tracker shared by both arms.
 * Explicitly distinguishes dropped batches (`delivered < expected`, `superseded === 0`) from intentional
 * folding/supersession (`delivered === expected`, `superseded > 0` with explicit replacement IDs).
 * @param {Object} [options]
 * @param {Boolean} [options.retainFullLogs=true] Set false on long timed runs to bound memory while preserving counters.
 * @returns {Object}
 */
export function createStreamTelemetryTracker({retainFullLogs = true} = {}) {
    const expectedTicks       = [],
          deliveryAcks        = [],
          supersededBy        = [],
          rowsChangeSnapshots = [],
          bufferedByKeyField  = new Map();

    let expectedTickCount = 0,
        expectedUpdates   = 0,
        delivered         = 0,
        superseded        = 0,
        submitted         = 0,
        applied           = 0,
        inFlightUpdates   = 0,
        storeEvents       = 0,
        pendingAtStop     = null,
        pendingAfterDrain = null;

    return {
        /**
         * @summary Records a scheduled tick before delivery.
         * @param {{tickId: Number, dueTimeMs: Number, updateCount: Number, keys?: Number[]}} tickMeta
         */
        recordExpectedTick(tickMeta) {
            expectedTickCount++;
            expectedUpdates += tickMeta.updateCount;
            if (retainFullLogs) {
                expectedTicks.push({
                    tickId     : tickMeta.tickId,
                    dueTimeMs  : tickMeta.dueTimeMs,
                    updateCount: tickMeta.updateCount
                });
            }
        },

        /**
         * @summary Records a batch dropped before reaching the adapter.
         * @param {{tickId: Number, dueTimeMs: Number, updateCount: Number}} tickMeta
         * @param {Number} [observedAtMs=performance.now()]
         */
        recordDroppedTick(tickMeta, observedAtMs = performance.now()) {
            if (retainFullLogs) {
                deliveryAcks.push({
                    tickId        : tickMeta.tickId,
                    dueTimeMs     : tickMeta.dueTimeMs,
                    deliveredAtMs : Math.round(observedAtMs * 1000) / 1000,
                    status        : 'dropped',
                    deliveredCount: 0,
                    droppedCount  : tickMeta.updateCount
                });
            }
        },

        /**
         * @summary Records a delivered tick and tracks pre-submission buffered updates (recording explicit
         * supersession replacement IDs whenever a newer delivered tick overwrites an unsubmitted buffered field).
         * @param {{tickId: Number, dueTimeMs: Number, updates: Object[]}} tickMeta
         * @param {Number} [deliveredAtMs=performance.now()]
         * @param {String} [status='delivered']
         * @param {Boolean} [trackSupersession=true]
         */
        recordDeliveredTick(tickMeta, deliveredAtMs = performance.now(), status = 'delivered', trackSupersession = true) {
            const count = tickMeta.updates.length;
            delivered += count;

            if (trackSupersession) {
                for (const update of tickMeta.updates) {
                    const fieldKeys = Object.keys(update).filter(
                        key => key !== 'id' && key !== 'keyOffset' && key !== 'updateId'
                    );

                    for (const field of fieldKeys) {
                        const compositeKey        = `${update.id}:${field}`,
                              replacementUpdateId = update.updateId || `t${tickMeta.tickId}:k${update.id}:${field}`,
                              existing            = bufferedByKeyField.get(compositeKey);

                        if (existing) {
                            superseded++;
                            if (retainFullLogs) {
                                supersededBy.push({
                                    tickId             : existing.tickId,
                                    key                : update.id,
                                    field,
                                    supersededUpdateId : existing.updateId,
                                    replacementTickId  : tickMeta.tickId,
                                    replacementUpdateId
                                });
                            }
                        }

                        bufferedByKeyField.set(compositeKey, {
                            tickId  : tickMeta.tickId,
                            key     : update.id,
                            field,
                            updateId: replacementUpdateId
                        });
                    }
                }
            }

            if (retainFullLogs) {
                deliveryAcks.push({
                    tickId        : tickMeta.tickId,
                    dueTimeMs     : tickMeta.dueTimeMs,
                    deliveredAtMs : Math.round(deliveredAtMs * 1000) / 1000,
                    status,
                    deliveredCount: count,
                    droppedCount  : 0
                });
            }
        },

        /**
         * @summary Moves a batch out of the pre-submission buffer into the in-flight queue.
         * @param {Object[]} submittedUpdates
         */
        recordSubmittedBatch(submittedUpdates) {
            const count = submittedUpdates.length;
            submitted += count;
            inFlightUpdates += count;

            for (const update of submittedUpdates) {
                const fieldKeys = Object.keys(update).filter(
                    key => key !== 'id' && key !== 'keyOffset' && key !== 'updateId'
                );
                for (const field of fieldKeys) {
                    bufferedByKeyField.delete(`${update.id}:${field}`);
                }
            }
        },

        /**
         * @summary Marks a batch as applied (clearing any remaining buffered or in-flight count).
         * @param {Object[]} appliedUpdates
         * @param {Boolean} [wasPreSubmitted=false]
         */
        recordAppliedBatch(appliedUpdates, wasPreSubmitted = false) {
            const count = appliedUpdates.length;
            applied += count;

            if (wasPreSubmitted) {
                inFlightUpdates = Math.max(0, inFlightUpdates - count);
            } else {
                submitted += count;
                for (const update of appliedUpdates) {
                    const fieldKeys = Object.keys(update).filter(
                        key => key !== 'id' && key !== 'keyOffset' && key !== 'updateId'
                    );
                    for (const field of fieldKeys) {
                        bufferedByKeyField.delete(`${update.id}:${field}`);
                    }
                }
            }
        },

        /**
         * @summary Records a Store `rowsChange` / Grid commit event with scalar snapshots.
         * @param {Object} snapshot
         */
        recordStoreEvent(snapshot = {}) {
            storeEvents++;
            if (retainFullLogs) {
                rowsChangeSnapshots.push({
                    eventIndex: storeEvents,
                    ...snapshot
                });
            }
        },

        /**
         * @summary Captures the pending update count (buffered + in-flight) at stream stop.
         * @returns {Number}
         */
        markStop() {
            pendingAtStop = bufferedByKeyField.size + inFlightUpdates;
            return pendingAtStop;
        },

        /**
         * @summary Captures the pending update count (buffered + in-flight) after async drain completes.
         * @returns {Number}
         */
        markDrain() {
            pendingAfterDrain = bufferedByKeyField.size + inFlightUpdates;
            return pendingAfterDrain;
        },

        /**
         * @summary Returns the current number of unapplied pending writes (buffered + in-flight).
         * @returns {Number}
         */
        getPendingCount() {
            return bufferedByKeyField.size + inFlightUpdates;
        },

        /**
         * @summary Returns a plain serializable telemetry snapshot.
         * @returns {Object}
         */
        getSnapshot() {
            return {
                expectedUpdates,
                expectedTickCount,
                delivered,
                superseded,
                submitted,
                applied,
                storeEvents,
                pendingCurrent     : bufferedByKeyField.size + inFlightUpdates,
                pendingAtStop,
                pendingAfterDrain,
                expectedTicks      : [...expectedTicks],
                deliveryAcks       : [...deliveryAcks],
                supersededBy       : [...supersededBy],
                rowsChangeSnapshots: [...rowsChangeSnapshots]
            };
        }
    };
}

/**
 * @summary Replays the 60-tick / 1,000-updates control schedule under one of the 4 empirical interventions
 * (`intact`, `drop-tick-31`, `fold-31-into-32`, `drop-tick-60`), delegating batch submission and draining
 * to the target framework adapter.
 * @param {Object} options
 * @param {'intact'|'drop-tick-31'|'fold-31-into-32'|'drop-tick-60'} options.intervention
 * @param {Function} options.submitBatch Async or sync function `(partialRows, tickMeta) => Promise<void>|void`.
 * @param {Function} [options.drain] Optional async drain hook run after stop.
 * @param {Function} options.readKeyValues Async or sync function `(keys) => Promise<Object<string, Number>>|Object<string, Number>`.
 * @param {Object} [options.tracker] Optional pre-wired telemetry tracker (if listener already hooks `recordStoreEvent`).
 * @param {Boolean} [options.realtime=false] If true, paces ticks by `dueTimeMs` over `durationMs`.
 * @param {Number} [options.ticks=60]
 * @param {Number} [options.durationMs=1000]
 * @returns {Promise<Object>}
 */
export async function executeControlReplay({
    intervention,
    submitBatch,
    drain,
    readKeyValues,
    tracker    = createStreamTelemetryTracker({retainFullLogs: true}),
    realtime   = false,
    ticks      = 60,
    durationMs = 1000
}) {
    if (!replayInterventions.includes(intervention)) {
        throw new Error(`Unsupported replay intervention "${intervention}". Expected one of: ${replayInterventions.join(', ')}`);
    }

    const schedule  = buildControlReplaySchedule({ticks, durationMs}),
          startedAt = performance.now();

    let foldedPendingMap = null;

    for (const tick of schedule.ticks) {
        if (realtime) {
            const waitMs = (startedAt + tick.dueTimeMs) - performance.now();
            if (waitMs > 1) {
                await new Promise(resolve => setTimeout(resolve, waitMs));
            }
        }

        tracker.recordExpectedTick(tick);

        if ((intervention === 'drop-tick-31' && tick.tickId === 31) ||
            (intervention === 'drop-tick-60' && tick.tickId === 60)) {
            tracker.recordDroppedTick(tick, performance.now() - startedAt);
            continue;
        }

        if (intervention === 'fold-31-into-32' && tick.tickId === 31) {
            tracker.recordDeliveredTick(tick, performance.now() - startedAt, 'delivered-folded');
            foldedPendingMap = new Map();
            for (const update of tick.updates) {
                foldedPendingMap.set(update.id, {id: update.id, number7: update.number7});
            }
            continue;
        }

        tracker.recordDeliveredTick(tick, performance.now() - startedAt, 'delivered');

        let batchToSubmit;
        if (intervention === 'fold-31-into-32' && tick.tickId === 32 && foldedPendingMap) {
            for (const update of tick.updates) {
                foldedPendingMap.set(update.id, {id: update.id, number7: update.number7});
            }
            batchToSubmit    = Array.from(foldedPendingMap.values());
            foldedPendingMap = null;
        } else {
            batchToSubmit = tick.updates.map(update => ({id: update.id, number7: update.number7}));
        }

        await submitBatch(batchToSubmit, tick);
        tracker.recordAppliedBatch(batchToSubmit);
    }

    tracker.markStop();

    if (typeof drain === 'function') {
        await drain();
    }

    tracker.markDrain();

    const actualByKey = await readKeyValues(schedule.keys),
          evaluation  = evaluateReplayOutcome(actualByKey, schedule.expectedFinalByKey),
          telemetry   = tracker.getSnapshot();

    return {
        intervention,
        totalScheduledTicks  : schedule.ticks.length,
        totalScheduledUpdates: schedule.totalUpdates,
        ...telemetry,
        finalRowsWrong       : evaluation.finalRowsWrong,
        mismatches           : evaluation.mismatches,
        keyValues            : actualByKey,
        expectedFinalByKey   : schedule.expectedFinalByKey
    };
}

/**
 * @summary Computes exact quantile (`0..1`, e.g. `0.95`) over a numeric sample array using nearest-rank interpolation.
 * @param {Number[]} values
 * @param {Number} quantile
 * @returns {Number|null}
 */
export function computePercentile(values, quantile) {
    if (!Array.isArray(values) || values.length === 0) {
        return null;
    }

    const sorted = [...values].sort((a, b) => a - b),
          index  = Math.min(sorted.length - 1, Math.max(0, Math.ceil(quantile * sorted.length) - 1));

    return Math.round(sorted[index] * 100) / 100;
}

/**
 * @summary Summarizes a series of RAF frame intervals (`ms`), Long Tasks, and update-to-paint latency samples.
 * @param {Object} raw
 * @param {Number[]} raw.frameIntervalsMs
 * @param {Number[]} [raw.longTaskDurationsMs=[]]
 * @param {Number[]} [raw.updateToPaintLatenciesMs=[]]
 * @param {Number} [raw.droppedFrameThresholdMs=33.3]
 * @returns {Object}
 */
export function summarizeStreamMetrics({
    frameIntervalsMs         = [],
    longTaskDurationsMs      = [],
    updateToPaintLatenciesMs = [],
    droppedFrameThresholdMs  = 33.3
} = {}) {
    const totalFrameDurationMs = frameIntervalsMs.reduce((sum, dt) => sum + dt, 0),
          averageFps           = totalFrameDurationMs > 0
              ? Math.round((frameIntervalsMs.length / (totalFrameDurationMs / 1000)) * 100) / 100
              : 0,
          droppedFrames        = frameIntervalsMs.filter(dt => dt > droppedFrameThresholdMs).length,
          droppedFramePct      = frameIntervalsMs.length > 0
              ? Math.round((droppedFrames / frameIntervalsMs.length) * 10000) / 100
              : 0,
          longTaskTbtMs        = Math.round(
              longTaskDurationsMs.reduce((sum, d) => sum + Math.max(0, d - 50), 0) * 100
          ) / 100,
          maxLongTaskMs        = longTaskDurationsMs.length > 0
              ? Math.round(Math.max(...longTaskDurationsMs) * 100) / 100
              : 0;

    return {
        frameCount            : frameIntervalsMs.length,
        averageFps,
        p50RafIntervalMs      : computePercentile(frameIntervalsMs, 0.5),
        p95RafIntervalMs      : computePercentile(frameIntervalsMs, 0.95),
        p99RafIntervalMs      : computePercentile(frameIntervalsMs, 0.99),
        maxRafIntervalMs      : frameIntervalsMs.length > 0 ? Math.round(Math.max(...frameIntervalsMs) * 100) / 100 : null,
        droppedFrameThresholdMs,
        droppedFrames,
        droppedFramePct,
        longTaskCount         : longTaskDurationsMs.length,
        longTaskTotalBlockMs  : longTaskTbtMs,
        maxLongTaskMs,
        updateToPaintSamples  : updateToPaintLatenciesMs.length,
        updateToPaintP50Ms    : computePercentile(updateToPaintLatenciesMs, 0.5),
        updateToPaintP95Ms    : computePercentile(updateToPaintLatenciesMs, 0.95),
        updateToPaintMaxMs    : updateToPaintLatenciesMs.length > 0
            ? Math.round(Math.max(...updateToPaintLatenciesMs) * 100) / 100
            : null
    };
}
