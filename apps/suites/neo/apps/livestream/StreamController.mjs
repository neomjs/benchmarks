import Base from '../../node_modules/neo.mjs/src/core/Base.mjs';
import {
    createStreamTelemetryTracker,
    createStreamTickGenerator,
    datasetRecipeVersion,
    defaultStreamHz,
    defaultUpdatesPerSec,
    executeControlReplay
} from '../../../shared/liveStream/streamGenerator.mjs';

/**
 * @summary Copies primitive row fields into a plain object so telemetry never retains mutable row references.
 * @param {Object|null|undefined} row
 * @returns {Object|null}
 */
function snapshotRowScalars(row) {
    if (!row) return null;

    return {
        id       : row.id,
        firstname: row.firstname,
        lastname : row.lastname,
        counter  : row.counter,
        progress : row.progress,
        number7  : row.number7,
        number8  : row.number8,
        number9  : row.number9
    };
}

/**
 * @class LiveStream.StreamController
 * @extends Neo.core.Base
 * @singleton
 * @summary App Worker stream ingestion and correctness-control coordinator exposed to Main Thread via Neo remote RPC.
 */
class StreamController extends Base {
    static config = {
        /**
         * @member {String} className='LiveStream.StreamController'
         * @protected
         */
        className: 'LiveStream.StreamController',
        /**
         * @member {Object} remote
         * @protected
         */
        remote: {
            main: [
                'getRowInspection',
                'getStreamConfig',
                'getTelemetry',
                'isStreamReady',
                'runReplayControl',
                'setFilter',
                'startStream',
                'stopStream',
                'submitQueuedWritePair'
            ]
        },
        /**
         * @member {Boolean} singleton=true
         * @protected
         */
        singleton: true
    }

    /**
     * @member {Neo.grid.Container|null} grid=null
     */
    grid = null
    /**
     * @member {Neo.container.Viewport|null} viewport=null
     */
    viewport = null
    /**
     * @member {Number|null} streamTimerId=null
     * @protected
     */
    streamTimerId = null
    /**
     * @member {Object|null} streamTracker=null
     * @protected
     */
    streamTracker = null
    /**
     * @member {Function|null} streamRowsChangeListener=null
     * @protected
     */
    streamRowsChangeListener = null
    /**
     * @member {Object[]} streamTickTimestamps=[]
     * @protected
     */
    streamTickTimestamps = []
    /**
     * @member {Number|null} streamOriginEpochMs=null
     * @protected
     */
    streamOriginEpochMs = null
    /**
     * @member {Boolean} isStreaming=false
     */
    isStreaming = false

    /**
     * @summary Registers the active grid and viewport instances with the App Worker controller.
     * @param {Neo.grid.Container} grid
     * @param {Neo.container.Viewport} [viewport=null]
     */
    registerGrid(grid, viewport = null) {
        this.grid = grid;
        if (viewport) {
            this.viewport = viewport;
        }
    }

    /**
     * @summary Returns true once the grid and Turbo-mode Store have finished loading their dataset.
     * @returns {Boolean}
     */
    isStreamReady() {
        return Boolean(this.grid?.store && this.grid.store.count > 0 && this.grid.body);
    }

    /**
     * @summary Returns static comparator configuration and dataset provenance.
     * @returns {Object}
     */
    getStreamConfig() {
        const store = this.grid?.store;

        return {
            framework           : 'neo',
            neoVersion          : Neo.config?.version || null,
            rows                : store?.amountRows ?? 0,
            columns             : store?.amountColumns ?? 0,
            displayedRows       : store?.count ?? 0,
            autoInitRecords     : store?.autoInitRecords ?? null,
            useVdomWorker       : Boolean(Neo.config?.useVdomWorker),
            datasetRecipeVersion
        };
    }

