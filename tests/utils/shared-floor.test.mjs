import assert          from 'node:assert/strict';
import fs              from 'node:fs/promises';
import http            from 'node:http';
import os              from 'node:os';
import path            from 'node:path';
import {describe, it}  from 'node:test';
import {fileURLToPath} from 'node:url';

import {
    buildSuiteViteConfig,
    discoverSuiteInputs
} from '../../apps/suites/react/vite.config.mjs';
import playwrightConfig from '../../playwright.config.mjs';
import * as browserHelpers from './browser-test-helpers.mjs';
import {
    assertMatchingFrameworkVersions,
    assertQuietHost,
    buildReceipt,
    collectFrameworkVersions,
    collectHostMetadata,
    findFrameworkVersionMismatches,
    formatLoadAvg,
    formatReceiptMarkdown,
    frameActivityMetrics,
    isTruthyEnv,
    measureFrameActivityInBrowser,
    measureJankInBrowser,
    measureMainThreadProbeInBrowser,
    parsePositiveIntEnv,
    parsePositiveNumberEnv,
    writeReceipt
} from './receipt-writer.mjs';
import {
    createStaticServer,
    MIME_TYPES,
    resolveSafePath
} from './static-server.mjs';
import {
    buildAlternatingOrder,
    iqr,
    mean,
    median,
    pairedComparisonSummary,
    percentile,
    summarizeSamples
} from './stats.mjs';

/**
 * @module tests/utils/shared-floor.test
 * @summary Node native unit tests for the shared benchmark floor utilities,
 * Playwright `testIgnore` isolation, and multi-entry React Vite config discovery.
 */

const __filename = fileURLToPath(import.meta.url);
const repoRoot   = path.resolve(path.dirname(__filename), '../..');

/**
 * @summary Runs an async callback inside a freshly created temporary directory and removes it on exit.
 * @param {Function} fn
 * @returns {Promise<void>}
 */
async function withTempDir(fn) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-shared-floor-'));
    try {
        await fn(dir);
    } finally {
        await fs.rm(dir, {recursive: true, force: true});
    }
}

/**
 * @summary Issues a raw HTTP request without WHATWG URL `..` normalization so traversal rejection is verified on the wire.
 * @param {Number} port
 * @param {String} rawPath
 * @param {String} [method='GET']
 * @returns {Promise<{statusCode: Number, headers: Object, body: String}>}
 */
function rawHttpRequest(port, rawPath, method = 'GET') {
    return new Promise((resolve, reject) => {
        const req = http.request({
            host  : '127.0.0.1',
            port,
            path  : rawPath,
            method,
            headers: {Connection: 'close'}
        }, res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => resolve({
                statusCode: res.statusCode,
                headers   : res.headers,
                body      : Buffer.concat(chunks).toString('utf8')
            }));
        });
        req.on('error', reject);
        req.end();
    });
}

