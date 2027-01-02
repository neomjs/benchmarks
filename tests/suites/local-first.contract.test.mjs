import assert          from 'node:assert/strict';
import fs              from 'node:fs';
import os              from 'node:os';
import path            from 'node:path';
import {describe, it}  from 'node:test';
import {fileURLToPath} from 'node:url';
import {
    COLUMNS,
    GRID_LAYOUT,
    applyEditToRow,
    createRow,
    datasetSize,
    generateDataset,
    initialKeyedEdits,
    mergeRowsWithEdits,
    rapidOfflineEdits,
    warmupOfflineEdits
} from '../../apps/suites/shared/localFirst/dataset.mjs';
import {
    LOCAL_FIRST_MANIFEST_FILENAME,
    LOCAL_FIRST_OFFLINE_CLIENT_FILENAME,
    LOCAL_FIRST_ONLINE_CONTROL_FILENAME,
    LOCAL_FIRST_PROBE_WORKER_FILENAME,
    LOCAL_FIRST_SW_FILENAME,
    generateNeoLocalFirstPrecache,
    generateReactLocalFirstPrecache
} from '../../apps/suites/shared/localFirst/generatePrecache.mjs';
import {discoverSuiteInputs} from '../../apps/suites/react/vite.config.mjs';
import {
    collectFrameworkVersions,
    collectHostMetadata,
    formatReceiptMarkdown,
    writeReceipt
} from '../utils/receipt-writer.mjs';
import {pairedComparisonSummary} from '../utils/stats.mjs';
import {
    DEFAULT_LOCAL_FIRST_OUTPUT_REL_DIR,
    LOCAL_FIRST_PUBLICATION_POLICY,
    buildLocalFirstReceipt,
    checkLocalFirstQuietHost,
    resolveLocalFirstRunConfig
} from './local-first-receipt.mjs';

/**
 * @module tests/suites/local-first.contract.test
 * @summary Fast zero-network Node native contract tests verifying the shared deterministic dataset, locked
 * 32px row geometry, single-source offline precache SW generator, shared-floor Neo/React wiring, absence of
 * standalone duplicate workspaces or committed reports, and strict publication-policy gating across receipts.
 */

const __filename = fileURLToPath(import.meta.url);
const repoRoot   = path.resolve(path.dirname(__filename), '../..');

/**
 * @summary Builds synthetic complete paired metrics (including a Neo cold-boot loss) for receipt policy tests.
 * @param {Number} pairs
 * @returns {Object[]}
 */
function buildSyntheticMetrics(pairs) {
    return [
        pairedComparisonSummary(Array.from({length: pairs}, () => ({neo: 520, react: 315})), {
            label        : 'Cold offline Time-to-Usable (TTU)',
            unit         : 'ms',
            lowerIsBetter: true,
            plannedPairs : pairs
        }),
        pairedComparisonSummary(Array.from({length: pairs}, () => ({neo: 16.7, react: 33.4})), {
            label        : 'Hydration max rAF frame interval',
            unit         : 'ms',
            lowerIsBetter: true,
            plannedPairs : pairs
        })
    ];
}

/**
 * @summary Evaluates a synthetic receipt scenario through `resolveLocalFirstRunConfig`, `checkLocalFirstQuietHost`, and `buildLocalFirstReceipt`.
 * @param {Object} [options]
 * @returns {{receipt: Object, markdown: String, quietCheck: Object, runConfig: Object}}
 */
