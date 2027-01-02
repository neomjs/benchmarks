import { AllCommunityModule, ModuleRegistry } from 'ag-grid-community';
import { AgGridReact } from 'ag-grid-react';
import { useCallback, useEffect, useMemo, useRef, useState, version as reactVersion } from 'react';
import 'ag-grid-community/styles/ag-grid.css';
import 'ag-grid-community/styles/ag-theme-alpine.css';
import {
  COLUMNS,
  GRID_LAYOUT,
  bulkBatchSize,
  computeSummary,
  createBulkBatchEdits,
  createSingleRowEdit,
  defaultRowCount,
  defaultSeed,
  generateDataset
} from '../../../shared/multiWindow/dataset.mjs';
import {
  createRegionFilterModel,
  createSortColumnState,
  openSyncChannel
} from './syncChannel.js';
import './App.css';

ModuleRegistry.registerModules([AllCommunityModule]);

const columnDefs = COLUMNS.map((col) => ({
  field: col.field,
  headerName: col.headerName,
  width: col.width,
  ...(col.align === 'right' ? { cellStyle: { textAlign: 'right' } } : {}),
  ...(col.field === 'region' ? { filter: 'agTextColumnFilter' } : {})
}));

const defaultColDef = {
  resizable: false,
  sortable: true
};

/**
 * @summary Publishes observed runtime framework versions on `window` for harness provenance verification.
 */
function publishRuntimeVersions() {
  window.__multiWindowRuntime = {
    'ag-grid-community': AllCommunityModule.version || null,
    react: reactVersion
  };
}

/**
 * @summary Applies an array of row delta patches into a local row array and id Map, returning only updated rows
 * for a single batched AG Grid `applyTransaction({ update })` call.
 * @param {Object[]} rows
 * @param {Map<Number, Object>} rowMap
 * @param {Object[]} patches
 * @param {Set<Number>|null} [modifiedIds]
 * @returns {Object[]}
 */
function applyPatchesToLocalStore(rows, rowMap, patches, modifiedIds = null) {
  const updatedRows = [];

  for (let index = 0; index < patches.length; index++) {
    const patch = patches[index];
    const existing = rowMap.get(patch.id);

    if (!existing) continue;

    const updated = { ...existing, ...patch };
    rowMap.set(updated.id, updated);
    rows[updated.id - 1] = updated;
    modifiedIds?.add(updated.id);
    updatedRows.push(updated);
  }

  return updatedRows;
}

/**
 * @summary Builds the deterministic 50,000-row baseline array and O(1) id lookup map for one browser window.
 * @returns {{rows: Object[], rowMap: Map<Number, Object>}}
 */
function createInitialStore() {
  const rows = generateDataset(defaultRowCount, defaultSeed);
  const rowMap = new Map();

  for (let index = 0; index < rows.length; index++) {
    rowMap.set(rows[index].id, rows[index]);
  }

  return { rows, rowMap };
}

