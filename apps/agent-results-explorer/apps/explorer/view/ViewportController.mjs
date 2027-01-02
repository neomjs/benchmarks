import ComponentController from '../../../node_modules/neo.mjs/src/controller/Component.mjs';
import PendingCell         from '../model/PendingCell.mjs';
import ResultRow           from '../model/ResultRow.mjs';
import RunDetail           from '../model/RunDetail.mjs';

const defaultSummaryCandidates = [
    '../../resources/data/summary.json',
    '../../../../agent-benchmarks/results/summary.json',
    './summary.json'
];

/**
 * @summary Controller for `Explorer.view.Viewport` coordinating `summary.json` loading, store filtering, and provenance selection.
 *
 * Resolves `summary.json` via `?data=<url>` / `?summary=<url>` or static fallback locations, populates
 * `ResultRows` and `PendingCells` stores, wires `Neo.data.Store` filters from the toolbar controls, and
 * updates `RunDetails` whenever a row is clicked or selected via keyboard navigation.
 *
 * @class Explorer.view.ViewportController
 * @extends Neo.controller.Component
 */
class ViewportController extends ComponentController {
    static config = {
        /**
         * @member {String} className='Explorer.view.ViewportController'
         * @protected
         */
        className: 'Explorer.view.ViewportController'
    }

    /**
     * @summary Applies a single filter property to `resultRows` and optionally `pendingCells`, keeping state synced.
     * @param {Object}      data            Filter update descriptor
     * @param {String}      data.property   Store filter property (`'task'`, `'family'`, or `'harness'`)
     * @param {String}      data.stateKey   StateProvider key (`'activeTask'`, `'activeFamily'`, or `'activeHarness'`)
     * @param {String|null} data.value      Selected value or null to clear
     * @param {Boolean}     data.syncPending True to apply the same filter to `pendingCells`
     * @protected
     */
    applyStoreFilter({property, stateKey, syncPending=false, value}) {
        let me           = this,
            normalized   = value || null,
            resultStore  = me.getStore('resultRows'),
            pendingStore = me.getStore('pendingCells'),
            provider     = me.getStateProvider(),
            filter;

        provider.setData(stateKey, normalized);

        filter = resultStore?.getFilter(property);

        if (filter) {
            filter.value = normalized
        }

        if (syncPending) {
            filter = pendingStore?.getFilter(property);

            if (filter) {
                filter.value = normalized
            }
        }

        me.syncStoreCounts();
        me.reconcileSelectedRow()
    }

    /**
     * @summary Builds sorted unique `{id, name}` option records for a `Neo.form.field.Select` control.
     * @param {String[]} values Raw field values collected across rows
     * @returns {Object[]}
     * @protected
     */
    buildSelectOptions(values) {
        let unique = [...new Set(values.filter(Boolean))].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);