function evaluatePolicyScenario({
    env        = {},
    loadBefore = [1.0, 1.0, 1.0],
    loadAfter  = [1.0, 1.0, 1.0],
    parity     = {neoRowHeightPx: 32, reactRowHeightPx: 32, neoVisibleRows: 20, reactVisibleRows: 20}
} = {}) {
    const runConfig  = resolveLocalFirstRunConfig(env, {repoRoot});
    const quietCheck = checkLocalFirstQuietHost({runConfig, loadavg: loadBefore});
    const versions   = collectFrameworkVersions();
    const host       = collectHostMetadata({
        commit    : '0123456789abcdef0123456789abcdef01234567',
        browser   : 'Chromium Headless Shell 145.0.0.0',
        loadBefore,
        loadAfter,
        cwd       : repoRoot
    });
    const receipt = buildLocalFirstReceipt({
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

describe('local-first shared dataset and locked geometry contract', () => {
    it('generates deterministic 50,000-row dataset, 25 initial + 25 rapid keyed edits, and locked 32px geometry', () => {
        assert.equal(datasetSize, 50000);
        assert.equal(GRID_LAYOUT.rowHeight, 32);
        assert.equal(GRID_LAYOUT.headerHeight, 36);
        assert.equal(GRID_LAYOUT.toolbarHeight, 48);
        assert.deepEqual(GRID_LAYOUT.viewport, {width: 1280, height: 720});
        assert.equal(COLUMNS.length, 9);

        const totalColumnWidth = COLUMNS.reduce((sum, col) => sum + col.width, 0);
        assert.ok(totalColumnWidth < GRID_LAYOUT.viewport.width, 'Columns must fit viewport width without horizontal scrollbar drift');

        const rowsA = generateDataset(25);
        const rowsB = generateDataset(25);
        assert.deepEqual(rowsA, rowsB);
        assert.equal(rowsA[0].sku, 'SKU-00001');
        assert.equal(rowsA[24].sku, 'SKU-00025');

        assert.equal(initialKeyedEdits.length, 25);
        assert.equal(rapidOfflineEdits.length, 25);
        assert.equal(warmupOfflineEdits.length, 5);

        const combinedIds = new Set([
            ...initialKeyedEdits.map(e => e.id),
            ...rapidOfflineEdits.map(e => e.id)
        ]);
        assert.equal(combinedIds.size, 38);

        const merged = mergeRowsWithEdits(
            [createRow(1), createRow(2), createRow(50000)],
            [initialKeyedEdits[0], rapidOfflineEdits[0], initialKeyedEdits[24]]
        );
        assert.deepEqual(merged[0], applyEditToRow(createRow(1), rapidOfflineEdits[0]));
        assert.deepEqual(merged[2], applyEditToRow(createRow(50000), initialKeyedEdits[24]));
    });
});

describe('local-first shared-floor workspace wiring and single-source deduplication', () => {
    it('stands cleanly on apps/suites with zero standalone apps/localFirst workspace or legacy spec', () => {
        assert.equal(fs.existsSync(path.join(repoRoot, 'apps/localFirst')), false);
        assert.equal(fs.existsSync(path.join(repoRoot, 'tests/localFirst.spec.mjs')), false);
        assert.equal(fs.existsSync(path.join(repoRoot, 'reports/LOCAL_FIRST_REPORT.md')), false);
        assert.equal(fs.existsSync(path.join(repoRoot, 'reports/local-first-metrics.json')), false);

        const myApps = JSON.parse(
            fs.readFileSync(path.join(repoRoot, 'apps/suites/neo/buildScripts/myApps.json'), 'utf8')
        );
        assert.ok(myApps.apps.includes('LocalFirst'), 'myApps.json must register LocalFirst');

        const neoConfig = JSON.parse(
            fs.readFileSync(path.join(repoRoot, 'apps/suites/neo/apps/localfirst/neo-config.json'), 'utf8')
        );
        assert.equal(neoConfig.useVdomWorker, false);

        const reactInputs = discoverSuiteInputs(path.join(repoRoot, 'apps/suites/react'));
        assert.ok(reactInputs.localFirst, 'React shared Vite config must auto-discover localFirst');

        const neoGridSrc = fs.readFileSync(
            path.join(repoRoot, 'apps/suites/neo/apps/localfirst/view/GridContainer.mjs'),
            'utf8'
        );
        assert.match(neoGridSrc, /rowHeight:\s*GRID_LAYOUT\.rowHeight/);

        const reactAppSrc = fs.readFileSync(
            path.join(repoRoot, 'apps/suites/react/apps/localFirst/App.jsx'),
            'utf8'
        );
        assert.match(reactAppSrc, /rowHeight=\{GRID_LAYOUT\.rowHeight\}/);
        assert.match(reactAppSrc, /headerHeight=\{GRID_LAYOUT\.headerHeight\}/);
        assert.match(reactAppSrc, /runSequentialScreenVerifiedEdits/);
        assert.match(reactAppSrc, /createLocalFirstIdbAdapter/);

        const neoIndexSrc = fs.readFileSync(
            path.join(repoRoot, 'apps/suites/neo/apps/localfirst/index.html'),
            'utf8'
        );
        assert.match(neoIndexSrc, /runSequentialScreenVerifiedEdits/);

        const neoIdbSrc = fs.readFileSync(
            path.join(repoRoot, 'apps/suites/neo/apps/localfirst/data/IndexedDbService.mjs'),
            'utf8'
        );
        assert.match(neoIdbSrc, /createLocalFirstIdbAdapter/);

        for (const sharedFile of ['dataset.mjs', 'idbHelpers.mjs', 'offlineClient.mjs', 'probe-worker.js', 'sw.template.js', 'generatePrecache.mjs']) {
            assert.equal(
                fs.existsSync(path.join(repoRoot, 'apps/suites/shared/localFirst', sharedFile)),
                true,
                `Missing single-source shared file ${sharedFile}`
            );
        }
    });

    it('defaults output directory inside gitignored test-results/ rather than committed reports/', () => {
        const cfg = resolveLocalFirstRunConfig({}, {repoRoot});
        assert.equal(cfg.outputDir, path.join(repoRoot, DEFAULT_LOCAL_FIRST_OUTPUT_REL_DIR));
        assert.ok(cfg.outputDir.includes(`${path.sep}test-results${path.sep}`));
    });
});

describe('local-first explicit offline precache manifest generation', () => {
    it('generates isolated explicit precache shells for both Neo and React while excluding online-control probes and unrelated suites', () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-precache-test-'));
        try {
            // Synthetic Neo dist/production fixture
            const neoDist = path.join(tmpRoot, 'neo-dist');
            fs.mkdirSync(path.join(neoDist, 'apps/localfirst/resources'), {recursive: true});
            fs.mkdirSync(path.join(neoDist, 'apps/multiwindow'), {recursive: true});
            fs.mkdirSync(path.join(neoDist, 'chunks/app'), {recursive: true});
            fs.mkdirSync(path.join(neoDist, 'resources'), {recursive: true});

            fs.writeFileSync(path.join(neoDist, 'apps/localfirst/index.html'), '<!doctype html><html></html>');
            fs.writeFileSync(path.join(neoDist, 'apps/localfirst/resources/localfirst.css'), 'body{}');
            fs.writeFileSync(path.join(neoDist, 'apps/multiwindow/index.html'), '<!doctype html><html>other</html>');
            fs.writeFileSync(path.join(neoDist, 'main.js'), 'console.log("main");');
            fs.writeFileSync(path.join(neoDist, 'main.js.map'), '{}');
            fs.writeFileSync(path.join(neoDist, 'appworker.js'), 'console.log("app");');
            fs.writeFileSync(path.join(neoDist, 'dataworker.js'), 'console.log("data");');
            fs.writeFileSync(path.join(neoDist, 'chunks/app/chunk1.js'), 'export const a = 1;');
            fs.writeFileSync(path.join(neoDist, 'resources/theme-map.json'), '{}');

            const neoManifest = generateNeoLocalFirstPrecache({neoDistDir: neoDist});
            assert.equal(neoManifest.arm, 'neo');
            assert.equal(neoManifest.entryPath, '/dist/production/apps/localfirst/index.html');
            assert.equal(neoManifest.onlineControlPath, `/dist/production/${LOCAL_FIRST_ONLINE_CONTROL_FILENAME}`);
            assert.ok(neoManifest.assets.includes('/dist/production/apps/localfirst/index.html'));
            assert.ok(neoManifest.assets.includes(`/dist/production/${LOCAL_FIRST_PROBE_WORKER_FILENAME}`));
            assert.ok(neoManifest.assets.includes(`/dist/production/${LOCAL_FIRST_OFFLINE_CLIENT_FILENAME}`));
            assert.ok(!neoManifest.assets.some(a => a.includes('multiwindow')));
            assert.ok(!neoManifest.assets.some(a => a.endsWith('.map')));
            assert.ok(!neoManifest.assets.includes(neoManifest.onlineControlPath));
            assert.ok(!neoManifest.assets.includes(`/dist/production/${LOCAL_FIRST_SW_FILENAME}`));
            assert.equal(fs.existsSync(path.join(neoDist, LOCAL_FIRST_SW_FILENAME)), true);
            assert.equal(fs.existsSync(path.join(neoDist, LOCAL_FIRST_MANIFEST_FILENAME)), true);
            assert.equal(fs.existsSync(path.join(neoDist, LOCAL_FIRST_ONLINE_CONTROL_FILENAME)), true);

            // Synthetic React dist fixture with an unrelated suite alongside localFirst
            const reactDist = path.join(tmpRoot, 'react-dist');
            fs.mkdirSync(path.join(reactDist, 'apps/localFirst'), {recursive: true});
            fs.mkdirSync(path.join(reactDist, 'apps/multiWindow'), {recursive: true});
            fs.mkdirSync(path.join(reactDist, 'assets'), {recursive: true});

            fs.writeFileSync(
                path.join(reactDist, 'apps/localFirst/index.html'),
                '<!doctype html><link rel="stylesheet" href="../../assets/localFirst-abc.css"><script type="module" src="../../assets/localFirst-abc.js"></script>'
            );
            fs.writeFileSync(path.join(reactDist, 'assets/localFirst-abc.js'), 'import "./shared-chunk.js";');
            fs.writeFileSync(path.join(reactDist, 'assets/shared-chunk.js'), 'export const ok = true;');
            fs.writeFileSync(path.join(reactDist, 'assets/localFirst-abc.css'), 'body{}');
            fs.writeFileSync(path.join(reactDist, 'assets/multiWindow-xyz.js'), 'console.log("other");');
            fs.writeFileSync(path.join(reactDist, 'apps/multiWindow/index.html'), '<!doctype html>');

            const reactManifest = generateReactLocalFirstPrecache({reactDistDir: reactDist});
            assert.equal(reactManifest.arm, 'react');
            assert.equal(reactManifest.entryPath, '/apps/localFirst/index.html');
            assert.equal(reactManifest.onlineControlPath, `/${LOCAL_FIRST_ONLINE_CONTROL_FILENAME}`);
            assert.ok(reactManifest.assets.includes('/apps/localFirst/index.html'));
            assert.ok(reactManifest.assets.includes('/assets/localFirst-abc.js'));
            assert.ok(reactManifest.assets.includes('/assets/shared-chunk.js'));
            assert.ok(reactManifest.assets.includes('/assets/localFirst-abc.css'));
            assert.ok(reactManifest.assets.includes(`/${LOCAL_FIRST_PROBE_WORKER_FILENAME}`));
            assert.ok(!reactManifest.assets.some(a => a.includes('multiWindow')));
            assert.ok(!reactManifest.assets.includes(reactManifest.onlineControlPath));
            assert.ok(!reactManifest.assets.includes(`/${LOCAL_FIRST_SW_FILENAME}`));
            assert.equal(fs.existsSync(path.join(reactDist, LOCAL_FIRST_SW_FILENAME)), true);
            assert.equal(fs.existsSync(path.join(reactDist, LOCAL_FIRST_MANIFEST_FILENAME)), true);
            assert.equal(fs.existsSync(path.join(reactDist, LOCAL_FIRST_ONLINE_CONTROL_FILENAME)), true);
        } finally {
            fs.rmSync(tmpRoot, {recursive: true, force: true});
        }
    });
});

describe('local-first receipt publication policy', () => {
    it('qualifies a quiet, warmed 5-pair run at load 1 and at the load ceiling (4) with cold-boot loss up front', () => {
        const lowLoad = evaluatePolicyScenario({loadBefore: [1.0, 1.0, 1.0], loadAfter: [1.2, 1.1, 1.0]});
        assert.equal(lowLoad.receipt.publishable, true);
        assert.deepEqual(lowLoad.receipt.floorFailures, []);
        assert.ok(!lowLoad.markdown.includes('NON-PUBLISHABLE'));
        assert.ok(lowLoad.markdown.includes('**Publishable:** yes'));

        const firstParagraph = lowLoad.markdown.split('\n\n')[1];
        assert.match(firstParagraph, /Cold offline Time-to-Usable \(TTU\)/);
        assert.match(lowLoad.markdown, /## Losses & Regressions/);

        const ceiling = evaluatePolicyScenario({loadBefore: [4.0, 3.8, 3.5], loadAfter: [4.0, 3.9, 3.6]});
        assert.equal(ceiling.receipt.publishable, true);
        assert.deepEqual(ceiling.receipt.floorFailures, []);
    });

    it('withholds publication in both JSON and Markdown for <5 pairs, disabled warm-up, busy host, raised maxLoad, and parity mismatch', () => {
        const twoPairs = evaluatePolicyScenario({env: {LOCAL_FIRST_PAIRS: '2'}});
        assert.equal(twoPairs.receipt.publishable, false);
        assert.ok(twoPairs.receipt.floorFailures.some(m => m.includes('publication minimum')));
        assert.ok(twoPairs.markdown.includes('NON-PUBLISHABLE'));

        const noWarmup = evaluatePolicyScenario({env: {LOCAL_FIRST_WARMUP: '0'}});
        assert.equal(noWarmup.receipt.publishable, false);
        assert.ok(noWarmup.receipt.floorFailures.some(m => m.includes('warm-up disabled')));
        assert.ok(noWarmup.markdown.includes('NON-PUBLISHABLE'));

        const allowBusyGlobal = evaluatePolicyScenario({
            env       : {ALLOW_BUSY_HOST: '1'},
            loadBefore: [9.5, 8.2, 7.0],
            loadAfter : [1.0, 1.0, 1.0]
        });
        assert.equal(allowBusyGlobal.receipt.publishable, false);
        assert.ok(allowBusyGlobal.receipt.floorFailures.some(m => m.includes('host busy before run')));
        assert.ok(allowBusyGlobal.markdown.includes('NON-PUBLISHABLE'));

        const raisedPreLoad = evaluatePolicyScenario({
            env       : {LOCAL_FIRST_MAX_LOAD: '10'},
            loadBefore: [8.0, 7.5, 7.0],
            loadAfter : [1.0, 1.0, 1.0]
        });
        assert.equal(raisedPreLoad.receipt.publishable, false);
        assert.ok(raisedPreLoad.receipt.floorFailures.some(m => m.includes('publication maxLoad=4')));
        assert.ok(raisedPreLoad.markdown.includes('NON-PUBLISHABLE'));

        const raisedPostLoad = evaluatePolicyScenario({
            env       : {LOCAL_FIRST_MAX_LOAD: '10'},
            loadBefore: [1.0, 1.0, 1.0],
            loadAfter : [8.0, 7.5, 7.0]
        });
        assert.equal(raisedPostLoad.receipt.publishable, false);
        assert.ok(raisedPostLoad.receipt.floorFailures.some(m => m.includes('publication maxLoad=4')));
        assert.ok(raisedPostLoad.markdown.includes('NON-PUBLISHABLE'));

        const badRowHeight = evaluatePolicyScenario({
            parity: {neoRowHeightPx: 32, reactRowHeightPx: 42, neoVisibleRows: 20, reactVisibleRows: 15}
        });
        assert.equal(badRowHeight.receipt.publishable, false);
        assert.ok(badRowHeight.receipt.floorFailures.some(m => m.includes('row height mismatch')));
        assert.ok(badRowHeight.markdown.includes('NON-PUBLISHABLE'));
    });

    it('preserves stricter caller host limits and writes both JSON and Markdown receipts cleanly', () => {
        const strictCfg = resolveLocalFirstRunConfig({LOCAL_FIRST_MAX_LOAD: '2'}, {repoRoot});
        assert.throws(
            () => checkLocalFirstQuietHost({runConfig: strictCfg, loadavg: [3.0, 2.5, 2.0]}),
            /Refusing publishable benchmark run/
        );

        const strictBusyAllowed = evaluatePolicyScenario({
            env       : {LOCAL_FIRST_MAX_LOAD: '2', LOCAL_FIRST_ALLOW_BUSY_HOST: '1'},
            loadBefore: [3.0, 2.5, 2.0],
            loadAfter : [1.0, 1.0, 1.0]
        });
        assert.equal(strictBusyAllowed.receipt.publishable, false);
        assert.equal(strictBusyAllowed.receipt.publicationPolicy.maxLoad, LOCAL_FIRST_PUBLICATION_POLICY.maxLoad);

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-receipt-test-'));
        try {
            const written = writeReceipt(tmpDir, strictBusyAllowed.receipt, {basename: 'local-first-receipt'});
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