function MasterWindow() {
  const initialStore = useMemo(() => createInitialStore(), []);
  const [initialRowData] = useState(() => initialStore.rows);
  const rowsRef = useRef(initialStore.rows);
  const rowMapRef = useRef(initialStore.rowMap);
  const modifiedIdsRef = useRef(new Set());
  const gridApiRef = useRef(null);
  const channelRef = useRef(null);
  const singleRevisionRef = useRef(0);
  const bulkRevisionRef = useRef(0);
  const activeRegionRef = useRef('ALL');
  const activeSortRef = useRef('id:ASC');
  const revisionTagRef = useRef('initial');

  const [masterRowCount, setMasterRowCount] = useState(initialStore.rows.length);
  const [masterRevision, setMasterRevision] = useState('initial');

  useEffect(() => {
    document.title = 'Multi-Window BroadcastChannel Master (React + AG Grid)';
    publishRuntimeVersions();
    const channel = openSyncChannel();
    channelRef.current = channel;

    channel.onmessage = (event) => {
      const msg = event.data;

      if (msg?.type === 'sync-request') {
        const patches = [];

        for (const id of modifiedIdsRef.current) {
          const row = rowMapRef.current.get(id);

          if (row) {
            patches.push({
              id: row.id,
              price: row.price,
              quantity: row.quantity,
              notional: row.notional,
              status: row.status,
              revision: row.revision
            });
          }
        }

        channel.postMessage({
          type: 'sync-state',
          patches,
          filterRegion: activeRegionRef.current,
          sortMode: activeSortRef.current,
          revisionTag: revisionTagRef.current
        });
      }
    };

    return () => {
      channel.close();
      channelRef.current = null;
    };
  }, []);

  const getRowId = useCallback((params) => String(params.data.id), []);

  const onGridReady = useCallback((params) => {
    gridApiRef.current = params.api;
  }, []);

  const handleOpenDetailWindow = useCallback(() => {
    const detailUrl = new URL('?window=detail', window.location.href).href;
    window.open(
      detailUrl,
      'multiWindowDetail',
      `width=${GRID_LAYOUT.viewport.width},height=${GRID_LAYOUT.viewport.height}`
    );
  }, []);

  const handleEditSingleRow = useCallback(() => {
    const nextRev = ++singleRevisionRef.current;
    const revisionTag = `single:${nextRev}`;
    const patch = createSingleRowEdit(nextRev);

    channelRef.current?.postMessage({
      type: 'row-deltas',
      revisionTag,
      patches: [patch]
    });

    const updatedRows = applyPatchesToLocalStore(
      rowsRef.current,
      rowMapRef.current,
      [patch],
      modifiedIdsRef.current
    );

    revisionTagRef.current = revisionTag;
    setMasterRevision(revisionTag);

    gridApiRef.current?.applyTransaction({ update: updatedRows });
  }, []);

  const handleBulkUpdate = useCallback(() => {
    const nextRev = ++bulkRevisionRef.current;
    const revisionTag = `bulk:${nextRev}`;
    const patches = createBulkBatchEdits(bulkBatchSize, nextRev, 1);

    channelRef.current?.postMessage({
      type: 'row-deltas',
      revisionTag,
      patches
    });

    const updatedRows = applyPatchesToLocalStore(
      rowsRef.current,
      rowMapRef.current,
      patches,
      modifiedIdsRef.current
    );

    revisionTagRef.current = revisionTag;
    setMasterRevision(revisionTag);

    gridApiRef.current?.applyTransaction({ update: updatedRows });
  }, []);

  const handleFilterRegion = useCallback((region) => {
    activeRegionRef.current = region;
    channelRef.current?.postMessage({
      type: 'filter-change',
      region
    });

    const api = gridApiRef.current;
    api?.setFilterModel(createRegionFilterModel(region));
    setMasterRowCount(api ? api.getDisplayedRowCount() : rowsRef.current.length);
  }, []);

  const handleSortMode = useCallback((sortMode) => {
    activeSortRef.current = sortMode;
    channelRef.current?.postMessage({
      type: 'sort-change',
      sortMode
    });

    gridApiRef.current?.applyColumnState({
      state: createSortColumnState(sortMode),
      defaultState: { sort: null }
    });
  }, []);

  return (
    <div className="multiwindow-shell">
      <div className="multiwindow-toolbar" data-testid="master-toolbar">
        <button type="button" data-testid="open-detail-window" onClick={handleOpenDetailWindow}>
          Open Detail Window
        </button>
        <button type="button" data-testid="edit-single-row" onClick={handleEditSingleRow}>
          Edit Single Row
        </button>
        <button type="button" data-testid="bulk-update-1000" onClick={handleBulkUpdate}>
          Bulk Update 1,000 Rows
        </button>
        <button type="button" data-testid="filter-region-emea" onClick={() => handleFilterRegion('EMEA')}>
          Filter EMEA
        </button>
        <button type="button" data-testid="filter-region-all" onClick={() => handleFilterRegion('ALL')}>
          Filter ALL
        </button>
        <button type="button" data-testid="sort-notional-desc" onClick={() => handleSortMode('notional:DESC')}>
          Sort Notional DESC
        </button>
        <button type="button" data-testid="sort-id-asc" onClick={() => handleSortMode('id:ASC')}>
          Sort ID ASC
        </button>
        <div className="multiwindow-spacer" />
        <span className="multiwindow-badge-caption">Rows:</span>
        <span className="multiwindow-badge-value" data-testid="master-row-count">{masterRowCount}</span>
        <span className="multiwindow-badge-caption">Rev:</span>
        <span className="multiwindow-badge-value" data-testid="master-revision">{masterRevision}</span>
      </div>

      <div className="multiwindow-grid-host ag-theme-alpine-dark" data-testid="master-grid">
        <AgGridReact
          theme="legacy"
          animateRows={false}
          headerHeight={GRID_LAYOUT.headerHeight}
          rowHeight={GRID_LAYOUT.rowHeight}
          rowData={initialRowData}
          columnDefs={columnDefs}
          defaultColDef={defaultColDef}
          getRowId={getRowId}
          rowBuffer={5}
          onGridReady={onGridReady}
        />
      </div>
    </div>
  );
}