        return unique.map(value => ({id: value, name: value}))
    }

    /**
     * @summary Fetches the first available `summary.json` payload, handling missing defaults cleanly as empty data.
     * @returns {Promise<void>}
     */
    async loadSummaryData() {
        let me            = this,
            {explicit, urls} = me.resolveSummaryUrls(),
            lastError     = null,
            payload       = null,
            response, url;

        for (url of urls) {
            try {
                response = await fetch(url, {cache: 'no-store'});

                if (response.ok) {
                    payload   = await response.json();
                    lastError = null;
                    break
                }

                if (explicit) {
                    lastError = `HTTP ${response.status} fetching ${url}`
                }
            } catch (error) {
                if (explicit) {
                    lastError = error?.message || String(error)
                }
            }
        }

        if (payload && typeof payload === 'object') {
            me.populateDataset(payload)
        } else if (lastError) {
            me.populateErrorState(lastError)
        } else {
            me.populateDataset({measuredThrough: null, pending: [], rows: [], schema: 1})
        }
    }

    /**
     * @summary Closes the per-run provenance detail panel and clears the grid row selection.
     */
    onCloseDetailPanel() {
        let me          = this,
            resultsGrid = me.getReference('results-grid');

        resultsGrid?.view?.selectionModel?.deselectAll?.();
        me.getStore('runDetails')?.clear();
        me.getStateProvider().setData({
            detailOpen   : false,
            hasRunDetails: false,
            selectedCell : null
        })
    }

    /**
     * @summary Initializes store listeners, grid selection hooks, and initial `summary.json` fetch after view setup.
     */
    onComponentConstructed() {
        super.onComponentConstructed();

        let me           = this,
            resultStore  = me.getStore('resultRows'),
            pendingStore = me.getStore('pendingCells'),
            resultsGrid  = me.getReference('results-grid');

        resultStore?.on({
            filter: me.syncStoreCounts,
            load  : me.syncStoreCounts,
            scope : me
        });

        pendingStore?.on({
            filter: me.syncStoreCounts,
            load  : me.syncStoreCounts,
            scope : me
        });

        resultsGrid?.view?.selectionModel?.on({
            selectionChange: me.onGridSelectionChange,
            scope          : me
        });

        me.loadSummaryData()
    }

    /**
     * @summary Handles model-family filter changes from `FilterToolbar`.
     * @param {Object} data Field change event payload
     */
    onFamilyFilterChange(data) {
        this.applyStoreFilter({
            property   : 'family',
            stateKey   : 'activeFamily',
            syncPending: true,
            value      : data?.value ?? null
        })
    }

    /**
     * @summary Syncs the provenance detail panel whenever keyboard or pointer row selection changes in `ResultsGrid`.
     * @param {Object}   data         Selection model `selectionChange` payload
     * @param {Object[]} data.records Currently selected records
     */
    onGridSelectionChange(data) {
        let record = data?.records?.[0] ?? null;

        if (record) {
            this.openCellDetail(record)
        } else {
            this.getStore('runDetails')?.clear();
            this.getStateProvider().setData({
                detailOpen   : false,
                hasRunDetails: false,
                selectedCell : null
            })
        }
    }

    /**
     * @summary Handles harness filter changes from `FilterToolbar`.
     * @param {Object} data Field change event payload
     */
    onHarnessFilterChange(data) {
        this.applyStoreFilter({
            property   : 'harness',
            stateKey   : 'activeHarness',
            syncPending: true,
            value      : data?.value ?? null
        })
    }

    /**
     * @summary Resets all active Task, Model Family, and Harness filters on both stores and toolbar fields.
     */
    onResetFilters() {
        let me            = this,
            taskField     = me.getReference('task-filter'),
            familyField   = me.getReference('family-filter'),
            harnessField  = me.getReference('harness-filter'),
            resultStore   = me.getStore('resultRows'),
            pendingStore  = me.getStore('pendingCells');

        taskField    && (taskField.value    = null);
        familyField  && (familyField.value  = null);
        harnessField && (harnessField.value = null);

        ['task', 'family', 'harness'].forEach(property => {
            let filter = resultStore?.getFilter(property);

            if (filter) {
                filter.value = null
            }
        });

        ['family', 'harness'].forEach(property => {
            let filter = pendingStore?.getFilter(property);

            if (filter) {
                filter.value = null
            }
        });

        me.getStateProvider().setData({
            activeFamily : null,
            activeHarness: null,
            activeTask   : null
        });

        me.syncStoreCounts()
    }

    /**
     * @summary Handles task filter changes from `FilterToolbar`.
     * @param {Object} data Field change event payload
     */
    onTaskFilterChange(data) {
        this.applyStoreFilter({
            property   : 'task',
            stateKey   : 'activeTask',
            syncPending: false,
            value      : data?.value ?? null
        })
    }

    /**
     * @summary Populates `RunDetails` store and state provider metadata for the selected benchmark cell.
     * @param {Neo.data.Record|Object} record Selected record from `Explorer.store.ResultRows`
     * @protected
     */
    openCellDetail(record) {
        let me              = this,
            rawRunDetails   = Array.isArray(record.runDetails) ? record.runDetails : [],
            normalizedRuns  = rawRunDetails.map((detail, index) => RunDetail.fromSummaryDetail(detail, index)),
            runDetailsStore = me.getStore('runDetails');

        if (runDetailsStore) {
            runDetailsStore.data = normalizedRuns
        }

        me.getStateProvider().setData({
            detailOpen   : true,
            hasRunDetails: normalizedRuns.length > 0,
            selectedCell : {
                arm       : record.arm,
                comparable: record.comparable,
                engine    : record.engine,
                failed    : record.failed,
                family    : record.family,
                harness   : record.harness,
                id        : record.id,
                model     : record.model,
                passed    : record.passed,
                runs      : record.runs,
                skills    : record.skills,
                task      : record.task
            }
        })
    }

    /**
     * @summary Populates stores, filter dropdown options, and empty-state copy from a parsed `summary.json` object.
     * @param {Object} summary Parsed summary export `{schema, measuredThrough, rows, pending}`
     * @protected
     */
    populateDataset(summary) {
        let me              = this,
            rawRows         = Array.isArray(summary.rows)    ? summary.rows    : [],
            rawPending      = Array.isArray(summary.pending) ? summary.pending : [],
            resultRecords   = rawRows.map((row, index) => ResultRow.fromSummaryRow(row, index)),
            pendingRecords  = rawPending.map((entry, index) => PendingCell.fromPendingEntry(entry, index)),
            resultStore     = me.getStore('resultRows'),
            pendingStore    = me.getStore('pendingCells'),
            taskField       = me.getReference('task-filter'),
            familyField     = me.getReference('family-filter'),
            harnessField    = me.getReference('harness-filter'),
            hasOnlyPending  = resultRecords.length === 0 && pendingRecords.length > 0,
            emptyTitle      = hasOnlyPending ? 'No completed benchmark runs yet' : 'No benchmark results yet',
            emptyDesc       = hasOnlyPending
                ? 'All declared models are currently pending measurement. Declared pending entries from pending.json are listed below.'
                : 'No completed runs or pending declarations were found in summary.json. Run npm run agent-benchmark:summary or open with ?data=<url>.';

        if (resultStore) {
            resultStore.data = resultRecords
        }

        if (pendingStore) {
            pendingStore.data = pendingRecords
        }

        if (taskField) {
            taskField.options = me.buildSelectOptions(resultRecords.map(row => row.task))
        }

        if (familyField) {
            familyField.options = me.buildSelectOptions([
                ...resultRecords.map(row => row.family),
                ...pendingRecords.map(entry => entry.family)
            ])
        }

        if (harnessField) {
            harnessField.options = me.buildSelectOptions([
                ...resultRecords.map(row => row.harness),
                ...pendingRecords.map(entry => entry.harness)
            ])
        }

        me.getStateProvider().setData({
            datasetLoaded      : true,
            detailOpen         : false,
            emptyDescription   : emptyDesc,
            emptyTitle         : emptyTitle,
            hasRunDetails      : false,
            loadError          : null,
            measuredThrough    : summary.measuredThrough || null,
            pendingTotalCount  : pendingRecords.length,
            pendingVisibleCount: pendingStore ? pendingStore.getCount() : pendingRecords.length,
            selectedCell       : null,
            totalRowCount      : resultRecords.length,
            visibleRowCount    : resultStore ? resultStore.getCount() : resultRecords.length
        })
    }

    /**
     * @summary Transitions the explorer into a clean error empty state when an explicit `?data=` URL fails.
     * @param {String} message Diagnostic failure message
     * @protected
     */
    populateErrorState(message) {
        let me = this;

        me.getStore('resultRows')?.clear();
        me.getStore('pendingCells')?.clear();
        me.getStore('runDetails')?.clear();

        me.getStateProvider().setData({
            datasetLoaded      : true,
            detailOpen         : false,
            emptyDescription   : `Could not load benchmark summary (${message}). Verify the ?data= URL or regenerate summary.json.`,
            emptyTitle         : 'Unable to load summary.json',
            hasRunDetails      : false,
            loadError          : message,
            measuredThrough    : null,
            pendingTotalCount  : 0,
            pendingVisibleCount: 0,
            selectedCell       : null,
            totalRowCount      : 0,
            visibleRowCount    : 0
        })
    }

    /**
     * @summary Closes the detail panel if filtering hides the currently selected benchmark row.
     * @protected
     */
    reconcileSelectedRow() {
        let me           = this,
            provider     = me.getStateProvider(),
            selectedCell = provider.getData('selectedCell'),
            resultStore  = me.getStore('resultRows');

        if (selectedCell && resultStore && !resultStore.get(selectedCell.id)) {
            me.onCloseDetailPanel()
        }
    }

    /**
     * @summary Resolves candidate `summary.json` URLs from page query parameters or default static paths.
     * @returns {{explicit: Boolean, urls: String[]}}
     * @protected
     */
    resolveSummaryUrls() {
        let pageUrl   = Neo.config.url,
            baseHref  = pageUrl?.base || pageUrl?.href || globalThis.location?.href,
            params    = new URLSearchParams(pageUrl?.search || ''),
            paramPath = params.get('data') || params.get('summary'),
            resolve   = candidate => baseHref ? new URL(candidate, baseHref).href : candidate;

        if (paramPath) {
            return {
                explicit: true,
                urls    : [resolve(paramPath)]
            }
        }

        return {
            explicit: false,
            urls    : defaultSummaryCandidates.map(resolve)
        }
    }

    /**
     * @summary Synchronizes filtered row and pending counts from live stores into `ViewportStateProvider`.
     * @protected
     */
    syncStoreCounts() {
        let me           = this,
            resultStore  = me.getStore('resultRows'),
            pendingStore = me.getStore('pendingCells');

        me.getStateProvider().setData({
            pendingVisibleCount: pendingStore ? pendingStore.getCount() : 0,
            visibleRowCount    : resultStore  ? resultStore.getCount()  : 0
        })
    }
}

export default Neo.setupClass(ViewportController);
