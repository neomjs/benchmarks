import assert          from 'node:assert/strict';
import fs              from 'node:fs';
import os              from 'node:os';
import path            from 'node:path';
import {describe, it}  from 'node:test';
import {fileURLToPath} from 'node:url';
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
} from '../../apps/suites/shared/multiWindow/dataset.mjs';
import {discoverSuiteInputs} from '../../apps/suites/react/vite.config.mjs';
import {
    collectFrameworkVersions,
    collectHostMetadata,
    formatReceiptMarkdown,
    writeReceipt
} from '../utils/receipt-writer.mjs';
import {pairedComparisonSummary} from '../utils/stats.mjs';
import {
    DEFAULT_MULTI_WINDOW_OUTPUT_REL_DIR,
    MULTI_WINDOW_PUBLICATION_POLICY,
    buildMultiWindowReceipt,
    checkMultiWindowQuietHost,
    resolveMultiWindowRunConfig
} from './multi-window-receipt.mjs';

/**
 * @module tests/suites/multi-window.contract.test
 * @summary Fast Node native contract tests verifying the shared deterministic dataset, locked layout parity,
 * shared-floor Neo/React workspace wiring, absence of standalone duplicate workspaces/committed busy-night reports,
 * and strict publication-policy gating across both JSON and Markdown receipts.
 */

const __filename = fileURLToPath(import.meta.url);
const repoRoot   = path.resolve(path.dirname(__filename), '../..');

/**
 * @summary Builds synthetic complete paired metrics for testing receipt publication eligibility.
 * @param {Number} pairs
 * @returns {Object[]}
 */
function buildSyntheticMetrics(pairs) {
    const pairSamples = Array.from({length: pairs}, () => ({neo: 10, react: 15}));
    return [
        pairedComparisonSummary(pairSamples, {
            label        : 'Single-row edit sync latency (DOM valid)',
            unit         : 'ms',
            lowerIsBetter: true,
            plannedPairs : pairs
        }),
        pairedComparisonSummary(Array.from({length: pairs}, () => ({neo: 22, react: 20})), {
            label        : 'Bulk 1,000-row sync latency (DOM valid)',
            unit         : 'ms',
            lowerIsBetter: true,
            plannedPairs : pairs
        })
    ];
}

/**
 * @summary Builds a synthetic receipt via `resolveMultiWindowRunConfig`, `checkMultiWindowQuietHost`, and `buildMultiWindowReceipt`.
 * @param {Object} options
 * @returns {{receipt: Object, markdown: String, quietCheck: Object, runConfig: Object}}
 */
function evaluatePolicyScenario({
    env         = {},
    loadBefore  = [1.0, 1.0, 1.0],
    loadAfter   = [1.0, 1.0, 1.0],
    parity      = {neoRowHeightPx: 32, reactRowHeightPx: 32, neoVisibleRows: 22, reactVisibleRows: 22}
} = {}) {
    const runConfig  = resolveMultiWindowRunConfig(env, {repoRoot});
    const quietCheck = checkMultiWindowQuietHost({runConfig, loadavg: loadBefore});
    const versions   = collectFrameworkVersions();
    const host       = collectHostMetadata({
        commit    : '0123456789abcdef0123456789abcdef01234567',
        browser   : 'Chromium Headless Shell 145.0.0.0',
        loadBefore,
        loadAfter,
        cwd       : repoRoot
    });
    const receipt = buildMultiWindowReceipt({
        pairs     : runConfig.pairs,
        warmup    : runConfig.warmup,
        parity,
        metrics   : buildSyntheticMetrics(runConfig.pairs),
        host,
        quietCheck,
        versions
    });
    const markdown = formatReceiptMarkdown(receipt);
    return {receipt, markdown, quietCheck, runConfig};
}

