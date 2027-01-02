import {useCallback, useMemo, useState} from 'react';
import {DATASET_CONTRACT, generateDataset} from '../../../shared/canvasGrid/dataset.mjs';
import DataGrid from './DataGrid.jsx';
import SceneCanvas from './SceneCanvas.jsx';

export default function App() {
    const rowData = useMemo(() => generateDataset(DATASET_CONTRACT.rowCount), []);
    const [firstnameFilter, setFirstnameFilter]     = useState('');
    const [displayedRowCount, setDisplayedRowCount] = useState(DATASET_CONTRACT.rowCount);

    const handleFilterInput = useCallback(event => {
        setFirstnameFilter(event.target.value);
    }, []);

    const handleClearFilter = useCallback(() => {
        setFirstnameFilter('');
    }, []);

    const handleDisplayedRowCountChange = useCallback(count => {
        setDisplayedRowCount(count);
    }, []);

    return (
        <div className="cg-shell">
            <header className="cg-toolbar">
                <span className="cg-title">React main-thread Canvas + AG Grid</span>
                <label className="cg-filter-label">
                    <span>Firstname</span>
                    <input
                        className="cg-filter-input"
                        data-testid="firstname-filter"
                        type="text"
                        value={firstnameFilter}
                        onChange={handleFilterInput}
                        placeholder="Filter firstname..."
                    />
                </label>
                <button
                    className="cg-clear-button"
                    data-testid="clear-filter"
                    type="button"
                    onClick={handleClearFilter}
                >
                    Clear
                </button>
                <span className="cg-row-count" data-testid="row-count">
                    Rows: {displayedRowCount.toLocaleString('en-US')}
                </span>
            </header>
            <main className="cg-split">
                <SceneCanvas />
                <DataGrid
                    rowData={rowData}
                    firstnameFilter={firstnameFilter}
                    onDisplayedRowCountChange={handleDisplayedRowCountChange}
                />
            </main>
        </div>
    );
}