    /**
     * @summary Inspects a backing Store row, its DOM `data-record-id` identity (`grid.body.getRecordId`),
     * and the grid's current mounted row range.
     * @param {Object} data
     * @param {Number} data.id
     * @returns {Object}
     */
    getRowInspection({id}) {
        const {grid}      = this,
              {store}     = grid,
              row         = store.getRow(id),
              recordId    = row ? String(grid.body.getRecordId(row)) : null,
              rowIndex    = row ? store.indexOf(row) : -1,
              mountedRows = grid.view?.mountedRows || grid.body?.mountedRows || null;

        return {
            id,
            rowIndex,
            recordId,
            mountedRows: mountedRows ? [...mountedRows] : null,
            backingRow : snapshotRowScalars(row)
        };
    }

    /**
     * @summary Submits partial-field writes synchronously back-to-back in the App Worker without yielding,
     * snapshotting scalar row values at each `rowsChange` event.
     * @param {Object} data
     * @param {Object[]} data.writes
     * @returns {Object}
     */
    submitQueuedWritePair({writes}) {
        const {grid}           = this,
              {store}          = grid,
              targetId         = writes[0]?.id,
              rowsChangeEvents = [];

        const onRowsChange = (event) => {
            const targetRow = targetId !== undefined ? store.getRow(targetId) : null;

            rowsChangeEvents.push({
                eventIndex: rowsChangeEvents.length + 1,
                keys      : Array.isArray(event?.keys) ? [...event.keys] : [],
                fields    : Array.isArray(event?.fields) ? [...event.fields] : [],
                snapshot  : snapshotRowScalars(targetRow)
            });
        };

        store.on('rowsChange', onRowsChange);

        try {
            for (const partialWrite of writes) {
                grid.bulkUpdateRecords([partialWrite]);
            }
        } finally {
            store.un('rowsChange', onRowsChange);
        }

        const finalRow = targetId !== undefined ? store.getRow(targetId) : null;

        return {
            rowsChangeEvents,
            recordId  : finalRow ? String(grid.body.getRecordId(finalRow)) : null,
            backingRow: snapshotRowScalars(finalRow)
        };
    }

    /**
     * @summary Replays the deterministic 60-tick / 1,000-updates schedule under one of the four empirical
     * interventions (`intact`, `drop-tick-31`, `fold-31-into-32`, `drop-tick-60`) inside the App Worker.
     * @param {Object} data
     * @param {'intact'|'drop-tick-31'|'fold-31-into-32'|'drop-tick-60'} data.intervention
     * @param {Number} [data.ticks=60]
     * @param {Number} [data.durationMs=1000]
     * @param {Boolean} [data.realtime=false]
     * @returns {Promise<Object>}
     */
    async runReplayControl({intervention, ticks = 60, durationMs = 1000, realtime = false}) {
        const {grid}  = this,
              {store} = grid,
              tracker = createStreamTelemetryTracker({retainFullLogs: true});

        const onRowsChange = () => {
            const row1     = store.getRow(1),
                  row15001 = store.getRow(15001);

            tracker.recordStoreEvent({
                firstRowId     : 1,
                firstRowNumber7: row1?.number7 ?? null,
                key15001Number7: row15001?.number7 ?? null
            });
        };

        store.on('rowsChange', onRowsChange);

        try {
            const receipt = await executeControlReplay({
                intervention,
                ticks,
                durationMs,
                realtime,
                tracker,
                submitBatch: (batch) => {
                    grid.bulkUpdateRecords(batch);
                },
                drain: async () => {
                    await grid.promiseUpdate?.();
                },
                readKeyValues: (keys) => {
                    const values = {};
                    for (const key of keys) {
                        values[String(key)] = store.getRow(key)?.number7 ?? null;
                    }
                    return values;
                }
            });

            const row1     = store.getRow(1),
                  row15001 = store.getRow(15001);

            return {
                ...receipt,
                recordIds: {
                    '1'    : row1 ? String(grid.body.getRecordId(row1)) : null,
                    '15001': row15001 ? String(grid.body.getRecordId(row15001)) : null
                }
            };
        } finally {
            store.un('rowsChange', onRowsChange);
        }
    }

