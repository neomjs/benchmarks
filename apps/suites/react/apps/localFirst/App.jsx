import {
    ClientSideRowModelApiModule,
    ClientSideRowModelModule,
    ModuleRegistry,
    RowApiModule
} from 'ag-grid-community';
import {AgGridReact} from 'ag-grid-react';
import {
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    version as reactVersion
} from 'react';
import 'ag-grid-community/styles/ag-grid.css';
import 'ag-grid-community/styles/ag-theme-alpine.css';
import './App.css';
import {COLUMNS, GRID_LAYOUT, datasetSize} from '../../../shared/localFirst/dataset.mjs';
import {createLocalFirstIdbAdapter}        from '../../../shared/localFirst/idbHelpers.mjs';
import {
    callServiceWorker,
    probeDocumentAndCommonWorkers,
    runSequentialPaintedEdits
} from '../../../shared/localFirst/offlineClient.mjs';

ModuleRegistry.registerModules([
    ClientSideRowModelModule,
    ClientSideRowModelApiModule,
    RowApiModule
]);

const probeWorkerUrl = './localfirst-probe-worker.js';
const idbAdapter     = createLocalFirstIdbAdapter({
    databaseName   : 'local-first-benchmark-react',
    databaseVersion: 1
});

/**
 * @summary Publishes observed runtime framework versions on `window` for harness provenance checks.
 */
function publishRuntimeVersions() {
    window.__localFirstRuntime = {
        'ag-grid-community': ClientSideRowModelModule.version || null,
        react              : reactVersion
    };
}

/**
 * @summary React 19 + modular AG Grid Community + Main-Thread IndexedDB Local-First comparator app sharing
 * identical dataset, strict IndexedDB transactions, 32px row / 48px toolbar geometry (36px configured header,
 * 37px rendered with AG Grid's 1px border), and post-paint sequential edit timing with Neo.mjs.
 * @returns {JSX.Element}
 */
