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
    assertQuietHost,
    buildReceipt,
    collectHostMetadata,
    formatReceiptMarkdown,
    frameActivityMetrics,
    measureFrameActivityInBrowser,
    measureJankInBrowser,
    measureMainThreadProbeInBrowser,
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
 * @summary Node native unit tests for the Epic #44 shared benchmark floor utilities,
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

    it('computes neutral pairedComparisonSummary for Neo wins, React wins (losses), ties, and empty arms', () => {
        // Lower-is-better: Neo wins
        const neoWin = pairedComparisonSummary([10, 12, 14], [20, 24, 28], {
            lowerIsBetter: true,
            unit         : 'ms',
            label        : 'Frame blocking'
        });
        assert.equal(neoWin.winner, 'neo');
        assert.equal(neoWin.deltaMedian, -12);
        assert.equal(neoWin.ratio, 0.5);

        // Lower-is-better: React wins (Neo loss clearly flagged)
        const reactWin = pairedComparisonSummary([30, 36, 42], [15, 18, 21], {
            lowerIsBetter: true,
            unit         : 'ms',
            label        : 'Cold boot'
        });
        assert.equal(reactWin.winner, 'react');
        assert.equal(reactWin.deltaMedian, 18);
        assert.equal(reactWin.ratio, 2);

        // Higher-is-better: React wins when React FPS > Neo FPS
        const higherLoss = pairedComparisonSummary([45, 50, 55], [58, 60, 60], {
            lowerIsBetter: false,
            unit         : 'fps',
            label        : 'Sustained FPS'
        });
        assert.equal(higherLoss.winner, 'react');
        assert.equal(higherLoss.deltaMedian, -10);

        // Tie & zero denominator safety
        const tie = pairedComparisonSummary([0, 0], [0, 0], {lowerIsBetter: true, unit: 'ms', label: 'Long tasks'});
        assert.equal(tie.winner, 'tie');
        assert.equal(tie.deltaMedian, 0);
        assert.equal(tie.ratio, 1);

        const zeroReactNonZeroNeo = pairedComparisonSummary([5, 5], [0, 0], {lowerIsBetter: true});
        assert.equal(zeroReactNonZeroNeo.winner, 'react');
        assert.equal(zeroReactNonZeroNeo.ratio, null);

        const emptyArm = pairedComparisonSummary([], [10, 20], {label: 'Missing Neo'});
        assert.equal(emptyArm.winner, null);
        assert.equal(emptyArm.deltaMedian, null);
        assert.equal(emptyArm.ratio, null);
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

    it('validates parity, builds publishable/contaminated receipts, and writes JSON + honest Markdown', async () => {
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

        // Invalid parity throws
        assert.throws(() => buildReceipt({
            suite : 'canvas-grid',
            parity: {rowHeightPx: 32, neoVisibleRows: 24}
        }), TypeError);

        const metrics = [
            pairedComparisonSummary([12, 14, 16], [42, 48, 54], {
                lowerIsBetter: true,
                unit         : 'ms',
                label        : 'Max RAF delta'
            }),
            pairedComparisonSummary([380, 410, 440], [190, 210, 230], {
                lowerIsBetter: true,
                unit         : 'ms',
                label        : 'Initial cold load'
            })
        ];

        const receipt = buildReceipt({
            suite     : 'canvas-grid',
            pairs     : 5,
            warmup    : true,
            parity    : {rowHeightPx: 32, neoVisibleRows: 24, reactVisibleRows: 24, parityMatched: true},
            metrics,
            host,
            quietCheck,
            notes     : ['Fresh browser context per arm.']
        });

        assert.equal(receipt.publishable, true);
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

            // First paragraph contains BOTH wins and losses
            const paragraphs = writtenMd.split('\n\n');
            const firstParagraph = paragraphs[1];
            assert.match(firstParagraph, /Neo wins \*\*1\/2\*\* metrics \(Max RAF delta\)/);
            assert.match(firstParagraph, /React wins \*\*1\/2\*\* metrics/);
            assert.match(firstParagraph, /Initial cold load/);

            // Losses & Regressions section + single side-by-side table with both arms
            assert.match(writtenMd, /## Losses & Regressions/);
            assert.match(writtenMd, /\| Max RAF delta \| lower is better \| .* \| Neo \|/);
            assert.match(writtenMd, /\| Initial cold load \| lower is better \| .* \| \*\*React \(Neo loss\)\*\* \|/);

            // Provenance & parity details
            assert.match(writtenMd, new RegExp(host.commit));
            assert.match(writtenMd, /Chromium Headless Shell 145\.0\.0\.0/);
            assert.match(writtenMd, /before=1\.15 \/ 1\.05 \/ 0\.95; after=1\.35 \/ 1\.12 \/ 1\.01/);
            assert.match(writtenMd, /Row height:\*\* 32px/);
            assert.match(writtenMd, /Neo=24, React=24/);
            assert.doesNotMatch(writtenMd, /NON-PUBLISHABLE \(CONTAMINATED HOST\)/);
        });

        // Contaminated run renders explicit NON-PUBLISHABLE banner
        const busyCheck = assertQuietHost({allowBusyHost: true, loadavg: [7.5, 6.2, 5.1]});
        const busyReceipt = buildReceipt({
            suite     : 'live-stream',
            pairs     : 5,
            metrics,
            host,
            quietCheck: busyCheck
        });
        assert.equal(busyReceipt.publishable, false);
        const busyMd = formatReceiptMarkdown(busyReceipt);
        assert.match(busyMd, /NON-PUBLISHABLE \(CONTAMINATED HOST\)/);
        assert.match(busyMd, /7\.50 \/ 6\.20 \/ 5\.10/);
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
        // Real repo workspace (0 suites right now) loads cleanly
        const currentConfig = buildSuiteViteConfig();
        assert.deepEqual(discoverSuiteInputs(), {});
        assert.deepEqual(currentConfig.build.rollupOptions, {});

        await withTempDir(async dir => {
            // Empty apps/ directory
            await fs.mkdir(path.join(dir, 'apps'), {recursive: true});
            assert.deepEqual(discoverSuiteInputs(dir), {});
            assert.deepEqual(buildSuiteViteConfig({rootDir: dir}).build.rollupOptions, {});

            // Populate two suite apps + one non-entry directory + one dot-directory
            const canvasHtml = path.join(dir, 'apps', 'canvas-grid', 'index.html');
            const streamHtml = path.join(dir, 'apps', 'live-stream', 'index.html');
            await fs.mkdir(path.dirname(canvasHtml), {recursive: true});
            await fs.mkdir(path.dirname(streamHtml), {recursive: true});
            await fs.mkdir(path.join(dir, 'apps', 'shared-lib'), {recursive: true});
            await fs.mkdir(path.join(dir, 'apps', '.hidden'), {recursive: true});
            await fs.writeFile(canvasHtml, '<!doctype html><title>Canvas</title>', 'utf8');
            await fs.writeFile(streamHtml, '<!doctype html><title>Stream</title>', 'utf8');
            await fs.writeFile(path.join(dir, 'apps', '.hidden', 'index.html'), '<!doctype html>', 'utf8');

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
