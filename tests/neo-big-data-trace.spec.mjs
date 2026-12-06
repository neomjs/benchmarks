import {test, expect} from '@playwright/test';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import BenchmarkSystemReporter from '../custom-reporter.js';
import {
    assertNeoVdomWorkerTopology,
    configureNeoVdomWorker,
    isCellInViewportInBrowser,
    measureMainThreadProbeInBrowser,
    selectBigDataComboboxItemInBrowser
} from './utils/browser-test-helpers.mjs';
import {
    activateHopTraceInBrowser,
    buildHopTrace,
    drainHopTraceInBrowser,
    estimateClockOffset,
    formatHopTable,
    frameName,
    installHopTraceAppProbesInBrowser,
    installHopTraceFrameRecorderInBrowser,
    installHopTraceMainProbesInBrowser,
    pingHopTraceClockInBrowser,
    requiredSeams,
    returnToOriginInBrowser,
    runHopTraceChainInBrowser,
    scrollScenarios
} from './utils/hop-trace-helpers.mjs';

/**
 * Traces ONE hop of each grid scroll scenario of `neo-big-data.spec.mjs` by stage and animation frame, with probes
 * installed at run time (no Engine or app source changes) and no measured number produced: this spec is a diagnosis
 * tool, it never writes a `performance` annotation, and the measured spec is not touched. See REPRODUCIBILITY.md.
 *
 * Opt-in: `playwright.config.mjs` ignores this spec unless NEO_TRACE=1, which only `npm run benchmark:trace:neo-scroll` sets.
 * A hop that is not `complete` (no landing of the grid view's own flight, or a stage without an end stamp) fails the run
 * after the JSON is written.
 *
 * Knobs (environment):
 *   NEO_TRACE_HOP        1-based hop to trace, 2..8 (default 3: hop 1 is the warm-up)
 *   NEO_TRACE_SCENARIOS  comma list of scenario names (default: all three)
 *   NEO_TRACE_ENTRY      page to open (default '/apps/bigdata/', what the measured spec opens)
 *   NEO_TRACE_ENGINE     Engine version or git sha prefix the run must have been built from
 *   NEO_TRACE_OUT        output directory (default test-results-data/hop-trace)
 */

// Every browser runs headless
test.use({headless: true});

const SETTLE_MS = 250,
      ORIGIN_MS = 400;

/**
 * @summary Fingerprints a file the trace was built from, so a JSON says which spec and helpers it was calibrated against.
 * @param {string} file
 * @returns {string}
 */
const sha256 = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 16);

/**
 * @summary The first three firstnames of the grid, the signal that a data change reached the DOM (same probe as the measured spec).
 * @returns {string[]}
 */
const getNeoGridNames = () => {
    const names = [];

    for (let i = 0; i < 3; i++) {
        const cell = document.querySelector(`.neo-grid-row[data-row-id="${i}"] .neo-grid-cell[data-field="firstname"]`);
        if (cell) names.push(cell.textContent.trim());
    }

    return names
};