describe('multi-window shared dataset and layout contract', () => {
    it('generates deterministic 50,000-row ledger with stable anchors, edits, summary oracle, and 32px row parity', () => {
        assert.equal(defaultRowCount, 50000);
        assert.equal(defaultSeed, 55001);
        assert.equal(bulkBatchSize, 1000);
        assert.equal(GRID_LAYOUT.rowHeight, 32);
        assert.equal(GRID_LAYOUT.headerHeight, 36);
        assert.equal(GRID_LAYOUT.toolbarHeight, 48);
        assert.equal(COLUMNS.length, 10);

        const rowsA = generateDataset(25, defaultSeed);
        const rowsB = generateDataset(25, defaultSeed);
        assert.deepEqual(rowsA, rowsB);
        assert.equal(rowsA[0].code, 'ORD-00001');
        assert.equal(rowsA[0].region, 'EMEA');
        assert.equal(rowsA[1].code, 'ORD-00002');
        assert.equal(rowsA[1].notional, 10000000);
        assert.equal(rowsA[2].code, 'ORD-00003');
        assert.equal(rowsA[2].region, 'EMEA');

        const singlePatch = createSingleRowEdit(1);
        assert.equal(singlePatch.id, 1);
        assert.equal(singlePatch.revision, 1);

        const bulkPatches = createBulkBatchEdits(bulkBatchSize, 1, 1);
        assert.equal(bulkPatches.length, bulkBatchSize);
        assert.ok(bulkPatches[1].notional > bulkPatches[2].notional);

        const initialSummary = computeSummary(rowsA, 'ALL');
        const emeaSummary    = computeSummary(rowsA, 'EMEA');
        assert.equal(initialSummary.rowCount, 25);
        assert.equal(initialSummary.revisedCount, 0);
        assert.ok(emeaSummary.rowCount >= 2 && emeaSummary.rowCount <= 25);
    });
});

describe('multi-window shared-floor workspace wiring', () => {
    it('stands cleanly on apps/suites with zero duplicate standalone workspace or committed busy-night reports', () => {
        assert.equal(fs.existsSync(path.join(repoRoot, 'apps/multiWindow')), false);
        assert.equal(fs.existsSync(path.join(repoRoot, 'reports/MULTI_WINDOW_REPORT.md')), false);
        assert.equal(fs.existsSync(path.join(repoRoot, 'reports/multi-window-sync.json')), false);
        assert.equal(fs.existsSync(path.join(repoRoot, 'tests/multiWindow.spec.mjs')), false);

        const myApps = JSON.parse(
            fs.readFileSync(path.join(repoRoot, 'apps/suites/neo/buildScripts/myApps.json'), 'utf8')
        );
        assert.ok(myApps.apps.includes('MultiWindow'), 'myApps.json must register MultiWindow');

        const masterConfig = JSON.parse(
            fs.readFileSync(path.join(repoRoot, 'apps/suites/neo/apps/multiwindow/neo-config.json'), 'utf8')
        );
        const detailConfig = JSON.parse(
            fs.readFileSync(path.join(repoRoot, 'apps/suites/neo/apps/multiwindow/childapps/detail/neo-config.json'), 'utf8')
        );
        assert.equal(masterConfig.useSharedWorkers, true);
        assert.equal(detailConfig.useSharedWorkers, true);

        const reactInputs = discoverSuiteInputs(path.join(repoRoot, 'apps/suites/react'));
        assert.ok(reactInputs.multiWindow, 'React shared Vite config must auto-discover multiWindow');

        const reactAppSrc = fs.readFileSync(
            path.join(repoRoot, 'apps/suites/react/apps/multiWindow/App.jsx'),
            'utf8'
        );
        const rowHeightMatches    = reactAppSrc.match(/rowHeight=\{GRID_LAYOUT\.rowHeight\}/g) || [];
        const headerHeightMatches = reactAppSrc.match(/headerHeight=\{GRID_LAYOUT\.headerHeight\}/g) || [];
        assert.equal(rowHeightMatches.length, 2, 'Both Master and Detail AG Grid instances must set explicit rowHeight');
        assert.equal(headerHeightMatches.length, 2, 'Both Master and Detail AG Grid instances must set explicit headerHeight');
    });

    it('defaults output directory inside gitignored test-results/ rather than committed reports/', () => {
        const cfg = resolveMultiWindowRunConfig({}, {repoRoot});
        assert.equal(cfg.outputDir, path.join(repoRoot, DEFAULT_MULTI_WINDOW_OUTPUT_REL_DIR));
        assert.ok(cfg.outputDir.includes(`${path.sep}test-results${path.sep}`));
    });
});

