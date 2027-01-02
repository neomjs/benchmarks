import {useCallback, useEffect, useMemo, useRef, useState, version as reactVersion} from 'react';
import {
    createStreamTelemetryTracker,
    createStreamTickGenerator,
    datasetRecipeVersion,
    defaultColumns,
    defaultRows,
    defaultStreamHz,
    defaultUpdatesPerSec,
    executeControlReplay
} from '../../../shared/liveStream/streamGenerator.mjs';
import Grid, {agGridCommunityVersion} from './Grid.jsx';

/**
 * @summary Publishes observed runtime framework versions on `window` for harness provenance verification.
 */
function publishRuntimeVersions() {
    window.__liveStreamRuntime = {
        'ag-grid-community': agGridCommunityVersion,
        react              : reactVersion
    };
}

/**
 * @summary Parses positive integer URL query parameter with fallback.
 * @param {URLSearchParams} params
 * @param {String} key
 * @param {Number} fallback
 * @returns {Number}
 */
function parsePositiveIntParam(params, key, fallback) {
    const raw = params.get(key);
    if (!raw) return fallback;
    const parsed = Number.parseInt(raw, 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * @summary Generates AG Grid column definitions matching the Neo LiveStream grid schema.
 * @param {Number} amountColumns
 * @returns {Object[]}
 */
function buildColumnDefs(amountColumns) {
    const columns = [
        {field: 'id', headerName: '#', width: 60},
        {field: 'firstname', headerName: 'Firstname', width: 150, filter: true, suppressHeaderFilterButton: true},
        {field: 'lastname', headerName: 'Lastname', width: 150, filter: true, suppressHeaderFilterButton: true},
        {
            field       : 'countAction',
            headerName  : 'Action',
            width       : 140,
            sortable    : false,
            cellRenderer: (params) => {
                const onClick = () => {
                    if (params.node && params.data) {
                        params.node.setDataValue('counter', (params.data.counter || 0) + 1);
                    }
                };
                return <button className="row-action-btn" onClick={onClick}>{params.data?.firstname} ++</button>;
            }
        },
        {field: 'counter', headerName: 'Counter', width: 100, type: 'numericColumn'},
        {
            field       : 'progress',
            headerName  : 'Progress',
            width       : 140,
            cellRenderer: (params) => (
                <div className="progress-cell-track">
                    <div
                        className="progress-cell-fill"
                        style={{width: `${Math.max(0, Math.min(100, Number(params.value) || 0))}%`}}
                    />
                </div>
            )
        }
    ];

    for (let i = 7; i <= amountColumns; i++) {
        columns.push({
            field     : 'number' + i,
            headerName: 'Number ' + i,
            width     : 108,
            type      : 'numericColumn'
        });
    }

    return columns;
}

/**
 * @summary Copies scalar fields of a row for telemetry snapshots without retaining mutable row references.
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

function App() {
    publishRuntimeVersions();

    const queryConfig = useMemo(() => {
        const params      = new URLSearchParams(window.location.search),
              rows        = parsePositiveIntParam(params, 'rows', defaultRows),
              cols        = parsePositiveIntParam(params, 'cols', defaultColumns),
              rawMode     = params.get('adapterMode'),
              adapterMode = rawMode === 'stale-node' ? 'stale-node' : 'queued-state';

        return {rows, cols, adapterMode};
    }, []);

    const [rowData, setRowData]                 = useState([]);
    const [loading, setLoading]                 = useState(true);
    const [displayedRows, setDisplayedRows]     = useState(0);
    const [firstnameFilter, setFirstnameFilter] = useState('');
    const [isStreaming, setIsStreaming]         = useState(false);

    const apiRef                  = useRef(null);
    const lastSubmittedByIdRef    = useRef(new Map());
    const statusTextRef           = useRef(null);
    const streamTimerRef          = useRef(null);
    const streamActiveRef         = useRef(false);
    const streamOriginEpochMsRef  = useRef(null);
    const streamTrackerRef        = useRef(null);
    const streamTickTimestampsRef = useRef([]);
    const inFlightCountRef        = useRef(0);
    const drainResolversRef       = useRef([]);
    const dataReadyRef            = useRef(false);

    const columnDefs = useMemo(() => buildColumnDefs(queryConfig.cols), [queryConfig.cols]);

    const notifyIfDrained = useCallback(() => {
        if (inFlightCountRef.current <= 0 && drainResolversRef.current.length > 0) {
            const waiters = drainResolversRef.current.splice(0);
            for (const resolve of waiters) {
                resolve();
            }
        }
    }, []);

    const waitForDrain = useCallback(async () => {
        const api = apiRef.current;
        if (api && typeof api.flushAsyncTransactions === 'function') {
            api.flushAsyncTransactions();
        }
        if (inFlightCountRef.current <= 0) {
            return;
        }
        await new Promise((resolve) => {
            drainResolversRef.current.push(resolve);
        });
    }, []);

    /**
     * @summary Builds full replacement rows for AG Grid `applyTransactionAsync`.
     * In default `'queued-state'` mode, merges partial fields onto the last-submitted row state so queued
     * back-to-back updates never revert earlier columns. In explicit `'stale-node'` negative-control mode,
     * intentionally reads `api.getRowNode(id).data` before the async queue flushes.
     */
    const buildReplacementRows = useCallback((partialUpdates, mode = queryConfig.adapterMode) => {
        const api             = apiRef.current,
              lastSubmitted   = lastSubmittedByIdRef.current,
              replacementRows = [];

        for (const partial of partialUpdates) {
            const key = partial.id;
            let baseRow;

            if (mode === 'stale-node') {
                baseRow = api?.getRowNode(String(key))?.data;
            } else {
                baseRow = lastSubmitted.get(key) ?? api?.getRowNode(String(key))?.data;
            }

            if (!baseRow) continue;

            const nextRow = {...baseRow, ...partial};

            if (mode !== 'stale-node') {
                lastSubmitted.set(key, nextRow);
            }

            replacementRows.push(nextRow);
        }

        return replacementRows;
    }, [queryConfig.adapterMode]);

    const applyFilterModel = useCallback((firstname, lastname = '') => {
        const api = apiRef.current;
        if (!api) return;

        const filterModel = {};
        if (firstname) {
            filterModel.firstname = {
                filterType: 'text',
                type      : 'contains',
                filter    : firstname
            };
        }
        if (lastname) {
            filterModel.lastname = {
                filterType: 'text',
                type      : 'contains',
                filter    : lastname
            };
        }

        api.setFilterModel(Object.keys(filterModel).length > 0 ? filterModel : null);
        setDisplayedRows(api.getDisplayedRowCount());
    }, []);

    // Load deterministic seeded dataset in a module worker
    useEffect(() => {
        setLoading(true);
        dataReadyRef.current = false;

        const worker = new Worker(new URL('./data.worker.js', import.meta.url), {type: 'module'});
        worker.onmessage = (event) => {
            const {records} = event.data,
                  map       = new Map();

            for (let i = 0; i < records.length; i++) {
                map.set(records[i].id, records[i]);
            }

            lastSubmittedByIdRef.current = map;
            setRowData(records);
            setLoading(false);
            dataReadyRef.current = true;
            worker.terminate();
        };

        worker.postMessage({
            amountRows   : queryConfig.rows,
            amountColumns: queryConfig.cols
        });

        return () => {
            worker.terminate();
        };
    }, [queryConfig.rows, queryConfig.cols]);

    const stopLiveStream = useCallback(async () => {
        const stopEpochMs = performance.timeOrigin + performance.now();

        streamActiveRef.current = false;
        if (streamTimerRef.current !== null) {
            clearTimeout(streamTimerRef.current);
            streamTimerRef.current = null;
        }
        setIsStreaming(false);

        const tracker = streamTrackerRef.current;
        if (tracker) {
            tracker.markStop();
        }

        await waitForDrain();

        if (tracker) {
            tracker.markDrain();
        }

        const originEpochMs  = streamOriginEpochMsRef.current ?? stopEpochMs,
              streamActiveMs = Math.max(1, Math.round((stopEpochMs - originEpochMs) * 100) / 100);

        if (statusTextRef.current) {
            const snap = tracker?.getSnapshot();
            statusTextRef.current.textContent = snap
                ? `Stopped · delivered ${snap.delivered} · applied ${snap.applied}`
                : 'Idle';
        }

        return {
            ...(tracker ? tracker.getSnapshot() : {}),
            streamOriginEpochMs: Math.round(originEpochMs * 1000) / 1000,
            stopEpochMs        : Math.round(stopEpochMs * 1000) / 1000,
            streamActiveMs,
            tickTimestamps     : [...streamTickTimestampsRef.current]
        };
    }, [waitForDrain]);

    const startLiveStream = useCallback(({
        hz                 = defaultStreamHz,
        updatesPerSec      = defaultUpdatesPerSec,
        cellsPerTick       = null,
        seedOffset         = 20261227,
        adapterMode        = queryConfig.adapterMode,
        targetStartEpochMs = null
    } = {}) => {
        streamActiveRef.current = false;
        if (streamTimerRef.current !== null) {
            clearTimeout(streamTimerRef.current);
            streamTimerRef.current = null;
        }

        const api = apiRef.current;
        if (!api) {
            throw new Error('AG Grid API is not ready.');
        }

        const generator = createStreamTickGenerator({
            amountRows: queryConfig.rows,
            hz,
            updatesPerSec,
            cellsPerTick,
            seedOffset
        });

        const tracker = createStreamTelemetryTracker({retainFullLogs: false});
        streamTrackerRef.current        = tracker;
        streamTickTimestampsRef.current = [];
        streamActiveRef.current         = true;

        const intervalMs          = 1000 / hz,
              nowEpochMs          = performance.timeOrigin + performance.now(),
              streamOriginEpochMs = (typeof targetStartEpochMs === 'number' && Number.isFinite(targetStartEpochMs))
                  ? targetStartEpochMs
                  : nowEpochMs;

        streamOriginEpochMsRef.current = streamOriginEpochMs;

        let ticksEmitted = 0;

        const dispatchOneTick = () => {
            const tick               = generator.nextTick(),
                  dueEpochMs         = streamOriginEpochMs + (tick.tickId - 1) * intervalMs,
                  submittedAtEpochMs = performance.timeOrigin + performance.now();

            ticksEmitted++;
            tracker.recordExpectedTick(tick);
            tracker.recordDeliveredTick(tick, submittedAtEpochMs - streamOriginEpochMs, 'delivered', false);
            tracker.recordSubmittedBatch(tick.updates);

            const ring = streamTickTimestampsRef.current;
            ring.push({
                tickId            : tick.tickId,
                dueEpochMs        : Math.round(dueEpochMs * 1000) / 1000,
                submittedAtEpochMs: Math.round(submittedAtEpochMs * 1000) / 1000,
                firstId           : tick.updates[0]?.id ?? null,
                firstNumber7      : tick.updates[0]?.number7 ?? null
            });
            if (ring.length > 10000) {
                ring.splice(0, ring.length - 10000);
            }

            const replacementRows = buildReplacementRows(tick.updates, adapterMode);

            inFlightCountRef.current++;
            api.applyTransactionAsync({update: replacementRows}, () => {
                inFlightCountRef.current = Math.max(0, inFlightCountRef.current - 1);
                tracker.recordAppliedBatch(tick.updates, true);
                tracker.recordStoreEvent();
                notifyIfDrained();
            });

            if (ticksEmitted % 15 === 0 && statusTextRef.current) {
                const snap = tracker.getSnapshot();
                statusTextRef.current.textContent = `Streaming tick ${tick.tickId} · delivered ${snap.delivered} · applied ${snap.applied}`;
            }
        };

        const scheduleLoop = () => {
            if (!streamActiveRef.current) return;

            const currentEpochMs = performance.timeOrigin + performance.now(),
                  elapsed        = currentEpochMs - streamOriginEpochMs;

            if (elapsed >= 0) {
                const dueCount = Math.floor(elapsed / intervalMs) + 1,
                      backlog  = Math.min(4, Math.max(0, dueCount - ticksEmitted));

                for (let i = 0; i < backlog; i++) {
                    dispatchOneTick();
                }
            }

            if (!streamActiveRef.current) return;

            const nextDueEpochMs = streamOriginEpochMs + ticksEmitted * intervalMs,
                  delayMs        = Math.max(1, Math.ceil(nextDueEpochMs - (performance.timeOrigin + performance.now())));

            streamTimerRef.current = setTimeout(scheduleLoop, delayMs);
        };

        setIsStreaming(true);

        if (nowEpochMs >= streamOriginEpochMs) {
            scheduleLoop();
        } else {
            const initialDelayMs = Math.max(0, Math.ceil(streamOriginEpochMs - nowEpochMs));
            streamTimerRef.current = setTimeout(scheduleLoop, initialDelayMs);
        }

        return {
            started            : true,
            hz,
            updatesPerSec,
            streamOriginEpochMs: Math.round(streamOriginEpochMs * 1000) / 1000,
            adapterMode
        };
    }, [buildReplacementRows, notifyIfDrained, queryConfig.adapterMode, queryConfig.rows]);

    // Expose explicit harness seam from onGridReady for Playwright correctness controls & timed benchmark
    useEffect(() => {
        window.__liveStreamHarness = {
            framework: 'react-ag-grid',

            isStreamReady() {
                const api = apiRef.current;
                return Boolean(api && dataReadyRef.current && api.getDisplayedRowCount() > 0);
            },

            getStreamConfig() {
                return {
                    framework           : 'react-ag-grid',
                    rows                : queryConfig.rows,
                    columns             : queryConfig.cols,
                    adapterMode         : queryConfig.adapterMode,
                    datasetRecipeVersion
                };
            },

            getRowInspection({id}) {
                const api      = apiRef.current,
                      node     = api?.getRowNode(String(id)) ?? null,
                      rowIndex = node?.rowIndex ?? null,
                      domRow   = document.querySelector(`.ag-row[row-id="${id}"]`);

                return {
                    id,
                    rowIndex,
                    backingRow        : snapshotRowScalars(node?.data),
                    renderedRowPresent: Boolean(domRow)
                };
            },

            async submitQueuedWritePair({writes, adapterMode = queryConfig.adapterMode}) {
                const api = apiRef.current;
                if (!api) {
                    throw new Error('AG Grid API is not ready.');
                }

                const callbacks = [];

                // Submit all writes synchronously without yielding so both enter AG Grid's async queue before flush.
                const promises = writes.map((partialWrite, writeIndex) => {
                    const replacementRows = buildReplacementRows([partialWrite], adapterMode);

                    return new Promise((resolve) => {
                        inFlightCountRef.current++;
                        api.applyTransactionAsync({update: replacementRows}, (res) => {
                            inFlightCountRef.current = Math.max(0, inFlightCountRef.current - 1);
                            const updatedIds = (res?.update ?? []).map(node => node.id),
                                  targetNode = api.getRowNode(String(partialWrite.id));

                            callbacks.push({
                                writeIndex,
                                updatedIds,
                                snapshot: snapshotRowScalars(targetNode?.data)
                            });

                            notifyIfDrained();
                            resolve();
                        });
                    });
                });

                await Promise.all(promises);

                const targetId = writes[0]?.id;

                return {
                    adapterMode,
                    callbacks,
                    backingRow: targetId !== undefined
                        ? snapshotRowScalars(api.getRowNode(String(targetId))?.data)
                        : null
                };
            },

            async runReplayControl({intervention, ticks = 60, durationMs = 1000, realtime = false}) {
                const api = apiRef.current;
                if (!api) {
                    throw new Error('AG Grid API is not ready.');
                }

                const tracker = createStreamTelemetryTracker({retainFullLogs: true});

                return executeControlReplay({
                    intervention,
                    ticks,
                    durationMs,
                    realtime,
                    tracker,
                    submitBatch: async (batch) => {
                        const replacementRows = buildReplacementRows(batch, 'queued-state');

                        await new Promise((resolve) => {
                            inFlightCountRef.current++;
                            api.applyTransactionAsync({update: replacementRows}, () => {
                                inFlightCountRef.current = Math.max(0, inFlightCountRef.current - 1);
                                const row1     = api.getRowNode('1')?.data,
                                      row15001 = api.getRowNode('15001')?.data;

                                tracker.recordStoreEvent({
                                    firstRowId     : 1,
                                    firstRowNumber7: row1?.number7 ?? null,
                                    key15001Number7: row15001?.number7 ?? null
                                });

                                notifyIfDrained();
                                resolve();
                            });
                            api.flushAsyncTransactions();
                        });
                    },
                    drain        : waitForDrain,
                    readKeyValues: (keys) => {
                        const values = {};
                        for (const key of keys) {
                            values[String(key)] = api.getRowNode(String(key))?.data?.number7 ?? null;
                        }
                        return values;
                    }
                });
            },

            startStream(options) {
                return startLiveStream(options);
            },

            stopStream() {
                return stopLiveStream();
            },

            getTelemetry() {
                const tracker = streamTrackerRef.current;
                return {
                    ...(tracker ? tracker.getSnapshot() : {}),
                    tickTimestamps: [...streamTickTimestampsRef.current]
                };
            },

            setFilter({firstname = '', lastname = ''} = {}) {
                setFirstnameFilter(firstname);
                applyFilterModel(firstname, lastname);
                return {
                    firstname,
                    lastname,
                    displayedRowCount: apiRef.current?.getDisplayedRowCount() ?? 0
                };
            }
        };

        return () => {
            streamActiveRef.current = false;
            if (streamTimerRef.current !== null) {
                clearTimeout(streamTimerRef.current);
                streamTimerRef.current = null;
            }
        };
    }, [
        applyFilterModel,
        buildReplacementRows,
        notifyIfDrained,
        queryConfig.adapterMode,
        queryConfig.cols,
        queryConfig.rows,
        startLiveStream,
        stopLiveStream,
        waitForDrain
    ]);

    const handleApiReady = useCallback((api) => {
        apiRef.current = api;
    }, []);

    const handleToggleStream = useCallback(() => {
        if (isStreaming) {
            stopLiveStream();
        } else {
            startLiveStream();
        }
    }, [isStreaming, startLiveStream, stopLiveStream]);

    const handleFilterInput = useCallback((event) => {
        const value = event.target.value;
        setFirstnameFilter(value);
        applyFilterModel(value, '');
    }, [applyFilterModel]);

    return (
        <div className="livestream-app">
            <header className="livestream-toolbar">
                <span className="livestream-title">Live Stream Ticker · React 19 + AG Grid</span>
                <span className="livestream-badge">
                    {queryConfig.rows.toLocaleString()} × {queryConfig.cols} · {queryConfig.adapterMode}
                </span>
                <button
                    className={`livestream-btn ${isStreaming ? 'active' : ''}`}
                    onClick={handleToggleStream}
                    type="button"
                >
                    {isStreaming ? 'Stop 60 Hz Stream' : 'Start 60 Hz Stream'}
                </button>
                <label className="livestream-filter">
                    <span>Firstname</span>
                    <input
                        aria-label="Filter Firstname"
                        placeholder="e.g. Amanda"
                        type="text"
                        value={firstnameFilter}
                        onChange={handleFilterInput}
                    />
                </label>
                <span className="livestream-status" ref={statusTextRef}>
                    Rows: {displayedRows.toLocaleString()}
                </span>
            </header>
            <main className="livestream-grid-shell">
                <Grid
                    rowData={rowData}
                    columnDefs={columnDefs}
                    loading={loading}
                    onApiReady={handleApiReady}
                    onDisplayedRowCountChange={setDisplayedRows}
                />
            </main>
        </div>
    );
}

export default App;