function DetailWindow() {
  const initialStore = useMemo(() => createInitialStore(), []);
  const [initialRowData] = useState(() => initialStore.rows);
  const rowsRef = useRef(initialStore.rows);
  const rowMapRef = useRef(initialStore.rowMap);
  const gridApiRef = useRef(null);
  const channelRef = useRef(null);
  const pendingMessagesRef = useRef([]);
  const activeRegionRef = useRef('ALL');

  const [summary, setSummary] = useState(() => computeSummary(initialStore.rows, 'ALL'));
  const [filterState, setFilterState] = useState('ALL');
  const [sortState, setSortState] = useState('id:ASC');
  const [revisionTag, setRevisionTag] = useState('initial');

  const applySyncMessage = useCallback((msg) => {
    const api = gridApiRef.current;

    if (!api) {
      pendingMessagesRef.current.push(msg);
      return;
    }

    if (msg.type === 'row-deltas') {
      const updatedRows = applyPatchesToLocalStore(rowsRef.current, rowMapRef.current, msg.patches || []);

      if (updatedRows.length > 0) {
        api.applyTransaction({ update: updatedRows });
      }
      setRevisionTag(msg.revisionTag || 'initial');
      setSummary(computeSummary(rowsRef.current, activeRegionRef.current));
      return;
    }

    if (msg.type === 'filter-change') {
      const region = msg.region || 'ALL';
      activeRegionRef.current = region;
      api.setFilterModel(createRegionFilterModel(region));
      setFilterState(region);
      setSummary(computeSummary(rowsRef.current, region));
      return;
    }

    if (msg.type === 'sort-change') {
      const sortMode = msg.sortMode || 'id:ASC';
      api.applyColumnState({
        state: createSortColumnState(sortMode),
        defaultState: { sort: null }
      });
      setSortState(sortMode);
      return;
    }

    if (msg.type === 'sync-state') {
      const updatedRows = applyPatchesToLocalStore(rowsRef.current, rowMapRef.current, msg.patches || []);

      if (updatedRows.length > 0) {
        api.applyTransaction({ update: updatedRows });
      }

      const region = msg.filterRegion || 'ALL';
      activeRegionRef.current = region;
      api.setFilterModel(createRegionFilterModel(region));
      setFilterState(region);

      const sortMode = msg.sortMode || 'id:ASC';
      api.applyColumnState({
        state: createSortColumnState(sortMode),
        defaultState: { sort: null }
      });
      setSortState(sortMode);

      setRevisionTag(msg.revisionTag || 'initial');
      setSummary(computeSummary(rowsRef.current, region));
    }
  }, []);

  useEffect(() => {
    document.title = 'Multi-Window BroadcastChannel Detail (React + AG Grid)';
    publishRuntimeVersions();
    const channel = openSyncChannel();
    channelRef.current = channel;

    channel.onmessage = (event) => {
      if (event.data) {
        applySyncMessage(event.data);
      }
    };

    if (gridApiRef.current) {
      channel.postMessage({ type: 'sync-request' });
    }

    return () => {
      channel.close();
      channelRef.current = null;
    };
  }, [applySyncMessage]);

  const getRowId = useCallback((params) => String(params.data.id), []);

  const onGridReady = useCallback((params) => {
    gridApiRef.current = params.api;

    if (pendingMessagesRef.current.length > 0) {
      const queued = pendingMessagesRef.current.splice(0, pendingMessagesRef.current.length);

      for (const msg of queued) {
        applySyncMessage(msg);
      }
    }

    channelRef.current?.postMessage({ type: 'sync-request' });
  }, [applySyncMessage]);

  return (
    <div className="multiwindow-shell">
      <div className="multiwindow-summary-bar" data-testid="detail-summary">
        <span className="multiwindow-badge-caption">Detail Window (BroadcastChannel) · Rows:</span>
        <span className="multiwindow-badge-value" data-testid="detail-row-count">{summary.rowCount}</span>
        <span className="multiwindow-badge-caption">Revised:</span>
        <span className="multiwindow-badge-value" data-testid="detail-revised-count">{summary.revisedCount}</span>
        <span className="multiwindow-badge-caption">Total Notional:</span>
        <span className="multiwindow-badge-value" data-testid="detail-total-notional">{summary.totalNotional}</span>
        <span className="multiwindow-badge-caption">Filter:</span>
        <span className="multiwindow-badge-value" data-testid="detail-filter-state">{filterState}</span>
        <span className="multiwindow-badge-caption">Sort:</span>
        <span className="multiwindow-badge-value" data-testid="detail-sort-state">{sortState}</span>
        <span className="multiwindow-badge-caption">Rev:</span>
        <span className="multiwindow-badge-value" data-testid="detail-revision">{revisionTag}</span>
      </div>

      <div className="multiwindow-grid-host ag-theme-alpine-dark" data-testid="detail-grid">
        <AgGridReact
          theme="legacy"
          animateRows={false}
          headerHeight={GRID_LAYOUT.headerHeight}
          rowHeight={GRID_LAYOUT.rowHeight}
          rowData={initialRowData}
          columnDefs={columnDefs}
          defaultColDef={defaultColDef}
          getRowId={getRowId}
          rowBuffer={5}
          onGridReady={onGridReady}
        />
      </div>
    </div>
  );
}

export default function App() {
  const isDetailWindow = useMemo(
    () => new URLSearchParams(window.location.search).get('window') === 'detail',
    []
  );

  return isDetailWindow ? <DetailWindow /> : <MasterWindow />;
}
