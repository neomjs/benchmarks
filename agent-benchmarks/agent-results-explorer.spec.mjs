import {test, expect} from '@playwright/test';
import {execFile}     from 'node:child_process';
import http           from 'node:http';
import path           from 'node:path';
import {promisify}    from 'node:util';
import fs             from 'fs-extra';
import {buildExport}  from '../scripts/generate-agent-benchmark-summary.mjs';

/**
 * @module agent-benchmarks/agent-results-explorer.spec
 * @summary End-to-end Playwright verification suite for the static Neo.mjs Agent Benchmark Results Explorer
 * (`apps/agent-results-explorer/`), exercising populated multi-task / multi-family datasets, Neo.data.Store
 * filtering, per-run provenance inspection, declared pending cells, empty / all-pending states, and built
 * static artifacts (`dist/production` and `dist/esm`) in real Chromium.
 */

const execFileAsync = promisify(execFile),
      ROOT_DIR      = path.resolve(import.meta.dirname, '..'),
      EXPLORER_DIR  = path.join(ROOT_DIR, 'apps', 'agent-results-explorer'),
      MIME_TYPES    = Object.freeze({
          '.css'  : 'text/css; charset=utf-8',
          '.html' : 'text/html; charset=utf-8',
          '.ico'  : 'image/x-icon',
          '.js'   : 'application/javascript; charset=utf-8',
          '.json' : 'application/json; charset=utf-8',
          '.map'  : 'application/json; charset=utf-8',
          '.mjs'  : 'application/javascript; charset=utf-8',
          '.png'  : 'image/png',
          '.svg'  : 'image/svg+xml',
          '.woff' : 'font/woff',
          '.woff2': 'font/woff2'
      });

/**
 * @summary Builds realistic fixture `summary.json` payloads using the production `buildExport` pipeline plus
 * one legacy row without `runDetails` to exercise backward-compatible cell provenance fallback.
 * @returns {{populated: Object, allPending: Object, empty: Object}}
 */
