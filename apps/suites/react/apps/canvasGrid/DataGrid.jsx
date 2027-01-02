import {AllCommunityModule, ModuleRegistry} from 'ag-grid-community';
import {AgGridReact} from 'ag-grid-react';
import {memo, useCallback, useEffect, useMemo, useRef} from 'react';
import 'ag-grid-community/styles/ag-grid.css';
import 'ag-grid-community/styles/ag-theme-alpine.css';
import {COLUMNS, DATASET_CONTRACT} from '../../../shared/canvasGrid/dataset.mjs';

ModuleRegistry.registerModules([AllCommunityModule]);

const DEFAULT_COL_DEF = {
    resizable: false,
    sortable : true
};

const DataGrid = memo(function DataGrid({rowData, firstnameFilter, onDisplayedRowCountChange}) {
    const gridRef = useRef(null);

    const columnDefs = useMemo(() => COLUMNS.map(col => ({
        field                     : col.field,
        headerName                : col.headerName,
        width                     : col.width,
        filter                    : col.field === 'firstname',
        suppressHeaderFilterButton: col.field === 'firstname'
    })), []);

    const getRowId = useCallback(params => String(params.data.id), []);

    const handleGridReady = useCallback(params => {
        onDisplayedRowCountChange(params.api.getDisplayedRowCount());
    }, [onDisplayedRowCountChange]);

    const handleRowDataUpdated = useCallback(params => {
        onDisplayedRowCountChange(params.api.getDisplayedRowCount());
    }, [onDisplayedRowCountChange]);

    const handleFilterChanged = useCallback(params => {
        onDisplayedRowCountChange(params.api.getDisplayedRowCount());
    }, [onDisplayedRowCountChange]);

    useEffect(() => {
        const api = gridRef.current?.api;
        if (!api) return;

        const filterModel = firstnameFilter
            ? {
                firstname: {
                    filterType: 'text',
                    type      : 'contains',
                    filter    : firstnameFilter
                }
            }
            : null;

        api.setFilterModel(filterModel);
        onDisplayedRowCountChange(api.getDisplayedRowCount());
    }, [firstnameFilter, onDisplayedRowCountChange]);

    return (
        <div className="cg-grid-pane ag-theme-alpine-dark">
            <AgGridReact
                ref={gridRef}
                theme="legacy"
                animateRows={false}
                headerHeight={DATASET_CONTRACT.headerHeight}
                rowHeight={DATASET_CONTRACT.rowHeight}
                rowBuffer={5}
                columnBuffer={3}
                rowData={rowData}
                columnDefs={columnDefs}
                defaultColDef={DEFAULT_COL_DEF}
                getRowId={getRowId}
                onGridReady={handleGridReady}
                onRowDataUpdated={handleRowDataUpdated}
                onFilterChanged={handleFilterChanged}
            />
        </div>
    );
});

export default DataGrid;
