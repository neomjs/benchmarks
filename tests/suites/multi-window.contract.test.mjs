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
import {
    DEFAULT_MULTI_WINDOW_OUTPUT_REL_DIR,
    MULTI_WINDOW_PRIMARY_METRIC_SPECS,
    MULTI_WINDOW_PUBLICATION_POLICY,
    MULTI_WINDOW_SECONDARY_METRIC_SPECS,
    MULTI_WINDOW_WINDOW_ARRANGEMENTS,
    buildMultiWindowMetrics,
    buildMultiWindowReceipt,
    buildMultiWindowSecondaryMetrics,
    checkMultiWindowQuietHost,
    resolveMultiWindowRunConfig
} from './multi-window-receipt.mjs';

/**
 * @module tests/suites/multi-window.contract.test
 * @summary Fast Node native contract tests verifying the shared deterministic dataset, locked layout constants,
 * shared-floor Neo/React workspace wiring, single-row-per-question metric structure across both window arrangements,
 * and `buildReceipt` publication-policy gating across JSON and Markdown receipts.
 */

const __filename = fileURLToPath(import.meta.url);
const repoRoot   = path.resolve(path.dirname(__filename), '../..');

/**
 * @summary Creates a synthetic single-arm execution record matching the shape emitted by `multi-window.spec.mjs`.
 * @param {Object} options
 * @param {Number} options.singlePaint
 * @param {Number} options.bulkPaint
 * @param {Number} options.filterPaint
 * @param {Number} options.sortPaint
 * @param {Number} options.settledHeapMiB
 * @returns {Object}
 */
function createSyntheticArmRun({singlePaint, bulkPaint, filterPaint, sortPaint, settledHeapMiB}) {
    const mkScenario = paint => ({
        combinedLongTaskBlockingMs: {mean: 0},
        paintLatencyMs            : {median: paint},
        syncLatencyMs             : {median: Math.max(0, paint - 2)},
        window1MaxRafDeltaMs      : {median: 16.7},
        window2MaxRafDeltaMs      : {median: 16.7}
    });

    return {
        heap: {
            initialUnforced     : {deduplicatedUsedMiB: settledHeapMiB + 8},
            postWorkloadSettled : {deduplicatedUsedMiB: settledHeapMiB},
            postWorkloadUnforced: {deduplicatedUsedMiB: settledHeapMiB + 12}
        },
        scenarios: {
            bulkBatch1000: mkScenario(bulkPaint),
            filterRegion : mkScenario(filterPaint),
            singleRowEdit: mkScenario(singlePaint),
            sortNotional : mkScenario(sortPaint)
        }
    };
}

/**
 * @summary Builds synthetic two-arrangement pair data covering both Neo wins and React wins.
 * @param {Number} pairs
 * @returns {Object[]}
 */
function buildSyntheticPairData(pairs) {
    return Array.from({length: pairs}, (_, idx) => ({
        pair        : idx + 1,
        arrangements: {
            popup: {
                neo  : createSyntheticArmRun({singlePaint: 14, bulkPaint: 24, filterPaint: 22, sortPaint: 35, settledHeapMiB: 30}),
                react: createSyntheticArmRun({singlePaint: 18, bulkPaint: 42, filterPaint: 60, sortPaint: 95, settledHeapMiB: 72})
            },
            independent: {
                neo  : createSyntheticArmRun({singlePaint: 15, bulkPaint: 25, filterPaint: 23, sortPaint: 36, settledHeapMiB: 34}),
                react: createSyntheticArmRun({singlePaint: 12, bulkPaint: 30, filterPaint: 40, sortPaint: 62, settledHeapMiB: 76})
            }
        }
    }));
}

/**
 * @summary Builds a synthetic receipt via `resolveMultiWindowRunConfig`, `checkMultiWindowQuietHost`,
 * `buildMultiWindowMetrics`, and `buildMultiWindowReceipt`.
 * @param {Object} [options]
 * @returns {{receipt: Object, markdown: String, quietCheck: Object, runConfig: Object}}
 */