function buildFixturePayloads() {
    const manifests = [
        {
            schema              : 1,
            task                : 'grid-100k-multi-window',
            arm                 : 'arm-c-neo-kb-neural-link',
            run                 : 1,
            runs                : 3,
            harness             : 'claude-code',
            harnessVersion      : '2.1.119',
            requestedModel      : 'opus',
            model               : 'claude-opus-5-5',
            engine              : 'neo.mjs@14.3.0',
            skills              : 'neo-agent-skills@2.34.2',
            pass                : true,
            runOutcome          : 'passed',
            exit                : {code: 0, signal: null, timedOut: false},
            comparable          : true,
            startedAt           : '2026-12-26T10:00:00.000Z',
            endedAt             : '2026-12-26T10:01:50.000Z',
            wallTimeMs          : 110000,
            timeToGreenMs       : 80000,
            tokens              : {inputTokens: 3400, outputTokens: 800, cachedTokens: 900, total: 4200},
            turns               : 7,
            costUsd             : 0.38,
            verificationFailures: 0
        },
        {
            schema              : 1,
            task                : 'grid-100k-multi-window',
            arm                 : 'arm-c-neo-kb-neural-link',
            run                 : 2,
            runs                : 3,
            harness             : 'claude-code',
            harnessVersion      : '2.1.119',
            requestedModel      : 'opus',
            model               : 'claude-opus-5-5',
            engine              : 'neo.mjs@14.3.0',
            skills              : 'neo-agent-skills@2.34.2',
            pass                : true,
            runOutcome          : 'passed',
            exit                : {code: 0, signal: null, timedOut: false},
            comparable          : true,
            startedAt           : '2026-12-26T10:10:00.000Z',
            endedAt             : '2026-12-26T10:12:10.000Z',
            wallTimeMs          : 130000,
            timeToGreenMs       : 100000,
            tokens              : {inputTokens: 4100, outputTokens: 900, cachedTokens: 1200, total: 5000},
            turns               : 9,
            costUsd             : 0.46,
            verificationFailures: 1
        },
        {
            schema              : 1,
            task                : 'grid-100k-multi-window',
            arm                 : 'arm-c-neo-kb-neural-link',
            run                 : 3,
            runs                : 3,
            harness             : 'claude-code',
            harnessVersion      : '2.1.119',
            requestedModel      : 'opus',
            model               : 'claude-opus-5-5',
            engine              : 'neo.mjs@14.3.0',
            skills              : 'neo-agent-skills@2.34.2',
            pass                : false,
            runOutcome          : 'task_failed',
            exit                : {code: null, signal: 'SIGTERM', timedOut: true},
            comparable          : true,
            startedAt           : '2026-12-26T10:20:00.000Z',
            endedAt             : '2026-12-26T10:25:00.000Z',
            wallTimeMs          : 300000,
            timeToGreenMs       : null,
            tokens              : {inputTokens: 7600, outputTokens: 1500, cachedTokens: 2000, total: 9100},
            turns               : 14,
            costUsd             : 0.85,
            verificationFailures: 3
        },
        {
            schema              : 1,
            task                : 'grid-100k-multi-window',
            arm                 : 'arm-a-react-ag-grid-mcp',
            run                 : 1,
            runs                : 2,
            harness             : 'codex',
            harnessVersion      : '0.171.0',
            requestedModel      : 'gpt-5.4',
            model               : 'gpt-5.4',
            engine              : 'ag-grid-community@36.3.0',
            skills              : null,
            pass                : true,
            runOutcome          : 'passed',
            exit                : {code: 0, signal: null, timedOut: false},
            comparable          : false,
            startedAt           : '2026-12-26T11:00:00.000Z',
            endedAt             : '2026-12-26T11:03:00.000Z',
            wallTimeMs          : 180000,
            timeToGreenMs       : 150000,
            tokens              : {inputTokens: 6000, outputTokens: 1200, cachedTokens: 500, total: 7200},
            turns               : null,
            costUsd             : null,
            verificationFailures: 1
        },
        {
            schema              : 1,
            task                : 'grid-100k-multi-window',
            arm                 : 'arm-a-react-ag-grid-mcp',
            run                 : 2,
            runs                : 2,
            harness             : 'codex',
            harnessVersion      : '0.171.0',
            requestedModel      : 'gpt-5.4',
            model               : 'gpt-5.4',
            engine              : 'ag-grid-community@36.3.0',
            skills              : null,
            pass                : false,
            runOutcome          : 'launch_failure',
            exit                : {code: 1, signal: null, timedOut: false},
            comparable          : false,
            startedAt           : '2026-12-26T11:05:00.000Z',
            endedAt             : '2026-12-26T11:05:05.000Z',
            wallTimeMs          : 5000,
            timeToGreenMs       : null,
            tokens              : null,
            turns               : null,
            costUsd             : null,
            verificationFailures: 0
        },
        {
            schema              : 1,
            task                : 'operate-interactive-benchmark',
            arm                 : 'operate-neo-neural-link',
            run                 : 1,
            runs                : 2,
            harness             : 'gemini',
            harnessVersion      : '0.38.1',
            requestedModel      : null,
            model               : 'gemini-3.1-pro-preview',
            engine              : 'neo.mjs@14.3.0',
            skills              : 'neo-agent-skills@2.34.2',
            pass                : true,
            runOutcome          : 'passed',
            exit                : {code: 0, signal: null, timedOut: false},
            comparable          : true,
            startedAt           : '2026-12-26T12:00:00.000Z',
            endedAt             : '2026-12-26T12:00:22.000Z',
            wallTimeMs          : 22000,
            timeToGreenMs       : 14000,
            tokens              : {inputTokens: 1600, outputTokens: 300, cachedTokens: 800, total: 1900},
            turns               : null,
            costUsd             : null,
            verificationFailures: 0
        },
        {
            schema              : 1,
            task                : 'operate-interactive-benchmark',
            arm                 : 'operate-neo-neural-link',
            run                 : 2,
            runs                : 2,
            harness             : 'gemini',
            harnessVersion      : '0.38.1',
            requestedModel      : null,
            model               : 'gemini-3.1-pro-preview',
            engine              : 'neo.mjs@14.3.0',
            skills              : 'neo-agent-skills@2.34.2',
            pass                : true,
            runOutcome          : 'passed',
            exit                : {code: 0, signal: null, timedOut: false},
            comparable          : true,
            startedAt           : '2026-12-26T12:05:00.000Z',
            endedAt             : '2026-12-26T12:05:26.000Z',
            wallTimeMs          : 26000,
            timeToGreenMs       : 18000,
            tokens              : {inputTokens: 1800, outputTokens: 300, cachedTokens: 900, total: 2100},
            turns               : null,
            costUsd             : null,
            verificationFailures: 0
        }
    ];

    const pending = [
        {harness: 'claude-code', model: 'claude-fable-5-2', reason: 'budget', since: '2026-12-06'},
        {harness: 'gemini',      model: 'gemini-3.5-ultra', reason: 'quota',  since: '2026-12-10'}
    ];

    const populated = buildExport({manifests, pending});

    // Append a dynamically discovered Memory Core task row omitting `runDetails` to verify backward compatibility.
    populated.rows.push({
        task       : 'memory-core-recall',
        arm        : 'arm-memory-graph',
        harness    : 'claude-code',
        model      : 'claude-sonnet-4-6',
        runs       : 1,
        passed     : 1,
        successRate: 1,
        comparable : true,
        engine     : 'neo.mjs@14.3.0',
        skills     : 'neo-agent-skills@2.34.2',
        tokens     : {median: 3200, min: 3200, max: 3200, n: 1},
        costUsd    : {median: 0.21, min: 0.21, max: 0.21, n: 1},
        wallTimeMs : {median: 42000, min: 42000, max: 42000, n: 1},
        turns      : {median: 5, min: 5, max: 5, n: 1}
    });

    return {
        populated,
        allPending: {
            schema         : 1,
            measuredThrough: null,
            rows           : [],
            pending        : [pending[0]]
        },
        empty: {
            schema         : 1,
            measuredThrough: null,
            rows           : [],
            pending        : []
        }
    };
}

