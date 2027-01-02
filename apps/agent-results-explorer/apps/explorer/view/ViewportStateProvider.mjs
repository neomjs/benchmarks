import PendingCells  from '../store/PendingCells.mjs';
import ResultRows    from '../store/ResultRows.mjs';
import RunDetails    from '../store/RunDetails.mjs';
import StateProvider from '../../../node_modules/neo.mjs/src/state/Provider.mjs';

/**
 * @summary Root reactive state provider owning summary metadata, active filters, selection state, and stores.
 *
 * Exposes declarative formulas for header summaries, empty-state switching, pending panel visibility,
 * and selected-cell provenance headings so child views bind directly without manual prop threading.
 *
 * @class Explorer.view.ViewportStateProvider
 * @extends Neo.state.Provider
 */
class ViewportStateProvider extends StateProvider {
    static config = {
        /**
         * @member {String} className='Explorer.view.ViewportStateProvider'
         * @protected
         */
        className: 'Explorer.view.ViewportStateProvider',
        /**
         * @member {Object} data
         */
        data: {
            /**
             * Currently selected model family filter value, or null for all families.
             * @member {String|null} data.activeFamily=null
             */
            activeFamily: null,
            /**
             * Currently selected harness filter value, or null for all harnesses.
             * @member {String|null} data.activeHarness=null
             */
            activeHarness: null,
            /**
             * Currently selected task filter value, or null for all tasks.
             * @member {String|null} data.activeTask=null
             */
            activeTask: null,
            /**
             * True once the initial `summary.json` fetch attempt has settled.
             * @member {Boolean} data.datasetLoaded=false
             */
            datasetLoaded: false,
            /**
             * True while the per-run provenance detail panel is open.
             * @member {Boolean} data.detailOpen=false
             */
            detailOpen: false,
            /**
             * Secondary guidance displayed inside the dataset empty state.
             * @member {String} data.emptyDescription
             */
            emptyDescription: 'Run npm run agent-benchmark:summary to generate agent-benchmarks/results/summary.json, or open this page with ?data=<url>.',
            /**
             * Primary heading displayed inside the dataset empty state.
             * @member {String} data.emptyTitle='No benchmark results yet'
             */
            emptyTitle: 'No benchmark results yet',
            /**
             * True when the selected cell carries one or more per-run provenance entries in `runDetails`.
             * @member {Boolean} data.hasRunDetails=false
             */
            hasRunDetails: false,
            /**
             * Non-null error summary when an explicit `?data=` export fails to load or parse.
             * @member {String|null} data.loadError=null
             */
            loadError: null,
            /**
             * ISO-8601 `measuredThrough` timestamp from `summary.json`, or null when unmeasured.
             * @member {String|null} data.measuredThrough=null
             */
            measuredThrough: null,
            /**
             * Total declared pending entries in `summary.json`.
             * @member {Number} data.pendingTotalCount=0
             */
            pendingTotalCount: 0,
            /**
             * Currently visible pending entries after active filters.
             * @member {Number} data.pendingVisibleCount=0
             */
            pendingVisibleCount: 0,
            /**
             * Plain snapshot of the currently selected result cell for the provenance detail panel.
             * @member {Object|null} data.selectedCell=null
             */
            selectedCell: null,
            /**
             * Total folded benchmark cells loaded from `summary.json`.
             * @member {Number} data.totalRowCount=0
             */
            totalRowCount: 0,
            /**
             * Currently visible folded benchmark cells after `Neo.data.Store` filters.
             * @member {Number} data.visibleRowCount=0
             */
            visibleRowCount: 0
        },
        /**
         * @member {Object} formulas
         */
        formulas: {
            detailCellSummary: data => {
                let cell = data.selectedCell;

                if (!cell) {
                    return ''
                }

                return [
                    `Task: ${cell.task}`,
                    `Harness: ${cell.harness}`,
                    `Model: ${cell.model}`,
                    `Engine: ${cell.engine}`,
                    `Skills: ${cell.skills}`,
                    `Runs: ${cell.passed}/${cell.runs} passed (${cell.failed} failed)`,
                    cell.comparable ? 'Comparable' : 'Not comparable'
                ].join('  |  ')
            },
            detailComparableState: data => {
                let cell = data.selectedCell;

                if (!cell) {
                    return 'neutral'
                }

                if (cell.comparable === false) {
                    return 'alert'
                }

                return cell.failed > 0 ? 'error' : 'success'
            },
            detailComparableText: data => {
                let cell = data.selectedCell;

                if (!cell) {
                    return ''
                }

                if (cell.comparable === false) {
                    return 'Not comparable'
                }

                return cell.failed > 0 ? `${cell.failed} failed` : 'Comparable'
            },
            detailHeading: data => {
                let cell = data.selectedCell;

                return cell ? `${cell.arm} \u00b7 ${cell.model}` : 'Run Provenance'
            },
            hasActiveFilters: data => Boolean(data.activeTask || data.activeFamily || data.activeHarness),
            headerMetaText  : data => {
                if (!data.datasetLoaded) {
                    return 'Loading summary.json\u2026'
                }

                if (data.loadError) {
                    return `Error loading summary: ${data.loadError}`
                }

                let through = data.measuredThrough ? `Measured through ${data.measuredThrough}` : 'Not yet measured';

                return `${through} \u00b7 ${data.visibleRowCount}/${data.totalRowCount} cells \u00b7 ${data.pendingVisibleCount}/${data.pendingTotalCount} pending`
            },
            pendingHeaderText: data => `Declared Pending Models (${data.pendingVisibleCount})`,
            showDatasetEmpty : data => data.datasetLoaded && data.totalRowCount === 0,
            showFilterEmpty  : data => data.datasetLoaded && data.totalRowCount > 0 && data.visibleRowCount === 0,
            showPendingPanel : data => data.datasetLoaded && data.pendingVisibleCount > 0,
            showResultsGrid  : data => data.datasetLoaded && data.visibleRowCount > 0,
            statusBadgeState : data => {
                if (data.loadError) {
                    return 'error'
                }

                if (!data.datasetLoaded || data.totalRowCount === 0) {
                    return 'neutral'
                }

                return 'info'
            },
            statusBadgeText: data => {
                if (!data.datasetLoaded) {
                    return 'Loading'
                }

                if (data.loadError) {
                    return 'Load error'
                }

                if (data.totalRowCount === 0) {
                    return data.pendingTotalCount > 0 ? 'All pending' : 'No results'
                }

                return `${data.visibleRowCount} cell${data.visibleRowCount === 1 ? '' : 's'}`
            }
        },
        /**
         * @member {Object} stores
         */
        stores: {
            pendingCells: {
                module: PendingCells
            },
            resultRows: {
                module: ResultRows
            },
            runDetails: {
                module: RunDetails
            }
        }
    }
}

export default Neo.setupClass(ViewportStateProvider);