function evaluatePolicyScenario({
    env        = {},
    loadBefore = [1.0, 1.0, 1.0],
    loadAfter  = [1.0, 1.0, 1.0],
    parity     = {neoRowHeightPx: 32, reactRowHeightPx: 32, neoVisibleRows: 22, reactVisibleRows: 22}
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
    const pairData   = buildSyntheticPairData(runConfig.pairs);
    const metrics    = buildMultiWindowMetrics(pairData, runConfig.pairs);
    const receipt    = buildMultiWindowReceipt({
        pairs     : runConfig.pairs,
        warmup    : runConfig.warmup,
        parity,
        metrics,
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
    it('registers Neo MultiWindow and auto-discovers React multiWindow on apps/suites', () => {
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
    });

    it('defaults output directory inside gitignored test-results/ rather than committed reports/', () => {
        const cfg = resolveMultiWindowRunConfig({}, {repoRoot});
        assert.equal(cfg.outputDir, path.join(repoRoot, DEFAULT_MULTI_WINDOW_OUTPUT_REL_DIR));
        assert.ok(cfg.outputDir.includes(`${path.sep}test-results${path.sep}`));
    });
});

describe('multi-window single-row-per-question metric structure', () => {
    it('counts each distinct question once per arrangement (5 questions x 2 arrangements = 10 rows) using post-paint latency', () => {
        assert.deepEqual([...MULTI_WINDOW_WINDOW_ARRANGEMENTS], ['popup', 'independent']);
        assert.equal(MULTI_WINDOW_PRIMARY_METRIC_SPECS.length, 10);

        for (const arrangement of MULTI_WINDOW_WINDOW_ARRANGEMENTS) {
            const specsForArrangement = MULTI_WINDOW_PRIMARY_METRIC_SPECS.filter(s => s.arrangement === arrangement);
            assert.equal(specsForArrangement.length, 5);
            assert.deepEqual(
                specsForArrangement.map(s => s.question),
                ['single-row-edit', 'bulk-batch-1000', 'filter-region', 'sort-notional', 'settled-js-heap']
            );

            // Every action row uses unified post-paint timing; heap appears once as settled post-GC
            const latencySpecs = specsForArrangement.filter(s => s.unit === 'ms');
            const heapSpecs    = specsForArrangement.filter(s => s.unit === 'MiB');
            assert.equal(latencySpecs.length, 4);
            assert.equal(heapSpecs.length, 1);
            for (const spec of latencySpecs) {
                assert.match(spec.label, /post-paint latency/);
            }
        }

        // Labels are globally distinct across all primary metrics
        const uniqueLabels = new Set(MULTI_WINDOW_PRIMARY_METRIC_SPECS.map(s => s.label));
        assert.equal(uniqueLabels.size, MULTI_WINDOW_PRIMARY_METRIC_SPECS.length);

        const pairData         = buildSyntheticPairData(5);
        const primaryMetrics   = buildMultiWindowMetrics(pairData, 5);
        const secondaryMetrics = buildMultiWindowSecondaryMetrics(pairData, 5);

        assert.equal(primaryMetrics.length, 10);
        assert.ok(primaryMetrics.every(m => m.complete === true && m.completePairs === 5));
        assert.equal(secondaryMetrics.length, MULTI_WINDOW_SECONDARY_METRIC_SPECS.length);
        assert.ok(secondaryMetrics.every(m => m.complete === true));
    });
});

describe('multi-window receipt publication policy (delegated to buildReceipt)', () => {
    it('qualifies a quiet, warmed 5-pair run at load 1 and at the load ceiling (4)', () => {
        const lowLoad = evaluatePolicyScenario({loadBefore: [1.0, 1.0, 1.0], loadAfter: [1.2, 1.1, 1.0]});
        assert.equal(lowLoad.receipt.publishable, true);
        assert.deepEqual(lowLoad.receipt.floorFailures, []);
        assert.deepEqual(lowLoad.receipt.publicationPolicy, MULTI_WINDOW_PUBLICATION_POLICY);
        assert.equal(lowLoad.receipt.metrics.length, 10);
        assert.ok(!lowLoad.markdown.includes('NON-PUBLISHABLE'));
        assert.ok(lowLoad.markdown.includes('**Publishable:** yes'));
        assert.match(lowLoad.markdown, /- \*\*Publication policy:\*\* minPairs=5, requireWarmup=true, maxLoad=4/);

        const ceiling = evaluatePolicyScenario({loadBefore: [4.0, 3.8, 3.5], loadAfter: [4.0, 3.9, 3.6]});
        assert.equal(ceiling.receipt.publishable, true);
        assert.deepEqual(ceiling.receipt.floorFailures, []);
    });

    it('withholds publication in both JSON and Markdown for 1-pair, disabled warm-up, raised load limit, and parity mismatch', () => {
        const onePair = evaluatePolicyScenario({env: {MULTI_WINDOW_PAIRS: '1'}});
        assert.equal(onePair.receipt.publishable, false);
        assert.ok(onePair.receipt.floorFailures.some(m => /pairs=1 < minPairs=5/.test(m)));
        assert.ok(onePair.markdown.includes('NON-PUBLISHABLE'));

        const noWarmup = evaluatePolicyScenario({env: {MULTI_WINDOW_WARMUP: '0'}});
        assert.equal(noWarmup.receipt.publishable, false);
        assert.ok(noWarmup.receipt.floorFailures.some(m => /warm-up disabled/i.test(m)));
        assert.ok(noWarmup.markdown.includes('NON-PUBLISHABLE'));

        const raisedPreLoad = evaluatePolicyScenario({
            env       : {MULTI_WINDOW_MAX_LOAD: '10'},
            loadBefore: [8.0, 7.5, 7.0],
            loadAfter : [1.0, 1.0, 1.0]
        });
        assert.equal(raisedPreLoad.receipt.publishable, false);
        assert.ok(raisedPreLoad.receipt.floorFailures.some(m => /publication maxLoad=4 \(requested maxLoad=10\)/.test(m)));
        assert.ok(raisedPreLoad.markdown.includes('NON-PUBLISHABLE'));

        const raisedPostLoad = evaluatePolicyScenario({
            env       : {MULTI_WINDOW_MAX_LOAD: '10'},
            loadBefore: [1.0, 1.0, 1.0],
            loadAfter : [8.0, 7.5, 7.0]
        });
        assert.equal(raisedPostLoad.receipt.publishable, false);
        assert.ok(raisedPostLoad.receipt.floorFailures.some(m => /publication maxLoad=4 \(requested maxLoad=10\)/.test(m)));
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
        assert.ok(strictBusyAllowed.receipt.floorFailures.some(m => /maxLoad=2/.test(m)));

        const strictPostSpike = evaluatePolicyScenario({
            env       : {MULTI_WINDOW_MAX_LOAD: '2'},
            loadBefore: [1.0, 1.0, 1.0],
            loadAfter : [3.0, 2.5, 2.0]
        });
        assert.equal(strictPostSpike.receipt.publishable, false);
        assert.ok(strictPostSpike.receipt.floorFailures.some(m => /host busy after run.*3\.00.*maxLoad=2/.test(m)));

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