/**
 * @summary Ensures `apps/agent-results-explorer` has `neo.mjs` installed and built static outputs ready.
 * @returns {Promise<void>}
 */
async function prepareExplorerApp() {
    const neoPkgPath  = path.join(EXPLORER_DIR, 'node_modules', 'neo.mjs', 'package.json'),
          prodIndex   = path.join(EXPLORER_DIR, 'dist', 'production', 'apps', 'explorer', 'index.html'),
          esmIndex    = path.join(EXPLORER_DIR, 'dist', 'esm', 'apps', 'explorer', 'index.html'),
          themeMap    = path.join(EXPLORER_DIR, 'resources', 'theme-map.json'),
          npmBin      = process.platform === 'win32' ? 'npm.cmd' : 'npm';

    if (!await fs.pathExists(neoPkgPath)) {
        await execFileAsync(npmBin, ['install'], {cwd: EXPLORER_DIR, maxBuffer: 20 * 1024 * 1024});
    }

    if (!await fs.pathExists(prodIndex) || !await fs.pathExists(esmIndex) || !await fs.pathExists(themeMap)) {
        await execFileAsync(npmBin, ['run', 'build-all', '--', '-l', 'no', '-p', 'no'], {
            cwd      : EXPLORER_DIR,
            maxBuffer: 20 * 1024 * 1024
        });
    }
}

/**
 * @summary Starts a loopback-only static HTTP server serving `apps/agent-results-explorer` alongside in-memory
 * `/fixtures/<name>.json` routes so both development and built static bundles run without backend coupling.
 * @param {Object<String, Object>} fixtures Map of fixture slug to JSON payload
 * @returns {Promise<{server: http.Server, baseUrl: String}>}
 */