function App() {
    const gridRef   = useRef(null);
    const rowMapRef = useRef(new Map());
    const stateRef  = useRef({
        arm          : 'react',
        editCount    : 0,
        hydrated     : false,
        lastEditId   : null,
        lastEditNote : '',
        lastStorageMs: 0,
        rowCount     : 0,
        storageState : 'loading'
    });

    const [rowData, setRowData]           = useState([]);
    const [hydrated, setHydrated]         = useState(false);
    const [storageState, setStorageState] = useState('loading');
    const [rowCount, setRowCount]         = useState(0);
    const [editCount, setEditCount]       = useState(0);
    const [lastEditId, setLastEditId]     = useState(null);
    const [lastEditNote, setLastEditNote] = useState('');

    const columnDefs = useMemo(() => COLUMNS.map(({field, headerName, width}) => ({
        field,
        headerName,
        width
    })), []);

    const defaultColDef = useMemo(() => ({
        resizable: false,
        sortable : false
    }), []);

    const getRowId = useCallback(params => String(params.data.id), []);

    const syncState = useCallback(next => {
        stateRef.current = {...stateRef.current, ...next};
        if ('hydrated' in next) setHydrated(next.hydrated);
        if ('storageState' in next) setStorageState(next.storageState);
        if ('rowCount' in next) setRowCount(next.rowCount);
        if ('editCount' in next) setEditCount(next.editCount);
        if ('lastEditId' in next) setLastEditId(next.lastEditId);
        if ('lastEditNote' in next) setLastEditNote(next.lastEditNote);
    }, []);

    const indexRows = useCallback(rows => {
        const map = new Map();
        for (let i = 0; i < rows.length; i++) {
            map.set(rows[i].id, rows[i]);
        }
        rowMapRef.current = map;
    }, []);

    useEffect(() => {
        publishRuntimeVersions();
    }, []);

    useEffect(() => {
        let cancelled = false;

        idbAdapter.hydrateSnapshot().then(snapshot => {
            if (cancelled) {
                return;
            }

            indexRows(snapshot.rows);
            setRowData(snapshot.rows);
            syncState({
                editCount    : snapshot.editCount,
                hydrated     : true,
                lastEditId   : snapshot.lastEditId,
                lastEditNote : snapshot.lastEditNote || '',
                lastStorageMs: snapshot.storageMs,
                rowCount     : snapshot.rowCount,
                storageState : snapshot.rowCount > 0 ? 'hydrated' : 'empty'
            });
        }).catch(error => {
            console.error('React Local-First cold hydration failed:', error);
        });

        return () => {
            cancelled = true;
        };
    }, [indexRows, syncState]);

    useEffect(() => {
        publishRuntimeVersions();

        async function applySingleEdit(edit) {
            const persisted = await idbAdapter.applyKeyedEdit(edit);
            const api       = gridRef.current?.api;

            rowMapRef.current.set(persisted.row.id, persisted.row);

            if (api) {
                api.applyTransaction({update: [persisted.row]});
            }

            syncState({
                editCount    : persisted.editCount,
                lastEditId   : edit.id,
                lastEditNote : edit.notes,
                lastStorageMs: persisted.storageMs
            });

            return persisted;
        }

        window.__localFirstApi = {
            arm: 'react',
            async seedDataset(count = datasetSize) {
                const result = await idbAdapter.seedDataset(count);

                indexRows(result.rows);
                setRowData(result.rows);
                syncState({
                    editCount    : 0,
                    hydrated     : true,
                    lastEditId   : null,
                    lastEditNote : '',
                    lastStorageMs: result.storageMs,
                    rowCount     : result.rowCount,
                    storageState : 'hydrated'
                });

                return {
                    ...stateRef.current,
                    durability: result.durability
                };
            },
            async applyEdits(edits) {
                const persisted = await idbAdapter.applyKeyedEdits(edits);
                const api       = gridRef.current?.api;

                for (const row of persisted.rows) {
                    rowMapRef.current.set(row.id, row);
                }

                if (api) {
                    api.applyTransaction({update: persisted.rows});
                }

                const lastEdit = edits.length > 0 ? edits[edits.length - 1] : null;

                syncState({
                    editCount    : persisted.editCount,
                    lastEditId   : lastEdit ? lastEdit.id : stateRef.current.lastEditId,
                    lastEditNote : lastEdit ? lastEdit.notes : stateRef.current.lastEditNote,
                    lastStorageMs: persisted.storageMs
                });

                return {
                    ...stateRef.current,
                    durability: persisted.durability,
                    storageMs : persisted.storageMs
                };
            },
            async applySequentialEdits(edits) {
                const timing = await runSequentialPaintedEdits({
                    arm: 'react',
                    edits,
                    applySingleEdit
                });

                return {
                    ...stateRef.current,
                    ...timing
                };
            },
            async getRowsByIds(ids, options = {}) {
                if (options.fromIndexedDb) {
                    return idbAdapter.getPersistedRowsByIds(ids);
                }

                const api = gridRef.current?.api;

                return ids.map(id => {
                    const node = api?.getRowNode(String(id));
                    return node?.data || rowMapRef.current.get(id) || null;
                });
            },
            async getState() {
                return {...stateRef.current};
            },
            async getPrecacheStatus() {
                return callServiceWorker({type: 'getPrecacheStatus'});
            },
            async probeOfflineGlobals(baseProbeUrl) {
                return probeDocumentAndCommonWorkers({baseProbeUrl, probeWorkerUrl});
            }
        };
    }, [indexRows, syncState]);

    const statusSuffix = lastEditNote ? ` | Last: ${lastEditNote}` : '';

    return (
        <div
            className="localfirst-viewport"
            data-edit-count={String(editCount)}
            data-hydrated={String(hydrated)}
            data-last-edit-id={lastEditId ? String(lastEditId) : ''}
            data-last-edit-note={lastEditNote}
            data-local-first-app="react"
            data-row-count={String(rowCount)}
            data-storage-state={storageState}
        >
            <header className="localfirst-header">
                <strong className="localfirst-title">Local-First IndexedDB Benchmark (React + Main-Thread IDB)</strong>
                <span className="localfirst-meta">
                    {`State: ${storageState} | Rows: ${rowCount} | Edits: ${editCount}${statusSuffix}`}
                </span>
            </header>
            <div className="localfirst-grid-wrapper ag-theme-alpine-dark">
                <AgGridReact
                    ref={gridRef}
                    theme="legacy"
                    animateRows={false}
                    headerHeight={GRID_LAYOUT.headerHeight}
                    rowHeight={GRID_LAYOUT.rowHeight}
                    rowData={rowData}
                    columnDefs={columnDefs}
                    defaultColDef={defaultColDef}
                    getRowId={getRowId}
                    rowBuffer={5}
                    columnBuffer={2}
                />
            </div>
        </div>
    );
}

export default App;
