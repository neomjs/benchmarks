import {AllCommunityModule, ModuleRegistry} from 'ag-grid-community';
import {AgGridReact}                        from 'ag-grid-react';
import {useCallback, useMemo}               from 'react';
import 'ag-grid-community/styles/ag-grid.css';
import 'ag-grid-community/styles/ag-theme-alpine.css';
import {GRID_LAYOUT}                        from '../../../shared/liveStream/streamGenerator.mjs';

ModuleRegistry.registerModules([AllCommunityModule]);

export const agGridCommunityVersion = AllCommunityModule.version || null;

/**
 * @summary Production-configured AG Grid Community wrapper with stable row identity (`getRowId`),
 * disabled row animations, explicit rowHeight/headerHeight locked to `GRID_LAYOUT`, and 60 Hz async transaction batching.
 */
function Grid({rowData, columnDefs, loading, onApiReady, onDisplayedRowCountChange}) {
    const defaultColDef = useMemo(() => ({
        resizable: false,
        sortable : true
    }), []);

    const getRowId = useCallback((params) => String(params.data.id), []);

    const onGridReady = useCallback((params) => {
        window.__liveStreamGridApi = params.api;
        onApiReady?.(params.api);
        onDisplayedRowCountChange?.(params.api.getDisplayedRowCount());
    }, [onApiReady, onDisplayedRowCountChange]);

    const onRowDataUpdated = useCallback((params) => {
        onDisplayedRowCountChange?.(params.api.getDisplayedRowCount());
    }, [onDisplayedRowCountChange]);

    const onFilterChanged = useCallback((params) => {
        onDisplayedRowCountChange?.(params.api.getDisplayedRowCount());
    }, [onDisplayedRowCountChange]);

    return (
        <div className="ag-theme-alpine-dark livestream-grid-host">
            <AgGridReact
                theme="legacy"
                animateRows={false}
                asyncTransactionWaitMillis={16}
                rowHeight={GRID_LAYOUT.rowHeight}
                headerHeight={GRID_LAYOUT.headerHeight}
                rowBuffer={5}
                columnBuffer={3}
                getRowId={getRowId}
                rowData={rowData}
                columnDefs={columnDefs}
                defaultColDef={defaultColDef}
                loading={loading}
                onGridReady={onGridReady}
                onRowDataUpdated={onRowDataUpdated}
                onFilterChanged={onFilterChanged}
            />
        </div>
    );
}

export default Grid;