async function startStaticFixtureServer(fixtures) {
    const server = http.createServer(async (req, res) => {
        try {
            const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1'),
                  pathname  = decodeURIComponent(parsedUrl.pathname);

            if (pathname.startsWith('/fixtures/') && pathname.endsWith('.json')) {
                const slug = pathname.slice('/fixtures/'.length, -'.json'.length);
                if (Object.hasOwn(fixtures, slug)) {
                    res.writeHead(200, {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'});
                    res.end(`${JSON.stringify(fixtures[slug], null, 2)}\n`);
                    return;
                }
                res.writeHead(404, {'Content-Type': 'text/plain; charset=utf-8'});
                res.end('Fixture not found');
                return;
            }

            const safeRel  = pathname.replace(/^\/+/, ''),
                  resolved = path.resolve(EXPLORER_DIR, safeRel);

            if (resolved !== EXPLORER_DIR && !resolved.startsWith(EXPLORER_DIR + path.sep)) {
                res.writeHead(403, {'Content-Type': 'text/plain; charset=utf-8'});
                res.end('Forbidden');
                return;
            }

            let target = resolved;
            const stat = await fs.stat(target).catch(() => null);

            if (stat?.isDirectory()) {
                target = path.join(target, 'index.html');
            }

            if (!await fs.pathExists(target)) {
                res.writeHead(404, {'Content-Type': 'text/plain; charset=utf-8'});
                res.end('Not found');
                return;
            }

            const ext = path.extname(target).toLowerCase();
            res.writeHead(200, {'Content-Type': MIME_TYPES[ext] || 'application/octet-stream'});
            fs.createReadStream(target).pipe(res);
        } catch (err) {
            res.writeHead(500, {'Content-Type': 'text/plain; charset=utf-8'});
            res.end(err.message);
        }
    });

    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const {port} = server.address();

    return {server, baseUrl: `http://127.0.0.1:${port}`};
}

/**
 * @summary Attaches pageerror and console error collectors to a Playwright page.
 * @param {import('@playwright/test').Page} page
 * @returns {{consoleErrors: String[], pageErrors: String[]}}
 */
function trackErrors(page) {
    const consoleErrors = [],
          pageErrors    = [];

    page.on('pageerror', error => pageErrors.push(error.message));
    page.on('console', msg => {
        if (msg.type() === 'error') {
            consoleErrors.push(msg.text());
        }
    });

    return {consoleErrors, pageErrors};
}

test.describe('Agent Benchmark Results Explorer', () => {
    test.describe.configure({mode: 'serial'});

    let baseUrl, fixtures, server;

    test.beforeAll(async () => {
        test.setTimeout(300000);
        fixtures = buildFixturePayloads();
        await prepareExplorerApp();
        ({server, baseUrl} = await startStaticFixtureServer(fixtures));
    });

    test.afterAll(async () => {
        if (server) {
            await new Promise(resolve => server.close(resolve));
        }
    });

    test('renders populated multi-task and multi-family cells with exact N, pass/fail, medians, ranges, non-comparable markers, and pending cells', async ({page}) => {
        const errors = trackErrors(page);

        await page.goto(`${baseUrl}/apps/explorer/index.html?data=/fixtures/populated.json`);

        const resultsGrid = page.locator('.explorer-results-grid'),
              resultRows  = resultsGrid.locator('.neo-grid-row:visible'),
              pendingGrid = page.locator('.explorer-pending-grid'),
              pendingRows = pendingGrid.locator('.neo-grid-row:visible');

        await expect(resultsGrid).toBeVisible({timeout: 20000});
        await expect(resultRows).toHaveCount(4);

        const armCRow = resultRows.filter({hasText: 'arm-c-neo-kb-neural-link'});
        await expect(armCRow).toHaveCount(1);
        await expect(armCRow).toContainText('grid-100k-multi-window');
        await expect(armCRow).toContainText('Claude');
        await expect(armCRow).toContainText('claude-opus-5-5');
        await expect(armCRow).toContainText('2/3 (67%, 1 failed)');
        await expect(armCRow).toContainText('Comparable');
        await expect(armCRow).toContainText('130.0s (110.0\u2013300.0s)');
        await expect(armCRow).toContainText('90.0s (80.0\u2013100.0s) [n=2]');
        await expect(armCRow).toContainText('5,000 (4,200\u20139,100)');
        await expect(armCRow).toContainText('9 (7\u201314)');
        await expect(armCRow).toContainText('$0.46 ($0.38\u2013$0.85)');

        const armARow = resultRows.filter({hasText: 'arm-a-react-ag-grid-mcp'});
        await expect(armARow).toHaveCount(1);
        await expect(armARow).toContainText('OpenAI');
        await expect(armARow).toContainText('1/2 (50%, 1 failed)');
        await expect(armARow).toContainText('Not comparable');

        const operateRow = resultRows.filter({hasText: 'operate-neo-neural-link'});
        await expect(operateRow).toHaveCount(1);
        await expect(operateRow).toContainText('operate-interactive-benchmark');
        await expect(operateRow).toContainText('Gemini');
        await expect(operateRow).toContainText('2/2 (100%, 0 failed)');
        await expect(operateRow).toContainText('16.0s (14.0\u201318.0s)');

        const memoryRow = resultRows.filter({hasText: 'memory-core-recall'});
        await expect(memoryRow).toHaveCount(1);
        await expect(memoryRow).toContainText('arm-memory-graph');

        await expect(pendingGrid).toBeVisible();
        await expect(pendingRows).toHaveCount(2);
        await expect(pendingGrid).toContainText('claude-fable-5-2');
        await expect(pendingGrid).toContainText('budget');
        await expect(pendingGrid).toContainText('2026-12-06');
        await expect(pendingGrid).toContainText('gemini-3.5-ultra');
        await expect(pendingGrid).toContainText('quota');

        expect(errors.pageErrors).toEqual([]);
        expect(errors.consoleErrors).toEqual([]);
    });

    test('filters results and pending declarations via Neo.data.Store filters for task, model family, and harness', async ({page}) => {
        const errors = trackErrors(page);

        await page.goto(`${baseUrl}/apps/explorer/index.html?data=/fixtures/populated.json`);

        const resultsGrid    = page.locator('.explorer-results-grid'),
              resultRows     = resultsGrid.locator('.neo-grid-row:visible'),
              pendingRows    = page.locator('.explorer-pending-grid .neo-grid-row:visible'),
              taskSelect     = page.getByLabel('Task'),
              familySelect   = page.getByLabel('Family'),
              harnessSelect  = page.getByLabel('Harness'),
              resetButton    = page.locator('.explorer-reset-button');

        await expect(resultRows).toHaveCount(4, {timeout: 20000});

        // Filter by dynamically discovered Memory Core task
        await taskSelect.selectOption({label: 'memory-core-recall'});
        await expect(resultRows).toHaveCount(1);
        await expect(resultRows.first()).toContainText('arm-memory-graph');

        // Reset via toolbar button
        await resetButton.click();
        await expect(resultRows).toHaveCount(4);

        // Filter by Model Family -> narrows both results and pending declarations
        await familySelect.selectOption({label: 'Gemini'});
        await expect(resultRows).toHaveCount(1);
        await expect(resultRows.first()).toContainText('gemini-3.1-pro-preview');
        await expect(pendingRows).toHaveCount(1);
        await expect(pendingRows.first()).toContainText('gemini-3.5-ultra');

        // Contradictory combination (Gemini + codex) triggers filter-empty Neo EmptyState with recovery button
        await harnessSelect.selectOption({label: 'codex'});
        await expect(resultsGrid).toHaveCount(0);
        const filterEmpty = page.locator('.explorer-empty-state', {hasText: 'No matching benchmark cells'});
        await expect(filterEmpty).toBeVisible();

        // Recover via EmptyState action button
        await filterEmpty.getByRole('button', {name: 'Reset Filters'}).click();
        await expect(resultRows).toHaveCount(4);
        await expect(pendingRows).toHaveCount(2);

        // Filter by Harness
        await harnessSelect.selectOption({label: 'claude-code'});
        await expect(resultRows).toHaveCount(2);
        await expect(pendingRows).toHaveCount(1);
        await expect(pendingRows.first()).toContainText('claude-fable-5-2');

        expect(errors.pageErrors).toEqual([]);
        expect(errors.consoleErrors).toEqual([]);
    });

    test('opens the Neo per-run provenance detail panel on row click and falls back cleanly for legacy rows', async ({page}) => {
        const errors = trackErrors(page);

        await page.goto(`${baseUrl}/apps/explorer/index.html?data=/fixtures/populated.json`);

        const resultRows  = page.locator('.explorer-results-grid .neo-grid-row:visible'),
              detailPanel = page.locator('.explorer-detail-panel');

        await expect(resultRows).toHaveCount(4, {timeout: 20000});
        await expect(detailPanel).toHaveCount(0);

        // Click multi-run cell containing both passed and timed-out failed runs
        await resultRows.filter({hasText: 'arm-c-neo-kb-neural-link'}).click();

        await expect(detailPanel).toBeVisible();
        await expect(detailPanel.locator('.explorer-detail-title')).toContainText('arm-c-neo-kb-neural-link');
        await expect(detailPanel.locator('.explorer-detail-summary')).toContainText('neo.mjs@14.3.0');
        await expect(detailPanel.locator('.explorer-detail-summary')).toContainText('neo-agent-skills@2.34.2');

        const runRows = detailPanel.locator('.explorer-run-details-grid .neo-grid-row:visible');
        await expect(runRows).toHaveCount(3);

        const run1 = runRows.filter({hasText: '#1'});
        await expect(run1).toContainText('Passed');
        await expect(run1).toContainText('code 0');
        await expect(run1).toContainText('2.1.119');
        await expect(run1).toContainText('claude-opus-5-5');
        await expect(run1).toContainText('neo.mjs@14.3.0');
        await expect(run1).toContainText('neo-agent-skills@2.34.2');
        await expect(run1).toContainText('110.0s');
        await expect(run1).toContainText('80.0s');
        await expect(run1).toContainText('4,200');
        await expect(run1).toContainText('$0.38');

        const run3 = runRows.filter({hasText: '#3'});
        await expect(run3).toContainText('Task failed');
        await expect(run3).toContainText('timed out (SIGTERM)');
        await expect(run3).toContainText('3');
        await expect(run3).toContainText('300.0s');
        await expect(run3).toContainText('9,100');
        await expect(run3).toContainText('$0.85');

        // Click legacy row lacking `runDetails` -> shows cell-level provenance and graceful fallback EmptyState
        await resultRows.filter({hasText: 'arm-memory-graph'}).click();
        await expect(detailPanel.locator('.explorer-detail-title')).toContainText('arm-memory-graph');
        await expect(detailPanel.locator('.explorer-detail-summary')).toContainText('claude-sonnet-4-6');
        await expect(detailPanel.locator('.explorer-detail-fallback')).toContainText('Per-run provenance not exported for this cell');

        // Close panel cleanly
        await detailPanel.locator('.explorer-detail-close').click();
        await expect(detailPanel).toHaveCount(0);

        expect(errors.pageErrors).toEqual([]);
        expect(errors.consoleErrors).toEqual([]);
    });

    test('renders clear Neo empty states for all-pending and completely empty summary.json datasets with zero errors', async ({page}) => {
        const errors = trackErrors(page);

        // All-pending summary.json: shows empty state for runs while visibly rendering declared pending cells
        await page.goto(`${baseUrl}/apps/explorer/index.html?data=/fixtures/allPending.json`);

        const datasetEmpty = page.locator('.explorer-empty-state');
        await expect(datasetEmpty).toBeVisible({timeout: 20000});
        await expect(datasetEmpty).toContainText('No completed benchmark runs yet');
        await expect(page.locator('.explorer-results-grid')).toHaveCount(0);

        const pendingGrid = page.locator('.explorer-pending-grid');
        await expect(pendingGrid).toBeVisible();
        await expect(pendingGrid.locator('.neo-grid-row:visible')).toHaveCount(1);
        await expect(pendingGrid).toContainText('claude-fable-5-2');
        await expect(pendingGrid).toContainText('budget');

        // Empty summary.json: shows empty state, hides both grids
        await page.goto(`${baseUrl}/apps/explorer/index.html?data=/fixtures/empty.json`);

        await expect(datasetEmpty).toBeVisible({timeout: 20000});
        await expect(datasetEmpty).toContainText('No benchmark results yet');
        await expect(page.locator('.explorer-results-grid')).toHaveCount(0);
        await expect(page.locator('.explorer-pending-section')).toHaveCount(0);

        expect(errors.pageErrors).toEqual([]);
        expect(errors.consoleErrors).toEqual([]);
    });

    for (const buildTarget of [
        {label: 'dist/production', entryPath: '/dist/production/apps/explorer/index.html'},
        {label: 'dist/esm',        entryPath: '/dist/esm/apps/explorer/index.html'}
    ]) {
        test(`boots and operates as a standalone static site from ${buildTarget.label}`, async ({page}) => {
            const errors = trackErrors(page);

            await page.goto(`${baseUrl}${buildTarget.entryPath}?data=/fixtures/populated.json`);

            const resultRows  = page.locator('.explorer-results-grid .neo-grid-row:visible'),
                  pendingRows = page.locator('.explorer-pending-grid .neo-grid-row:visible'),
                  detailPanel = page.locator('.explorer-detail-panel');

            await expect(resultRows).toHaveCount(4, {timeout: 20000});
            await expect(pendingRows).toHaveCount(2);

            await page.getByLabel('Task').selectOption({label: 'grid-100k-multi-window'});
            await expect(resultRows).toHaveCount(2);

            await resultRows.filter({hasText: 'arm-a-react-ag-grid-mcp'}).click();
            await expect(detailPanel).toBeVisible();
            await expect(detailPanel).toContainText('Not comparable');
            await expect(detailPanel).toContainText('0.171.0');
            await expect(detailPanel).toContainText('Launch failure');

            expect(errors.pageErrors).toEqual([]);
            expect(errors.consoleErrors).toEqual([]);
        });
    }
});