    /**
     * @summary Starts the deterministic 60 Hz / 1,000 updates/sec stream inside the App Worker,
     * optionally anchored to an exact cross-realm epoch timestamp (`targetStartEpochMs`) so paired runs
     * share identical display-frame phase offsets.
     * @param {Object} [data={}]
     * @returns {Object}
     */
    startStream({
        hz                 = defaultStreamHz,
        updatesPerSec      = defaultUpdatesPerSec,
        cellsPerTick       = null,
        seedOffset         = 20261227,
        targetStartEpochMs = null
    } = {}) {
        let me = this;

        if (me.streamTimerId !== null) {
            clearTimeout(me.streamTimerId);
            me.streamTimerId = null;
        }
        if (me.streamRowsChangeListener && me.grid?.store) {
            me.grid.store.un('rowsChange', me.streamRowsChangeListener);
            me.streamRowsChangeListener = null;
        }

        const {grid}  = me,
              {store} = grid;

        const generator = createStreamTickGenerator({
            amountRows: store.amountRows,
            hz,
            updatesPerSec,
            cellsPerTick,
            seedOffset
        });

        const tracker = createStreamTelemetryTracker({retainFullLogs: false});
        me.streamTracker        = tracker;
        me.streamTickTimestamps = [];
        me.isStreaming          = true;

        me.streamRowsChangeListener = () => {
            tracker.recordStoreEvent();
        };
        store.on('rowsChange', me.streamRowsChangeListener);

        const intervalMs          = 1000 / hz,
              nowEpochMs          = performance.timeOrigin + performance.now(),
              streamOriginEpochMs = (typeof targetStartEpochMs === 'number' && Number.isFinite(targetStartEpochMs))
                  ? targetStartEpochMs
                  : nowEpochMs;

        me.streamOriginEpochMs = streamOriginEpochMs;

        let ticksEmitted = 0;

        const dispatchOneTick = () => {
            const tick               = generator.nextTick(),
                  dueEpochMs         = streamOriginEpochMs + (tick.tickId - 1) * intervalMs,
                  submittedAtEpochMs = performance.timeOrigin + performance.now();

            ticksEmitted++;
            tracker.recordExpectedTick(tick);
            tracker.recordDeliveredTick(tick, submittedAtEpochMs - streamOriginEpochMs, 'delivered', false);

            me.streamTickTimestamps.push({
                tickId            : tick.tickId,
                dueEpochMs        : Math.round(dueEpochMs * 1000) / 1000,
                submittedAtEpochMs: Math.round(submittedAtEpochMs * 1000) / 1000,
                firstId           : tick.updates[0]?.id ?? null,
                firstNumber7      : tick.updates[0]?.number7 ?? null
            });
            if (me.streamTickTimestamps.length > 10000) {
                me.streamTickTimestamps.splice(0, me.streamTickTimestamps.length - 10000);
            }

            grid.bulkUpdateRecords(tick.updates);
            tracker.recordAppliedBatch(tick.updates);

            if (ticksEmitted % 15 === 0) {
                const snap = tracker.getSnapshot();
                me.viewport?.updateStreamStatus?.(
                    `Streaming tick ${tick.tickId} · delivered ${snap.delivered} · applied ${snap.applied}`,
                    true
                );
            }
        };

        const scheduleLoop = () => {
            if (!me.isStreaming) return;

            const currentEpochMs = performance.timeOrigin + performance.now(),
                  elapsed        = currentEpochMs - streamOriginEpochMs;

            if (elapsed >= 0) {
                const dueCount = Math.floor(elapsed / intervalMs) + 1,
                      backlog  = Math.min(4, Math.max(0, dueCount - ticksEmitted));

                for (let i = 0; i < backlog; i++) {
                    dispatchOneTick();
                }
            }

            if (!me.isStreaming) return;

            const nextDueEpochMs = streamOriginEpochMs + ticksEmitted * intervalMs,
                  delayMs        = Math.max(1, Math.ceil(nextDueEpochMs - (performance.timeOrigin + performance.now())));

            me.streamTimerId = setTimeout(scheduleLoop, delayMs);
        };

        if (nowEpochMs >= streamOriginEpochMs) {
            scheduleLoop();
        } else {
            const initialDelayMs = Math.max(0, Math.ceil(streamOriginEpochMs - nowEpochMs));
            me.streamTimerId = setTimeout(scheduleLoop, initialDelayMs);
        }

        return {
            started            : true,
            hz,
            updatesPerSec,
            streamOriginEpochMs: Math.round(streamOriginEpochMs * 1000) / 1000,
            useVdomWorker      : Boolean(Neo.config?.useVdomWorker)
        };
    }