test('should trace one hop of each grid scroll scenario by stage and frame', async ({headless, page, browserName}, testInfo) => {
    test.skip(browserName !== 'chromium', 'The hop trace reads Chromium frame scheduling.');
    test.setTimeout(180000);

    expect(headless, 'every browser runs headless').toBe(true);

    const startedAt  = new Date().toISOString(),
          hopNumber  = Number(process.env.NEO_TRACE_HOP || 3),
          hopIndex   = hopNumber - 1,
          requested  = (process.env.NEO_TRACE_SCENARIOS ?? '').split(',').map(name => name.trim()).filter(Boolean),
          names      = requested.length ? requested : Object.keys(scrollScenarios),
          entry      = process.env.NEO_TRACE_ENTRY || '/apps/bigdata/',
          pageErrors = [],
          loadBefore = os.loadavg();

    expect(Number.isInteger(hopNumber) && hopNumber >= 2 && hopNumber <= 8, 'NEO_TRACE_HOP must be an integer from 2 to 8 (hop 1 is the warm-up)').toBe(true);

    for (const name of names) {
        expect(scrollScenarios[name], `unknown scenario "${name}"`).toBeTruthy();
    }

    // Unlike the measured spec, console messages are not forwarded with a page.evaluate() each: the hops stay unperturbed
    page.on('pageerror', error => pageErrors.push(String(error).slice(0, 300)));
    page.on('console', message => message.type() === 'error' && pageErrors.push(message.text().slice(0, 300)));

    await configureNeoVdomWorker(page);

    await page.addInitScript({
        content: `
            (${installHopTraceFrameRecorderInBrowser.toString()})();
            window.isCellInViewport           = ${isCellInViewportInBrowser.toString()};
            window.measureMainThreadProbe     = ${measureMainThreadProbeInBrowser.toString()};
            window.selectComboboxItem         = ${selectBigDataComboboxItemInBrowser.toString()};
        `
    });

    await page.goto(entry);
    await page.waitForFunction(() => document.querySelector('[role="grid"]'));

    const topology = await assertNeoVdomWorkerTopology(page),
          {engineProvenance} = topology;

    // The trace follows the App-worker diff arm; a VDom worker would add stages this probe set does not cover
    expect(topology, 'trace the arm that diffs inside the App worker (NEO_USE_VDOM_WORKER=false)').toMatchObject({useVdomWorker: false, hasVdomWorker: false});
    expect(engineProvenance, 'engine-provenance.json must be served: run scripts/setup.mjs first').toBeTruthy();

    const wantedEngine = process.env.NEO_TRACE_ENGINE?.trim();

    if (wantedEngine) {
        expect(
            engineProvenance.version === wantedEngine || engineProvenance.gitSha?.startsWith(wantedEngine),
            `engine provenance ${JSON.stringify(engineProvenance)} is not NEO_TRACE_ENGINE=${wantedEngine}`
        ).toBe(true);
    }

    testInfo.annotations.push({type: 'engineProvenance', description: JSON.stringify(engineProvenance)});

    const appWorker = page.workers().find(worker => /worker\/App\.mjs|appworker\.js/.test(worker.url()));
    expect(appWorker, 'the App worker must be a dedicated worker the page can reach (useSharedWorkers: false)').toBeTruthy();

    const environment = await page.evaluate(() => ({
        href                 : location.href,
        pathname             : location.pathname,
        neoEnvironment       : Neo.config.environment,
        useVdomWorker        : Neo.config.useVdomWorker,
        useSharedWorkers     : Neo.config.useSharedWorkers,
        renderQueueDamDelayMs: Neo.Main?.renderQueueDamDelay ?? null,
        documentHidden       : document.hidden,
        visibilityState      : document.visibilityState,
        userAgent            : navigator.userAgent,
        devicePixelRatio     : window.devicePixelRatio,
        viewport             : [innerWidth, innerHeight]
    }));

    environment.appWorkerUrl = appWorker.url();
    environment.entry        = entry;
    environment.cpuThrottle  = Number(process.env.NEO_CPU_THROTTLE || 1);
    environment.project      = testInfo.project.name;
    environment.browser      = page.context().browser()?.version() ?? null;
    environment.headless     = headless;

    expect(environment.documentHidden, 'a hidden document drains Neo\'s render queue without a frame').toBe(false);

    /* ---- the scenario setup of the measured spec: 100k rows, then 200 columns, then settled ---- */
    await page.evaluate(() => window.selectComboboxItem('Amount Rows', '100000'));
    await page.waitForFunction(() => document.querySelector('[role="grid"]')?.getAttribute('aria-rowcount') === '100001', null, {timeout: 60000});

    const namesBefore200Cols = await page.evaluate(getNeoGridNames);

    await page.evaluate(() => window.selectComboboxItem('Amount Columns', '200'));
    await page.waitForFunction(initial => {
        const grid  = document.querySelector('[role="grid"]'),
              names = [];

        for (let i = 0; i < 3; i++) {
            const cell = document.querySelector(`.neo-grid-row[data-row-id="${i}"] .neo-grid-cell[data-field="firstname"]`);
            if (cell) names.push(cell.textContent.trim());
        }

        return grid && grid.getAttribute('aria-colcount') === '200' && names.length === initial.length && names.some((name, i) => name !== initial[i])
    }, namesBefore200Cols, {timeout: 60000});

    await page.waitForFunction(() => {
        const vScroll = document.querySelector('.neo-grid-view'),
              hScroll = document.querySelector('.neo-grid-horizontal-scrollbar'),
              numCell = document.querySelector('.neo-grid-row[data-row-id="0"] .neo-grid-cell[data-field="number7"]');

        return vScroll && vScroll.scrollHeight > 3000000 && vScroll.scrollTop === 0 &&
               hScroll && hScroll.scrollWidth > 15000 && numCell && numCell.textContent.trim().length > 0
    }, null, {timeout: 60000});

    /* ---- probes: installed now, against the final grid, in both realms ---- */
    const mainProbes = await page.evaluate(installHopTraceMainProbesInBrowser),
          appProbes  = await appWorker.evaluate(installHopTraceAppProbesInBrowser),
          missing    = [
              ...requiredSeams.main.filter(label => !mainProbes.found[label]).map(label => 'main: ' + label),
              ...requiredSeams.app .filter(label => !appProbes.found[label]) .map(label => 'app: '  + label)
          ];

    expect(missing, 'seams the trace needs are missing at this Engine revision').toEqual([]);
    expect(appProbes.grid?.viewId, 'the grid container and its view must be reachable from the App worker').toBeTruthy();

    const clock = estimateClockOffset(await page.evaluate(pingHopTraceClockInBrowser, 40));
    expect(clock, 'the App worker must answer the clock ping').toBeTruthy();

    /* ---- one hop per scenario ---- */
    const traces = [];

    for (const name of names) {
        const scenario = {name, ...scrollScenarios[name]};

        await page.evaluate(returnToOriginInBrowser, ORIGIN_MS);
        await appWorker.evaluate(activateHopTraceInBrowser);

        const chain      = await page.evaluate(runHopTraceChainInBrowser, {axis: scenario.axis, hops: scenario.hops, hopIndex, name, settleMs: SETTLE_MS}),
              appRecords = await appWorker.evaluate(drainHopTraceInBrowser),
              trace      = buildHopTrace({scenario, hopIndex, chain, appRecords, clock, grid: appProbes.grid, settleMs: SETTLE_MS});

        expect(chain.hidden, 'the document must stay visible during the hop').toEqual([false, false]);
        // Soft: the run still writes its JSON, `complete: false` and all, before it fails
        expect.soft(trace.incomplete, `the ${name} hop is not a complete trace of the grid view's own flight`).toEqual([]);

        traces.push(trace);
        console.log('\n' + formatHopTable(trace));
    }

    // The same ping after the hops: an offset that moved says the corrections above are not to be trusted
    const clockAfter = estimateClockOffset(await page.evaluate(pingHopTraceClockInBrowser, 40));

    /* ---- one JSON per run ---- */
    const measuredSpec = path.resolve('tests/neo-big-data.spec.mjs'),
          fixture      = spawnSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8'}),
          dirty        = spawnSync('git', ['status', '--porcelain', '--', 'tests', 'scripts', 'package.json', 'playwright.config.mjs'], {encoding: 'utf8'}),
          system       = new BenchmarkSystemReporter().getSystemInfo(),
          engineLabel  = (engineProvenance.gitSha ?? engineProvenance.version ?? 'unknown').slice(0, 10),
          outDir       = path.resolve(process.env.NEO_TRACE_OUT || 'test-results-data/hop-trace'),
          entryLabel   = String(environment.neoEnvironment).replace(/[^a-z0-9]+/gi, '-'),
          outFile      = path.join(outDir, `hop-trace-${engineLabel}-${entryLabel}-${startedAt.replace(/[:.]/g, '-')}-r${testInfo.repeatEachIndex}.json`);

    const result = {
        schema          : 'neo-hop-trace/1',
        startedAt,
        finishedAt      : new Date().toISOString(),
        hop             : {number: hopNumber, index: hopIndex, of: 8, note: 'hop 1 is the first-hop warm-up and is never traced'},
        engineProvenance,
        environment,
        clock           : {
            ...clock,
            afterOffsetMs: clockAfter?.offsetMs ?? null,
            driftMs      : clockAfter ? Math.round((clockAfter.offsetMs - clock.offsetMs) * 1000) / 1000 : null,
            note         : 'offset = App worker stamp minus main stamp at one instant; worker stamps were corrected by it; performance.now() is coarsened to 0.1 ms'
        },
        seams           : {main: mainProbes.found, app: appProbes.found, grid: appProbes.grid},
        host            : {
            os: system.os, osVersion: system.osVersion, platform: system.platform, arch: system.arch,
            cores: system.cpuCores, model: system.cpuModel, totalMemoryGB: system.totalMemory,
            nodeVersion: system.nodeVersion, playwrightVersion: system.playwrightVersion,
            loadAverageBefore: loadBefore, loadAverageAfter: os.loadavg()
        },
        fixture         : {
            commit             : fixture.status === 0 ? fixture.stdout.trim() : null,
            uncommittedHarness : dirty.status === 0 ? dirty.stdout.split('\n').filter(Boolean).length : null,
            measuredSpecSha256 : sha256(measuredSpec),
            helpersSha256      : sha256(path.resolve('tests/utils/browser-test-helpers.mjs')),
            traceHelpersSha256 : sha256(path.resolve('tests/utils/hop-trace-helpers.mjs')),
            traceSpecSha256    : sha256(path.resolve('tests/neo-big-data-trace.spec.mjs'))
        },
        pageErrors      : [...new Set(pageErrors)].slice(0, 10),
        scenarios       : traces
    };

    fs.mkdirSync(outDir, {recursive: true});
    fs.writeFileSync(outFile, JSON.stringify(result, null, 2) + '\n');

    // `workerMessages*` is one of the annotation families run-paired-big-data.mjs keeps as a diagnostic
    testInfo.annotations.push({
        type       : 'workerMessagesHopTrace',
        description: JSON.stringify({
            file     : path.relative(process.cwd(), outFile),
            hop      : hopNumber,
            scenarios: traces.map(trace => ({
                scenario    : trace.scenario,
                complete    : trace.complete,
                hopTvsMs    : trace.hopTvsMs,
                appliedFrame: trace.frameFloor.appliedFrame,
                replyBeforeEarliestRaf: trace.frameFloor.replyBeforeEarliestRaf,
                replyMarginMs: trace.frameFloor.replyMarginMs,
                stages      : Object.fromEntries(trace.stages.map(stage => [stage.key, [stage.durationMs, frameName(stage.frame)]])),
                counts      : {scrollEvents: trace.counts.scrollEvents, syncBodiesCalls: trace.counts.syncBodiesCalls, flights: trace.counts.flights}
            }))
        })
    });

    console.log(`\n[Trace] engine ${engineLabel}, ${environment.pathname} (${environment.neoEnvironment}), hop ${hopNumber}/8: ${path.relative(process.cwd(), outFile)}`);
});