describe('multi-window receipt publication policy', () => {
    it('qualifies a quiet, warmed 5-pair run at load 1 and at the load ceiling (4)', () => {
        const lowLoad = evaluatePolicyScenario({loadBefore: [1.0, 1.0, 1.0], loadAfter: [1.2, 1.1, 1.0]});
        assert.equal(lowLoad.receipt.publishable, true);
        assert.deepEqual(lowLoad.receipt.floorFailures, []);
        assert.ok(!lowLoad.markdown.includes('NON-PUBLISHABLE'));
        assert.ok(lowLoad.markdown.includes('**Publishable:** yes'));

        const ceiling = evaluatePolicyScenario({loadBefore: [4.0, 3.8, 3.5], loadAfter: [4.0, 3.9, 3.6]});
        assert.equal(ceiling.receipt.publishable, true);
        assert.deepEqual(ceiling.receipt.floorFailures, []);
    });

    it('withholds publication in both JSON and Markdown for 1-pair, disabled warm-up, raised load limit, and parity mismatch', () => {
        const onePair = evaluatePolicyScenario({env: {MULTI_WINDOW_PAIRS: '1'}});
        assert.equal(onePair.receipt.publishable, false);
        assert.ok(onePair.receipt.floorFailures.some(m => m.includes('publication minimum')));
        assert.ok(onePair.markdown.includes('NON-PUBLISHABLE'));

        const noWarmup = evaluatePolicyScenario({env: {MULTI_WINDOW_WARMUP: '0'}});
        assert.equal(noWarmup.receipt.publishable, false);
        assert.ok(noWarmup.receipt.floorFailures.some(m => m.includes('warm-up disabled')));
        assert.ok(noWarmup.markdown.includes('NON-PUBLISHABLE'));

        const raisedPreLoad = evaluatePolicyScenario({
            env       : {MULTI_WINDOW_MAX_LOAD: '10'},
            loadBefore: [8.0, 7.5, 7.0],
            loadAfter : [1.0, 1.0, 1.0]
        });
        assert.equal(raisedPreLoad.receipt.publishable, false);
        assert.ok(raisedPreLoad.receipt.floorFailures.some(m => m.includes('publication maxLoad=4')));
        assert.ok(raisedPreLoad.markdown.includes('NON-PUBLISHABLE'));

        const raisedPostLoad = evaluatePolicyScenario({
            env       : {MULTI_WINDOW_MAX_LOAD: '10'},
            loadBefore: [1.0, 1.0, 1.0],
            loadAfter : [8.0, 7.5, 7.0]
        });
        assert.equal(raisedPostLoad.receipt.publishable, false);
        assert.ok(raisedPostLoad.receipt.floorFailures.some(m => m.includes('publication maxLoad=4')));
        assert.ok(raisedPostLoad.markdown.includes('NON-PUBLISHABLE'));

        const badRowHeight = evaluatePolicyScenario({
            parity: {neoRowHeightPx: 32, reactRowHeightPx: 42, neoVisibleRows: 22, reactVisibleRows: 17}
        });
        assert.equal(badRowHeight.receipt.publishable, false);
        assert.ok(badRowHeight.receipt.floorFailures.some(m => m.includes('row height mismatch')));
        assert.ok(badRowHeight.markdown.includes('NON-PUBLISHABLE'));
    });

    it('preserves stricter caller host limits and writes both JSON and Markdown receipts cleanly', () => {
        const strictCfg = resolveMultiWindowRunConfig({MULTI_WINDOW_MAX_LOAD: '2'}, {repoRoot});
        assert.throws(
            () => checkMultiWindowQuietHost({runConfig: strictCfg, loadavg: [3.0, 2.5, 2.0]}),
            /Refusing publishable benchmark run/
        );

        const strictBusyAllowed = evaluatePolicyScenario({
            env       : {MULTI_WINDOW_MAX_LOAD: '2', MULTI_WINDOW_ALLOW_BUSY_HOST: '1'},
            loadBefore: [3.0, 2.5, 2.0],
            loadAfter : [1.0, 1.0, 1.0]
        });
        assert.equal(strictBusyAllowed.receipt.publishable, false);
        assert.equal(strictBusyAllowed.receipt.publicationPolicy.maxLoad, MULTI_WINDOW_PUBLICATION_POLICY.maxLoad);

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mw-receipt-test-'));
        try {
            const written = writeReceipt(tmpDir, strictBusyAllowed.receipt, {basename: 'multi-window-receipt'});
            assert.equal(fs.existsSync(written.jsonPath), true);
            assert.equal(fs.existsSync(written.mdPath), true);
            const md = fs.readFileSync(written.mdPath, 'utf8');
            assert.ok(md.includes('NON-PUBLISHABLE'));
            assert.ok(md.includes('## Losses & Regressions'));
        } finally {
            fs.rmSync(tmpDir, {recursive: true, force: true});
        }
    });
});