    /**
     * @summary Stops the App Worker stream, records pending count at stop, drains pending updates,
     * and returns full delivery/supersession/applied telemetry plus tick timestamps.
     * @returns {Promise<Object>}
     */
    async stopStream() {
        let me = this;

        const stopEpochMs = performance.timeOrigin + performance.now();

        if (me.streamTimerId !== null) {
            clearTimeout(me.streamTimerId);
            me.streamTimerId = null;
        }
        me.isStreaming = false;

        if (me.streamRowsChangeListener && me.grid?.store) {
            me.grid.store.un('rowsChange', me.streamRowsChangeListener);
            me.streamRowsChangeListener = null;
        }

        const tracker = me.streamTracker;
        if (tracker) {
            tracker.markStop();
        }

        if (me.grid?.promiseUpdate) {
            await me.grid.promiseUpdate();
        }

        if (tracker) {
            tracker.markDrain();
        }

        const snap           = tracker ? tracker.getSnapshot() : {},
              originEpochMs  = me.streamOriginEpochMs ?? stopEpochMs,
              streamActiveMs = Math.max(1, Math.round((stopEpochMs - originEpochMs) * 100) / 100);

        me.viewport?.updateStreamStatus?.(
            `Stopped · delivered ${snap.delivered ?? 0} · applied ${snap.applied ?? 0}`,
            false
        );

        return {
            ...snap,
            streamOriginEpochMs: Math.round(originEpochMs * 1000) / 1000,
            stopEpochMs        : Math.round(stopEpochMs * 1000) / 1000,
            streamActiveMs,
            tickTimestamps     : [...me.streamTickTimestamps]
        };
    }

    /**
     * @summary Returns the current telemetry snapshot and recent tick timestamps.
     * @returns {Object}
     */
    getTelemetry() {
        const tracker = this.streamTracker;

        return {
            ...(tracker ? tracker.getSnapshot() : {}),
            tickTimestamps: [...this.streamTickTimestamps]
        };
    }

    /**
     * @summary Applies `firstname` / `lastname` filters to the Turbo-mode Store.
     * @param {Object} [data={}]
     * @returns {Object}
     */
    setFilter({firstname = '', lastname = ''} = {}) {
        const {store} = this.grid;

        const firstFilter = store.getFilter('firstname'),
              lastFilter  = store.getFilter('lastname');

        if (firstFilter) {
            firstFilter.value = firstname || null;
        }
        if (lastFilter) {
            lastFilter.value = lastname || null;
        }

        this.viewport?.syncFilterField?.(firstname);

        return {
            firstname,
            lastname,
            displayedRowCount: store.count
        };
    }

    /**
     * @summary Cleans up active timers on destroy.
     * @param {...*} args
     */
    destroy(...args) {
        this.isStreaming = false;
        if (this.streamTimerId !== null) {
            clearTimeout(this.streamTimerId);
            this.streamTimerId = null;
        }
        super.destroy(...args);
    }
}

export default Neo.setupClass(StreamController);