describe('tests/utils/static-server.mjs', () => {
    it('serves web assets with accurate MIME types, directory index.html, HEAD, and clean teardown', async () => {
        await withTempDir(async dir => {
            await fs.writeFile(path.join(dir, 'index.html'), '<!doctype html><title>Root</title>', 'utf8');
            await fs.writeFile(path.join(dir, 'app.mjs'), 'export const ok = true;\n', 'utf8');
            await fs.writeFile(path.join(dir, 'data.json'), '{"ok":true}', 'utf8');
            await fs.writeFile(path.join(dir, 'styles.css'), 'body { margin: 0; }', 'utf8');
            await fs.writeFile(path.join(dir, 'module.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
            await fs.mkdir(path.join(dir, 'sub'), {recursive: true});
            await fs.writeFile(path.join(dir, 'sub', 'index.html'), '<!doctype html><title>Sub</title>', 'utf8');

            const instance = await createStaticServer({rootDir: dir}).start();
            try {
                assert.ok(instance.port > 0);
                assert.equal(instance.url, `http://127.0.0.1:${instance.port}`);

                const htmlRes = await fetch(`${instance.url}/`);
                assert.equal(htmlRes.status, 200);
                assert.equal(htmlRes.headers.get('content-type'), MIME_TYPES['.html']);
                assert.equal(await htmlRes.text(), '<!doctype html><title>Root</title>');
                assert.equal(htmlRes.headers.get('cross-origin-opener-policy'), null);

                const subRes = await fetch(`${instance.url}/sub/`);
                assert.equal(subRes.status, 200);
                assert.equal(await subRes.text(), '<!doctype html><title>Sub</title>');

                const mjsRes = await fetch(`${instance.url}/app.mjs?v=1`);
                assert.equal(mjsRes.status, 200);
                assert.equal(mjsRes.headers.get('content-type'), MIME_TYPES['.mjs']);

                const jsonRes = await fetch(`${instance.url}/data.json`);
                assert.equal(jsonRes.status, 200);
                assert.equal(jsonRes.headers.get('content-type'), MIME_TYPES['.json']);

                const cssRes = await fetch(`${instance.url}/styles.css`);
                assert.equal(cssRes.status, 200);
                assert.equal(cssRes.headers.get('content-type'), MIME_TYPES['.css']);

                const wasmRes = await fetch(`${instance.url}/module.wasm`);
                assert.equal(wasmRes.status, 200);
                assert.equal(wasmRes.headers.get('content-type'), MIME_TYPES['.wasm']);
                assert.deepEqual(Buffer.from(await wasmRes.arrayBuffer()), Buffer.from([0x00, 0x61, 0x73, 0x6d]));

                const headRes = await fetch(`${instance.url}/data.json`, {method: 'HEAD'});
                assert.equal(headRes.status, 200);
                assert.equal(await headRes.text(), '');

                const missingRes = await fetch(`${instance.url}/does-not-exist.js`);
                assert.equal(missingRes.status, 404);

                const postRes = await fetch(`${instance.url}/data.json`, {method: 'POST'});
                assert.equal(postRes.status, 405);
            } finally {
                await instance.close();
                // Closing twice must remain idempotent and never hang or throw.
                await instance.close();
            }
        });
    });

    it('applies opt-in COOP/COEP headers and custom headers', async () => {
        await withTempDir(async dir => {
            await fs.writeFile(path.join(dir, 'index.html'), '<h1>Isolated</h1>', 'utf8');

            const instance = await createStaticServer({
                rootDir : dir,
                coopCoep: true,
                headers : {'X-Suite': 'canvas-grid'}
            }).start();
            try {
                const res = await fetch(`${instance.url}/index.html`);
                assert.equal(res.status, 200);
                assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin');
                assert.equal(res.headers.get('cross-origin-embedder-policy'), 'require-corp');
                assert.equal(res.headers.get('x-suite'), 'canvas-grid');
            } finally {
                await instance.close();
            }
        });
    });

    it('blocks path traversal (../, percent-encoded, symlink escape) with 403', async () => {
        await withTempDir(async parent => {
            const rootDir = path.join(parent, 'public');
            await fs.mkdir(path.join(rootDir, 'sub'), {recursive: true});
            await fs.writeFile(path.join(parent, 'secret.txt'), 'top-secret', 'utf8');
            await fs.writeFile(path.join(rootDir, 'ok.txt'), 'visible', 'utf8');
            await fs.symlink(path.join(parent, 'secret.txt'), path.join(rootDir, 'escape-link.txt'));

            assert.equal(resolveSafePath(rootDir, '/../secret.txt').status, 403);
            assert.equal(resolveSafePath(rootDir, '/%2e%2e/secret.txt').status, 403);
            assert.equal(resolveSafePath(rootDir, '/sub/../../secret.txt').status, 403);
            assert.equal(resolveSafePath(rootDir, '/%E0%A4%A').status, 400);

            const instance = await createStaticServer({rootDir}).start();
            try {
                const rawTraversal = await rawHttpRequest(instance.port, '/../secret.txt');
                assert.equal(rawTraversal.statusCode, 403);
                assert.doesNotMatch(rawTraversal.body, /top-secret/);

                const encodedTraversal = await rawHttpRequest(instance.port, '/%2e%2e/secret.txt');
                assert.equal(encodedTraversal.statusCode, 403);

                const slashEncodedTraversal = await rawHttpRequest(instance.port, '/sub/..%2f..%2fsecret.txt');
                assert.equal(slashEncodedTraversal.statusCode, 403);

                const nestedTraversal = await rawHttpRequest(instance.port, '/sub/../../secret.txt');
                assert.equal(nestedTraversal.statusCode, 403);

                const symlinkEscape = await fetch(`${instance.url}/escape-link.txt`);
                assert.equal(symlinkEscape.status, 403);

                const okRes = await fetch(`${instance.url}/ok.txt`);
                assert.equal(okRes.status, 200);
                assert.equal(await okRes.text(), 'visible');
            } finally {
                await instance.close();
            }
        });
    });
});

describe('tests/utils/stats.mjs', () => {
    it('computes exact R-7 linear percentiles, median, mean, iqr, and summarizeSamples without mutating input', () => {
        const unsorted = [50, 10, 40, 20, 30];
        const snapshot = [...unsorted];

        assert.equal(percentile(unsorted, 0), 10);
        assert.equal(percentile(unsorted, 25), 20);
        assert.equal(percentile(unsorted, 50), 30);
        assert.equal(percentile(unsorted, 75), 40);
        assert.ok(Math.abs(percentile(unsorted, 95) - 48) < 1e-12);
        assert.ok(Math.abs(percentile(unsorted, 99) - 49.6) < 1e-12);
        assert.equal(percentile(unsorted, 100), 50);
        assert.deepEqual(unsorted, snapshot, 'input array must not be mutated');

        assert.equal(median([40, 10, 30, 20]), 25);
        assert.equal(percentile([10, 20, 30, 40], 25), 17.5);
        assert.equal(percentile([10, 20, 30, 40], 75), 32.5);
        assert.equal(iqr([10, 20, 30, 40]), 15);
        assert.equal(mean([10, 20, 30, 40]), 25);

        const summary = summarizeSamples(unsorted);
        assert.equal(summary.count, 5);
        assert.equal(summary.min, 10);
        assert.equal(summary.p25, 20);
        assert.equal(summary.median, 30);
        assert.equal(summary.mean, 30);
        assert.equal(summary.p75, 40);
        assert.ok(Math.abs(summary.p95 - 48) < 1e-12);
        assert.ok(Math.abs(summary.p99 - 49.6) < 1e-12);
        assert.equal(summary.max, 50);
        assert.equal(summary.iqr, 20);
    });

    it('returns null-safe results (never NaN) on empty or non-finite inputs', () => {
        assert.equal(percentile([], 50), null);
        assert.equal(percentile([NaN, Infinity, null, undefined], 95), null);
        assert.equal(median([]), null);
        assert.equal(mean([]), null);
        assert.equal(iqr([]), null);
        assert.deepEqual(summarizeSamples([]), {
            count : 0,
            min   : null,
            p25   : null,
            median: null,
            mean  : null,
            p75   : null,
            p95   : null,
            p99   : null,
            max   : null,
            iqr   : null
        });
        assert.throws(() => percentile([1, 2], 101), RangeError);
        assert.throws(() => percentile([1, 2], -1), RangeError);
    });

    it('computes neutral pairedComparisonSummary from [{neo, react}] pairs, exposes pairWins, and refuses winners on incomplete or disagreeing sets', () => {
        // Lower-is-better: complete 3/3 Neo win with pair consensus
        const neoWin = pairedComparisonSummary(
            [{neo: 10, react: 20}, {neo: 12, react: 24}, {neo: 14, react: 28}],
            {plannedPairs: 3, lowerIsBetter: true, unit: 'ms', label: 'Frame blocking'}
        );
        assert.equal(neoWin.complete, true);
        assert.equal(neoWin.completePairs, 3);
        assert.equal(neoWin.plannedPairs, 3);
        assert.deepEqual(neoWin.failedPairs, []);
        assert.deepEqual(neoWin.pairWins, {neo: 3, react: 0, ties: 0});
        assert.equal(neoWin.winner, 'neo');
        assert.equal(neoWin.winnerReason, 'complete-consensus');
        assert.equal(neoWin.deltaMedian, -12);
        assert.equal(neoWin.ratio, 0.5);

        // Lower-is-better: React wins (Neo loss clearly flagged)
        const reactWin = pairedComparisonSummary(
            [{neo: 30, react: 15}, {neo: 36, react: 18}, {neo: 42, react: 21}],
            {plannedPairs: 3, lowerIsBetter: true, unit: 'ms', label: 'Cold boot'}
        );
        assert.equal(reactWin.winner, 'react');
        assert.deepEqual(reactWin.pairWins, {neo: 0, react: 3, ties: 0});
        assert.equal(reactWin.deltaMedian, 18);
        assert.equal(reactWin.ratio, 2);

        // Higher-is-better: React wins when React FPS > Neo FPS
        const higherLoss = pairedComparisonSummary(
            [{neo: 45, react: 58}, {neo: 50, react: 60}, {neo: 55, react: 60}],
            {plannedPairs: 3, lowerIsBetter: false, unit: 'fps', label: 'Sustained FPS'}
        );
        assert.equal(higherLoss.winner, 'react');
        assert.equal(higherLoss.deltaMedian, -10);

        // Tie & zero denominator safety
        const tie = pairedComparisonSummary(
            [{neo: 0, react: 0}, {neo: 0, react: 0}],
            {plannedPairs: 2, lowerIsBetter: true, unit: 'ms', label: 'Long tasks'}
        );
        assert.equal(tie.winner, 'tie');
        assert.equal(tie.deltaMedian, 0);
        assert.equal(tie.ratio, 1);

        const zeroReactNonZeroNeo = pairedComparisonSummary(
            [{neo: 5, react: 0}, {neo: 5, react: 0}],
            {plannedPairs: 2, lowerIsBetter: true}
        );
        assert.equal(zeroReactNonZeroNeo.winner, 'react');
        assert.equal(zeroReactNonZeroNeo.ratio, null);

        // Falsifier: 4 crashed Neo runs + 1 valid run against 5 valid React runs MUST NOT declare a winner
        const crashedNeo = pairedComparisonSummary([
            {neo: 10, react: 20},
            {neo: null, react: 21},
            {neo: NaN, react: 22},
            {neo: undefined, react: 23},
            {neo: null, react: 24}
        ], {plannedPairs: 5, lowerIsBetter: true, unit: 'ms', label: 'Crash resilience'});
        assert.equal(crashedNeo.complete, false);
        assert.equal(crashedNeo.completePairs, 1);
        assert.equal(crashedNeo.plannedPairs, 5);
        assert.equal(crashedNeo.failedPairs.length, 4);
        assert.deepEqual(crashedNeo.failedPairs.map(f => f.pair), [2, 3, 4, 5]);
        assert.equal(crashedNeo.neo.count, 1);
        assert.equal(crashedNeo.react.count, 1, 'failed pairs must not mix unpaired React samples into Neo');
        assert.equal(crashedNeo.winner, null);
        assert.equal(crashedNeo.winnerReason, 'incomplete-pairs');

        // Fewer delivered pairs than plannedPairs stays incomplete with no winner
        const shortRun = pairedComparisonSummary(
            [{neo: 10, react: 20}, {neo: 11, react: 21}, {neo: 12, react: 22}],
            {plannedPairs: 5, lowerIsBetter: true, unit: 'ms', label: 'Short run'}
        );
        assert.equal(shortRun.complete, false);
        assert.equal(shortRun.completePairs, 3);
        assert.equal(shortRun.failedPairs.length, 2);
        assert.equal(shortRun.winner, null);

        // Falsifier: median ahead (10.01 vs 10.02) while most pairs say React is ahead -> no win
        const medianDisagrees = pairedComparisonSummary([
            {neo: 8, react: 41},
            {neo: 9, react: 40},
            {neo: 10.01, react: 10.00},
            {neo: 11, react: 10.02},
            {neo: 12, react: 10.02}
        ], {plannedPairs: 5, lowerIsBetter: true, unit: 'ms', label: 'Noisy metric'});
        assert.equal(medianDisagrees.complete, true);
        assert.equal(medianDisagrees.neo.median, 10.01);
        assert.equal(medianDisagrees.react.median, 10.02);
        assert.deepEqual(medianDisagrees.pairWins, {neo: 2, react: 3, ties: 0});
        assert.equal(medianDisagrees.winner, null);
        assert.equal(medianDisagrees.winnerReason, 'median-pair-disagreement');

        // Optional tieTolerance treats sub-tolerance timing jitter as tie while keeping larger deltas decisive
        const jitterTie = pairedComparisonSummary(
            [{neo: 16.65, react: 16.70}, {neo: 16.65, react: 16.70}],
            {plannedPairs: 2, lowerIsBetter: true, unit: 'ms', label: 'Frame jitter', tieTolerance: 1}
        );
        assert.equal(jitterTie.winner, 'tie');
        assert.equal(jitterTie.winnerReason, 'tie');
        assert.deepEqual(jitterTie.pairWins, {neo: 0, react: 0, ties: 2});

        const clearLead = pairedComparisonSummary(
            [{neo: 14.0, react: 18.0}, {neo: 14.5, react: 18.5}],
            {plannedPairs: 2, lowerIsBetter: true, unit: 'ms', label: 'Clear lead', tieTolerance: 1}
        );
        assert.equal(clearLead.winner, 'neo');
        assert.deepEqual(clearLead.pairWins, {neo: 2, react: 0, ties: 0});

        // Invalid inputs throw
        assert.throws(() => pairedComparisonSummary('not-an-array'), TypeError);
        assert.throws(() => pairedComparisonSummary([10, 20]), TypeError);
        assert.throws(() => pairedComparisonSummary([{neo: 1, react: 2}], {plannedPairs: 0}), RangeError);
        assert.throws(() => pairedComparisonSummary([{neo: 1, react: 2}], {tieTolerance: -0.1}), RangeError);
    });

    it('builds exact alternating run order matching run-paired-big-data.mjs with warmup flag', () => {
        const schedule = buildAlternatingOrder(5, {warmup: true});
        assert.equal(schedule.length, 10);

        const byPair = [];
        for (let p = 1; p <= 5; p++) {
            byPair.push(schedule.filter(s => s.pair === p).map(s => s.arm));
        }
        assert.deepEqual(byPair, [
            ['neo', 'react'],
            ['react', 'neo'],
            ['neo', 'react'],
            ['react', 'neo'],
            ['neo', 'react']
        ]);
        assert.ok(schedule.every(step => step.warmup === true));
        assert.deepEqual(schedule.map(step => step.runIndex), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

        const noWarmup = buildAlternatingOrder(2, {warmup: false});
        assert.equal(noWarmup.length, 4);
        assert.ok(noWarmup.every(step => step.warmup === false));
        assert.throws(() => buildAlternatingOrder(0), RangeError);
    });
});

describe('tests/utils/receipt-writer.mjs', () => {
    it('enforces quiet host guard (throws > 4, succeeds <= 4, marks contaminated with allowBusyHost)', () => {
        assert.throws(
            () => assertQuietHost({maxLoad: 4, loadavg: [4.75, 3.2, 2.1]}),
            err => /4\.75/.test(err.message) && /maxLoad=4/.test(err.message)
        );

        const quietBoundary = assertQuietHost({maxLoad: 4, loadavg: [4.0, 2.5, 1.8]});
        assert.deepEqual(quietBoundary, {
            quiet       : true,
            contaminated: false,
            publishable : true,
            maxLoad     : 4,
            loadavg     : [4.0, 2.5, 1.8]
        });

        const busyExploratory = assertQuietHost({maxLoad: 4, allowBusyHost: true, loadavg: [6.25, 5.1, 4.4]});
        assert.deepEqual(busyExploratory, {
            quiet       : false,
            contaminated: true,
            publishable : false,
            maxLoad     : 4,
            loadavg     : [6.25, 5.1, 4.4]
        });
    });

    it('re-exports browser-test-helpers frame/long-task probes without duplicating them', () => {
        assert.equal(measureFrameActivityInBrowser, browserHelpers.measureFrameActivityInBrowser);
        assert.equal(frameActivityMetrics, browserHelpers.frameActivityMetrics);
        assert.equal(measureJankInBrowser, browserHelpers.measureJankInBrowser);
        assert.equal(measureMainThreadProbeInBrowser, browserHelpers.measureMainThreadProbeInBrowser);
    });

    it('validates whole-floor publishability (parity, loadBefore/loadAfter, complete pairs, versions) and writes honest Markdown', async () => {
        const quietCheck = assertQuietHost({loadavg: [1.15, 1.05, 0.95]});
        const host = collectHostMetadata({
            browser   : 'Chromium Headless Shell 145.0.0.0',
            loadBefore: [1.15, 1.05, 0.95],
            loadAfter : [1.35, 1.12, 1.01],
            cwd       : repoRoot
        });

        assert.ok(typeof host.platform === 'string' && host.platform.length > 0);
        assert.ok(typeof host.cpuCores === 'number' && host.cpuCores > 0);
        assert.ok(typeof host.totalMemoryGB === 'number' && host.totalMemoryGB > 0);
        assert.equal(host.nodeVersion, process.version);
        assert.match(host.commit, /^[0-9a-f]{40}$/);

        // Both workspaces have committed lockfiles with exact pinned versions
        const versions = collectFrameworkVersions();
        assert.equal(versions.neo['neo.mjs'], '14.3.0');
        assert.equal(versions.react.react, '19.1.1');
        assert.equal(versions.react['react-dom'], '19.1.1');
        assert.equal(versions.react['ag-grid-community'], '36.2.0');
        assert.equal(versions.react['ag-grid-react'], '36.2.0');
        assert.equal(versions.react.vite, '7.1.2');
        assert.ok(['package-lock', 'node_modules'].includes(versions.sources.neo));
        assert.ok(['package-lock', 'node_modules'].includes(versions.sources.react));

        // Mismatched observed Engine or React version is refused
        assert.doesNotThrow(() => assertMatchingFrameworkVersions(versions, {
            neo  : {'neo.mjs': '14.3.0'},
            react: {react: '19.1.1', 'ag-grid-community': '36.2.0'}
        }));
        assert.throws(
            () => assertMatchingFrameworkVersions(versions, {neo: {'neo.mjs': '14.2.0'}}),
            /neo\.mjs version mismatch \(expected 14\.3\.0, observed 14\.2\.0\)/
        );
        assert.equal(
            findFrameworkVersionMismatches(versions, {react: {react: '18.3.1'}}).length,
            1
        );

        // Invalid parity throws
        assert.throws(() => buildReceipt({
            suite : 'canvas-grid',
            parity: {rowHeightPx: 32, neoVisibleRows: 24}
        }), TypeError);

        const metrics = [
            pairedComparisonSummary([
                {neo: 11, react: 40},
                {neo: 12, react: 42},
                {neo: 14, react: 48},
                {neo: 15, react: 51},
                {neo: 16, react: 54}
            ], {
                plannedPairs : 5,
                lowerIsBetter: true,
                unit         : 'ms',
                label        : 'Max RAF delta'
            }),
            pairedComparisonSummary([
                {neo: 370, react: 185},
                {neo: 380, react: 190},
                {neo: 410, react: 210},
                {neo: 425, react: 220},
                {neo: 440, react: 230}
            ], {
                plannedPairs : 5,
                lowerIsBetter: true,
                unit         : 'ms',
                label        : 'Initial cold load'
            })
        ];

        const receipt = buildReceipt({
            suite     : 'canvas-grid',
            pairs     : 5,
            warmup    : true,
            parity    : {rowHeightPx: 32, neoVisibleRows: 24, reactVisibleRows: 24},
            metrics,
            host,
            quietCheck,
            notes     : ['Fresh browser context per arm.']
        });

        assert.equal(receipt.publishable, true);
        assert.deepEqual(receipt.floorFailures, []);
        assert.equal(receipt.parity.parityMatched, true);
        assert.deepEqual(receipt.summary.neoWins, ['Max RAF delta']);
        assert.deepEqual(receipt.summary.reactWins, ['Initial cold load']);

        await withTempDir(async dir => {
            const {jsonPath, mdPath} = writeReceipt(dir, receipt, {basename: 'canvas-grid-receipt'});
            const writtenJson = JSON.parse(await fs.readFile(jsonPath, 'utf8'));
            const writtenMd   = await fs.readFile(mdPath, 'utf8');

            assert.equal(writtenJson.suite, 'canvas-grid');
            assert.equal(writtenJson.publishable, true);
            assert.equal(writtenJson.parity.rowHeightPx, 32);
            assert.equal(writtenJson.parity.parityMatched, true);
            assert.equal(writtenJson.versions.neo['neo.mjs'], '14.3.0');
            assert.equal(writtenJson.versions.react.react, '19.1.1');

            // First paragraph contains BOTH wins and losses
            const paragraphs     = writtenMd.split('\n\n');
            const firstParagraph = paragraphs[1];
            assert.match(firstParagraph, /Neo wins \*\*1\/2\*\* metrics \(Max RAF delta\)/);
            assert.match(firstParagraph, /React wins \*\*1\/2\*\* metrics/);
            assert.match(firstParagraph, /Initial cold load/);

            // Losses & Regressions section + single side-by-side table with pair-ahead counts beside medians
            assert.match(writtenMd, /## Losses & Regressions/);
            assert.match(writtenMd, /\| Max RAF delta \| lower is better \| 5\/5 \| 5 \/ 0 \/ 0 \| .* \| Neo \|/);
            assert.match(writtenMd, /\| Initial cold load \| lower is better \| 5\/5 \| 0 \/ 5 \/ 0 \| .* \| \*\*React \(Neo loss\)\*\* \|/);

            // Provenance includes commit, browser, BOTH framework versions, load before/after, parity
            assert.match(writtenMd, new RegExp(host.commit));
            assert.match(writtenMd, /Chromium Headless Shell 145\.0\.0\.0/);
            assert.match(writtenMd, /neo\.mjs@14\.3\.0/);
            assert.match(writtenMd, /react@19\.1\.1.*ag-grid-community@36\.2\.0.*vite@7\.1\.2/);
            assert.match(writtenMd, /before=1\.15 \/ 1\.05 \/ 0\.95; after=1\.35 \/ 1\.12 \/ 1\.01/);
            assert.match(writtenMd, /Row height:\*\* 32px/);
            assert.match(writtenMd, /Neo=24, React=24/);
            assert.doesNotMatch(writtenMd, /NON-PUBLISHABLE/);
        });

        // Falsifier: caller passes parityMatched: true with 10 vs 30 visible rows, load 1 before & 40 after, and incomplete pairs
        const badNightMetric = pairedComparisonSummary([
            {neo: 10, react: 20},
            {neo: null, react: 21},
            {neo: NaN, react: 22},
            {neo: undefined, react: 23},
            {neo: null, react: 24}
        ], {plannedPairs: 5, lowerIsBetter: true, unit: 'ms', label: 'Scroll latency'});

        const badNightReceipt = buildReceipt({
            suite     : 'live-stream',
            pairs     : 5,
            parity    : {rowHeightPx: 32, neoVisibleRows: 10, reactVisibleRows: 30, parityMatched: true},
            metrics   : [badNightMetric],
            host      : {...host, loadBefore: [1, 1, 1], loadAfter: [40, 20, 10]},
            quietCheck: assertQuietHost({loadavg: [1, 1, 1]})
        });

        assert.equal(badNightReceipt.publishable, false);
        assert.equal(badNightReceipt.parity.parityMatched, false, 'parityMatched must be computed from counts, never trusted from caller');
        assert.equal(badNightReceipt.parity.visibleRowsMatched, false);
        assert.ok(badNightReceipt.floorFailures.some(f => /host busy after run.*40\.00/.test(f)));
        assert.ok(badNightReceipt.floorFailures.some(f => /visible row count mismatch \(Neo=10 vs React=30\)/.test(f)));
        assert.ok(badNightReceipt.floorFailures.some(f => /incomplete pairs on "Scroll latency" \(1\/5 complete\)/.test(f)));

        const badNightMd = formatReceiptMarkdown(badNightReceipt);
        assert.match(badNightMd, /NON-PUBLISHABLE/);
        // First prose paragraph (after title and banner) names incomplete pairs AND every failed floor rule
        const badParagraphs = badNightMd.split('\n\n');
        const badFirstProse = badParagraphs[2];
        assert.match(badFirstProse, /incomplete or failed runs \(Scroll latency: 1\/5 complete pairs\)/);
        assert.match(badFirstProse, /Neo wins \*\*0\/1\*\* metrics/);
        assert.match(badFirstProse, /host busy after run.*40\.00/);
        assert.match(badFirstProse, /visible row count mismatch \(Neo=10 vs React=30\)/);
        assert.match(badFirstProse, /incomplete pairs on "Scroll latency" \(1\/5 complete\)/);
        assert.match(badNightMd, /Incomplete \(1\/5\)/);

        // Falsifier: unequal row heights (32px vs 40px) fail publishability even with equal visible rows
        const rowHeightMismatchReceipt = buildReceipt({
            suite     : 'canvas-grid',
            pairs     : 5,
            parity    : {neoRowHeightPx: 32, reactRowHeightPx: 40, neoVisibleRows: 24, reactVisibleRows: 24},
            metrics,
            host,
            quietCheck
        });
        assert.equal(rowHeightMismatchReceipt.publishable, false);
        assert.equal(rowHeightMismatchReceipt.parity.rowHeightMatched, false);
        assert.equal(rowHeightMismatchReceipt.parity.parityMatched, false);
        assert.ok(rowHeightMismatchReceipt.floorFailures.some(f => /row height mismatch \(Neo=32px vs React=40px\)/.test(f)));

        // Falsifier: observed framework version drift fails publishability and is named in first paragraph
        const driftedVersionReceipt = buildReceipt({
            suite           : 'canvas-grid',
            pairs           : 5,
            parity          : {rowHeightPx: 32, neoVisibleRows: 24, reactVisibleRows: 24},
            metrics,
            host,
            quietCheck,
            observedVersions: {neo: {'neo.mjs': '14.2.9'}}
        });
        assert.equal(driftedVersionReceipt.publishable, false);
        assert.ok(driftedVersionReceipt.floorFailures.some(f => /neo neo\.mjs version mismatch/.test(f)));
        assert.match(formatReceiptMarkdown(driftedVersionReceipt).split('\n\n')[2], /neo neo\.mjs version mismatch/);

        // Contaminated pre-run host renders explicit NON-PUBLISHABLE banner
        const busyCheck   = assertQuietHost({allowBusyHost: true, loadavg: [7.5, 6.2, 5.1]});
        const busyReceipt = buildReceipt({
            suite     : 'live-stream',
            pairs     : 5,
            parity    : {rowHeightPx: 32, neoVisibleRows: 24, reactVisibleRows: 24},
            metrics,
            host,
            quietCheck: busyCheck
        });
        assert.equal(busyReceipt.publishable, false);
        const busyMd = formatReceiptMarkdown(busyReceipt);
        assert.match(busyMd, /NON-PUBLISHABLE/);
        assert.match(busyMd, /7\.50 \/ 6\.20 \/ 5\.10/);
    });

    it('keeps buildReceipt reusable across suites without hardcoding canvas-grid policy, and enforces optional publicationPolicy', () => {
        const versions = collectFrameworkVersions();
        const threePairMetric = [
            pairedComparisonSummary([
                {neo: 10, react: 20},
                {neo: 11, react: 21},
                {neo: 12, react: 22}
            ], {
                plannedPairs : 3,
                lowerIsBetter: true,
                unit         : 'ms',
                label        : 'Throughput'
            })
        ];
        const parity = {rowHeightPx: 32, neoVisibleRows: 24, reactVisibleRows: 24};
        const hostAtLoad5 = collectHostMetadata({
            browser   : 'Chromium Headless Shell 145.0.0.0',
            loadBefore: [5.0, 4.5, 4.0],
            loadAfter : [5.0, 4.5, 4.0],
            cwd       : repoRoot
        });

        // Without publicationPolicy, another suite may publish 3 pairs, warmup=false, and custom maxLoad=6
        const customSuiteReceipt = buildReceipt({
            suite     : 'custom-suite',
            pairs     : 3,
            warmup    : false,
            parity,
            metrics   : threePairMetric,
            host      : hostAtLoad5,
            quietCheck: assertQuietHost({maxLoad: 6, loadavg: [5.0, 4.5, 4.0]}),
            versions
        });
        assert.equal(customSuiteReceipt.publishable, true);
        assert.deepEqual(customSuiteReceipt.floorFailures, []);
        assert.equal(customSuiteReceipt.publicationPolicy, undefined);

        // With an explicit publicationPolicy, buildReceipt enforces its floor independently of requested run settings
        const policyBlockedReceipt = buildReceipt({
            suite            : 'custom-suite',
            pairs            : 3,
            warmup           : false,
            parity,
            metrics          : threePairMetric,
            host             : hostAtLoad5,
            quietCheck       : assertQuietHost({maxLoad: 6, loadavg: [5.0, 4.5, 4.0]}),
            versions,
            publicationPolicy: {minPairs: 5, requireWarmup: true, maxLoad: 4}
        });
        assert.equal(policyBlockedReceipt.publishable, false);
        assert.ok(policyBlockedReceipt.floorFailures.some(f => /pairs=3 < minPairs=5/.test(f)));
        assert.ok(policyBlockedReceipt.floorFailures.some(f => /warm-up disabled/i.test(f)));
        assert.ok(policyBlockedReceipt.floorFailures.some(f => /publication maxLoad=4 \(requested maxLoad=6\)/.test(f)));
        const policyBlockedMd = formatReceiptMarkdown(policyBlockedReceipt);
        assert.match(policyBlockedMd, /NON-PUBLISHABLE/);
        assert.match(policyBlockedMd, /- \*\*Publication policy:\*\* minPairs=5, requireWarmup=true, maxLoad=4/);

        // Invalid publicationPolicy values throw clear errors
        assert.throws(() => buildReceipt({suite: 'x', publicationPolicy: []}), TypeError);
        assert.throws(() => buildReceipt({suite: 'x', publicationPolicy: {minPairs: 0}}), RangeError);
        assert.throws(() => buildReceipt({suite: 'x', publicationPolicy: {requireWarmup: 'yes'}}), TypeError);
        assert.throws(() => buildReceipt({suite: 'x', publicationPolicy: {maxLoad: 0}}), RangeError);
    });

    it('exports shared env-parsing helpers for positive ints, positive numbers, and truthy flags', () => {
        assert.equal(parsePositiveIntEnv(undefined, 5, 'PAIRS'), 5);
        assert.equal(parsePositiveIntEnv('', 5, 'PAIRS'), 5);
        assert.equal(parsePositiveIntEnv('  3  ', 5, 'PAIRS'), 3);
        assert.throws(() => parsePositiveIntEnv('0', 5, 'PAIRS'), RangeError);
        assert.throws(() => parsePositiveIntEnv('-2', 5, 'PAIRS'), RangeError);
        assert.throws(() => parsePositiveIntEnv('1.5', 5, 'PAIRS'), RangeError);
        assert.throws(() => parsePositiveIntEnv('abc', 5, 'PAIRS'), RangeError);

        assert.equal(parsePositiveNumberEnv(undefined, 4, 'MAX_LOAD'), 4);
        assert.equal(parsePositiveNumberEnv('   ', 4, 'MAX_LOAD'), 4);
        assert.equal(parsePositiveNumberEnv('2.5', 4, 'MAX_LOAD'), 2.5);
        assert.throws(() => parsePositiveNumberEnv('0', 4, 'MAX_LOAD'), RangeError);
        assert.throws(() => parsePositiveNumberEnv('-1', 4, 'MAX_LOAD'), RangeError);
        assert.throws(() => parsePositiveNumberEnv('Infinity', 4, 'MAX_LOAD'), RangeError);
        assert.throws(() => parsePositiveNumberEnv('NaN', 4, 'MAX_LOAD'), RangeError);

        assert.equal(isTruthyEnv('1'), true);
        assert.equal(isTruthyEnv('true'), true);
        assert.equal(isTruthyEnv(' TRUE '), true);
        assert.equal(isTruthyEnv('Yes'), true);
        assert.equal(isTruthyEnv('0'), false);
        assert.equal(isTruthyEnv('false'), false);
        assert.equal(isTruthyEnv('no'), false);
        assert.equal(isTruthyEnv(''), false);
        assert.equal(isTruthyEnv(undefined), false);
    });
});

describe('tests/utils/browser-test-helpers.mjs installAfterPaintStampInBrowser', () => {
    it('stamps after current frame when called inside rAF/microtask (inFrame === true) and after next rAF otherwise (inFrame === false)', async () => {
        const queuedFrames     = [];
        const queuedMicrotasks = [];
        const queuedTasks      = [];
        let nowMs              = 100;
        let nextFrameId        = 1;

        class MockMessageChannel {
            constructor() {
                this.port1 = {onmessage: null, closed: false, close() { this.closed = true; }};
                this.port2 = {
                    closed: false,
                    close() { this.closed = true; },
                    postMessage: payload => {
                        queuedTasks.push(() => {
                            nowMs += 1.5;
                            this.port1.onmessage?.({data: payload});
                        });
                    }
                };
            }
        }

        const mockWin = {
            MessageChannel       : MockMessageChannel,
            performance          : {timeOrigin: 1000, now: () => nowMs},
            queueMicrotask       : fn => queuedMicrotasks.push(fn),
            requestAnimationFrame: cb => {
                const id = nextFrameId++;
                queuedFrames.push({id, cb});
                return id;
            }
        };

        assert.throws(
            () => browserHelpers.installAfterPaintStampInBrowser({}),
            TypeError
        );

        assert.equal(browserHelpers.installAfterPaintStampInBrowser(mockWin), true);
        // Re-running is idempotent and does not double-wrap requestAnimationFrame
        const wrappedRaf = mockWin.requestAnimationFrame;
        assert.equal(browserHelpers.installAfterPaintStampInBrowser(mockWin), true);
        assert.equal(mockWin.requestAnimationFrame, wrappedRaf);
        assert.equal(mockWin.isInAnimationFrame(), false);

        // Path 1: inFrame === false (task-driven DOM commit such as React) -> schedules 1 rAF then MessageChannel
        const outsidePromise = mockWin.stampAfterPaint(1100);
        assert.equal(queuedFrames.length, 1, 'outside rAF must wait for the upcoming animation frame');
        assert.equal(queuedTasks.length, 0, 'MessageChannel must not fire before the animation frame runs');

        nowMs += 16;
        queuedFrames.shift().cb(nowMs);
        assert.equal(queuedTasks.length, 1, 'animation frame schedules post-paint MessageChannel task');
        queuedTasks.shift()();

        const outsideResult = await outsidePromise;
        assert.equal(outsideResult.wasInFrame, false);
        assert.equal(outsideResult.domValidEpochMs, 1100);
        assert.equal(outsideResult.paintEpochMs, 1117.5);

        // Path 2: inFrame === true (DOM commit inside rAF + trailing MutationObserver microtask such as Neo)
        let insidePromise = null;
        mockWin.requestAnimationFrame(() => {
            assert.equal(mockWin.isInAnimationFrame(), true);
            // Simulate a MutationObserver microtask queued during DOM mutation BEFORE the rAF callback returns
            mockWin.queueMicrotask(() => {
                assert.equal(mockWin.isInAnimationFrame(), true);
                insidePromise = mockWin.stampAfterPaint(1000 + nowMs);
            });
        });

        assert.equal(queuedFrames.length, 1);
        nowMs += 16;
        queuedFrames.shift().cb(nowMs);

        // Drain microtasks in FIFO order: MutationObserver runs before inFrame resets to false
        while (queuedMicrotasks.length > 0) {
            queuedMicrotasks.shift()();
        }

        assert.equal(mockWin.isInAnimationFrame(), false, 'inFrame resets after trailing microtask drains');
        assert.equal(queuedFrames.length, 0, 'inside rAF must NOT schedule an extra +16ms animation frame');
        assert.equal(queuedTasks.length, 1, 'inside rAF queues post-paint MessageChannel task directly for current frame');

        queuedTasks.shift()();
        const insideResult = await insidePromise;
        assert.equal(insideResult.wasInFrame, true);
        assert.equal(insideResult.domValidEpochMs, 1133.5);
        assert.equal(insideResult.paintEpochMs, 1135);
    });
});

describe('playwright.config.mjs testIgnore isolation', () => {
    it('excludes tests/suites/** specs while keeping existing benchmark specs included', () => {
        const patterns = playwrightConfig.testIgnore;
        assert.ok(Array.isArray(patterns), 'testIgnore must be an array of RegExps');
        assert.ok(patterns.every(p => p instanceof RegExp), 'every testIgnore entry must be a RegExp');

        const isIgnored = filePath => patterns.some(regex => regex.test(filePath));

        assert.equal(isIgnored('tests/suites/canvas-grid.spec.mjs'), true);
        assert.equal(isIgnored('tests/suites/live-stream.spec.mjs'), true);
        assert.equal(isIgnored(path.join(repoRoot, 'tests/suites/canvas-grid.spec.mjs')), true);
        assert.equal(isIgnored(path.join(repoRoot, 'tests/suites/nested/suite.spec.mjs')), true);
        assert.equal(isIgnored('tests\\suites\\live-stream.spec.mjs'), true);

        assert.equal(isIgnored('tests/neo-big-data.spec.mjs'), false);
        assert.equal(isIgnored('tests/react-big-data.spec.mjs'), false);
        assert.equal(isIgnored('tests/neo.spec.mjs'), false);
        assert.equal(isIgnored('tests/benchmark-harness-contracts.spec.mjs'), false);
        assert.equal(isIgnored(path.join(repoRoot, 'tests/neo-big-data.spec.mjs')), false);

        if (process.env.NEO_TRACE !== '1') {
            assert.equal(isIgnored('tests/neo-big-data-trace.spec.mjs'), true);
        }
    });
});

describe('apps/suites/react/vite.config.mjs multi-entry discovery', () => {
    it('handles empty apps/ safely and dynamically discovers temporary apps/<suite>/index.html entries', async () => {
        // Real repo workspace loads cleanly and reflects every discovered suite entry
        const currentInputs = discoverSuiteInputs();
        const currentConfig = buildSuiteViteConfig();
        if (Object.keys(currentInputs).length > 0) {
            assert.deepEqual(currentConfig.build.rollupOptions, {input: currentInputs});
        } else {
            assert.deepEqual(currentConfig.build.rollupOptions, {});
        }

        await withTempDir(async dir => {
            // Empty apps/ directory
            await fs.mkdir(path.join(dir, 'apps'), {recursive: true});
            assert.deepEqual(discoverSuiteInputs(dir), {});
            assert.deepEqual(buildSuiteViteConfig({rootDir: dir}).build.rollupOptions, {});

            // Populate two suite apps + one isolated-config app + one non-entry directory + one dot-directory
            const canvasHtml   = path.join(dir, 'apps', 'canvas-grid', 'index.html');
            const streamHtml   = path.join(dir, 'apps', 'live-stream', 'index.html');
            const isolatedHtml = path.join(dir, 'apps', 'isolated-suite', 'index.html');
            await fs.mkdir(path.dirname(canvasHtml), {recursive: true});
            await fs.mkdir(path.dirname(streamHtml), {recursive: true});
            await fs.mkdir(path.dirname(isolatedHtml), {recursive: true});
            await fs.mkdir(path.join(dir, 'apps', 'shared-lib'), {recursive: true});
            await fs.mkdir(path.join(dir, 'apps', '.hidden'), {recursive: true});
            await fs.writeFile(canvasHtml, '<!doctype html><title>Canvas</title>', 'utf8');
            await fs.writeFile(streamHtml, '<!doctype html><title>Stream</title>', 'utf8');
            await fs.writeFile(isolatedHtml, '<!doctype html><title>Isolated</title>', 'utf8');
            await fs.writeFile(path.join(path.dirname(isolatedHtml), 'vite.config.mjs'), 'export default {};\n', 'utf8');
            await fs.writeFile(path.join(dir, 'apps', '.hidden', 'index.html'), '<!doctype html>', 'utf8');

            assert.equal(formatLoadAvg([1, 2.345, 3]), '1.00 / 2.35 / 3.00');
            assert.equal(formatLoadAvg(null), '—');

            const discovered = discoverSuiteInputs(dir);
            assert.deepEqual(discovered, {
                'canvas-grid': canvasHtml,
                'live-stream': streamHtml
            });

            const config = buildSuiteViteConfig({rootDir: dir});
            assert.deepEqual(config.build.rollupOptions.input, {
                'canvas-grid': canvasHtml,
                'live-stream': streamHtml
            });
            assert.equal(config.build.outDir, path.join(dir, 'dist'));
        });
    });
});
