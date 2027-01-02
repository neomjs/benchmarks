import {spawnSync} from 'node:child_process';
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import BenchmarkSystemReporter from '../custom-reporter.js';
import {neoPort} from '../playwright.config.mjs';
import {ensurePortsFree} from './run-benchmarks.mjs';
import {
    DEFAULT_VIEWPORTS,
    METHODOLOGY_CAVEATS,
    REPORT_SCHEMA,
    evaluateArmComparisonVerdict,
    median,
    parseViewportSpec
} from '../tests/utils/first-readable-row-helpers.mjs';

const root    = fileURLToPath(new URL('../', import.meta.url)),
      project = 'chromium-prod';

/**
 * @summary Computes capture-on minus capture-off FCP and DOM-row overhead per arm and viewport width.
 * @param {Object[]} attempts
 * @returns {Object}
 */
export function summarizeCaptureOverhead(attempts) {
    const grouped = {};
    for (const attempt of attempts) {
        const key = `${attempt.arm}:${attempt.viewport.label}`;
        grouped[key] ??= {arm: attempt.arm, viewport: attempt.viewport.label, on: [], off: []};
        if (attempt.captureMode === 'screencast-png') {
            grouped[key].on.push(attempt);
        } else if (attempt.captureMode === 'capture-off') {
            grouped[key].off.push(attempt);
        }
    }

    const summary = {};
    for (const [key, bucket] of Object.entries(grouped)) {
        const onFcp  = median(bucket.on.map(a => a.observations?.fcpMs)),
              offFcp = median(bucket.off.map(a => a.observations?.fcpMs)),
              onDom  = median(bucket.on.map(a => a.observations?.firstDomRowMs)),
              offDom = median(bucket.off.map(a => a.observations?.firstDomRowMs));

        summary[key] = {
            arm              : bucket.arm,
            viewport         : bucket.viewport,
            captureOnCount   : bucket.on.length,
            captureOffCount  : bucket.off.length,
            fcpCaptureOnMs   : onFcp,
            fcpCaptureOffMs  : offFcp,
            fcpOverheadMs    : (Number.isFinite(onFcp) && Number.isFinite(offFcp)) ? Math.round((onFcp - offFcp) * 1000) / 1000 : null,
            domCaptureOnMs   : onDom,
            domCaptureOffMs  : offDom,
            domRowOverheadMs : (Number.isFinite(onDom) && Number.isFinite(offDom)) ? Math.round((onDom - offDom) * 1000) / 1000 : null
        };
    }

    return summary;
}

/**
 * @summary Removes any stale arm report file from a reused output directory before launching a fresh arm subprocess.
 * @param {string} outDir
 * @param {number} pair
 * @param {'neo'|'react'} arm
 * @returns {string}
 */
export function prepareArmOutputFile(outDir, pair, arm) {
    const armJsonPath = path.join(outDir, `arm-p${pair}-${arm}.json`);
    fs.rmSync(armJsonPath, {force: true});
    return armJsonPath;
}

/**
 * @summary Runs one fresh Playwright subprocess for a single arm (`neo` or `react`) under `chromium-prod`, `--workers=1`, `--retries=0`.
 * @param {Object} options
 * @returns {Object}
 */
function runArmSubprocess({arm, pair, armOrder, widths, outDir, runControls, dpr}) {
    const startedAt   = new Date().toISOString(),
          loadBefore  = os.loadavg(),
          logDir      = path.join(outDir, 'logs'),
          pwOutDir    = path.join(outDir, 'playwright', `p${pair}-${arm}`),
          jsonFile    = path.join(logDir, `playwright-p${pair}-${arm}.json`),
          logFile     = path.join(logDir, `p${pair}-${arm}.log`),
          armJsonPath = prepareArmOutputFile(outDir, pair, arm);

    fs.mkdirSync(logDir, {recursive: true});
    fs.mkdirSync(pwOutDir, {recursive: true});
    fs.rmSync(jsonFile, {force: true});

    // Free server ports between arms so every subprocess starts a fresh server cleanly
    ensurePortsFree(arm === 'neo' ? [neoPort] : [4173, 5174]);

    const env = {
        ...process.env,
        CI                             : 'true',
        NEO_FIRST_READABLE             : '1',
        FRAMEWORK                      : arm,
        APP                            : 'bigData',
        NEO_FIRST_READABLE_PAIR        : String(pair),
        NEO_FIRST_READABLE_ARM_ORDER   : armOrder.join(','),
        NEO_FIRST_READABLE_WIDTHS      : widths.map(w => w.label).join(','),
        NEO_FIRST_READABLE_OUT         : outDir,
        NEO_FIRST_READABLE_RUN_CONTROLS: runControls ? '1' : '0',
        NEO_FIRST_READABLE_DPR         : String(dpr),
        PLAYWRIGHT_JSON_OUTPUT_FILE    : jsonFile,
        NEO_BENCHMARK_SYSTEM_INFO_FILE : path.join(logDir, `system-info-p${pair}-${arm}.json`)
    };

    console.log(`\n=== Pair ${pair} | Arm: ${arm} | Order: ${armOrder.join(' -> ')} | Widths: ${widths.map(w => w.label).join(', ')} | Controls: ${runControls ? 'on' : 'off'} ===`);

    const result = spawnSync(process.execPath, [
        'node_modules/@playwright/test/cli.js',
        'test',
        'tests/narrow-screen-first-readable-row.spec.mjs',
        `--project=${project}`,
        '--workers=1',
        '--retries=0',
        '--output',
        pwOutDir
    ], {
        cwd     : root,
        env,
        encoding: 'utf8',
        stdio   : ['ignore', 'pipe', 'pipe']
    });

    const combinedLog = `${result.stdout || ''}${result.stderr || ''}`;
    fs.writeFileSync(logFile, combinedLog);
    process.stdout.write(combinedLog);

    const armReport = fs.existsSync(armJsonPath) ? JSON.parse(fs.readFileSync(armJsonPath, 'utf8')) : null;

    return {
        pair,
        arm,
        armOrder,
        recordedWidths: widths.map(w => w.label),
        runControls,
        startedAt,
        finishedAt    : new Date().toISOString(),
        loadBefore,
        loadAfter     : os.loadavg(),
        exitCode      : result.status,
        signal        : result.signal,
        logFile       : path.relative(outDir, logFile),
        armReportFile : armReport ? path.relative(outDir, armJsonPath) : null,
        armReport
    };
}

/**
 * @summary Verifies that production builds exist before running measurements and prints clear setup instructions if missing.
 */
function assertProductionBuildsPresent() {
    const neoProdIndex = path.join(root, 'apps/bigData/neo/dist/production/apps/bigdata/index.html'),
          neoProdProv  = path.join(root, 'apps/bigData/neo/dist/production/resources/engine-provenance.json'),
          reactPkg     = path.join(root, 'apps/bigData/react/node_modules/ag-grid-community/package.json');

    if (!fs.existsSync(neoProdIndex) || !fs.existsSync(neoProdProv)) {
        throw new Error(
            'Missing Neo Big Data production build (apps/bigData/neo/dist/production). Run `npm run setup` (or `node scripts/setup.mjs --neo-only`) first.'
        );
    }
    if (!fs.existsSync(reactPkg)) {
        throw new Error(
            'Missing React Big Data dependencies (apps/bigData/react/node_modules). Run `npm run setup` first.'
        );
    }
}

/**
 * @summary Orchestrates balanced cold-navigation first-readable-row runs across both production arms (`neo` and `react`) and all three viewports.
 */
export async function main(argv = process.argv.slice(2)) {
    const {values} = parseArgs({
        args   : argv,
        options: {
            pairs : {type: 'string', default: '2'},
            widths: {type: 'string', default: DEFAULT_VIEWPORTS.map(v => v.label).join(',')},
            out   : {type: 'string'},
            dpr   : {type: 'string', default: '1'}
        }
    });

    const pairs = Number(values.pairs),
          dpr   = Number(values.dpr);

    if (!Number.isSafeInteger(pairs) || pairs < 1) {
        throw new Error('--pairs must be a positive integer.');
    }
    if (!Number.isFinite(dpr) || dpr <= 0) {
        throw new Error('--dpr must be a positive number.');
    }

    const baseWidths = values.widths.split(',').map(s => s.trim()).filter(Boolean).map(parseViewportSpec);
    if (!baseWidths.length) {
        throw new Error('--widths must specify at least one <width>x<height> viewport.');
    }

    assertProductionBuildsPresent();

    const stamp  = new Date().toISOString().replace(/[:.]/g, '-'),
          outDir = path.resolve(root, values.out || path.join('test-results-data', 'first-readable-narrow', `run-${stamp}`));
    fs.mkdirSync(outDir, {recursive: true});

    const startedAt      = new Date().toISOString(),
          reporter       = new BenchmarkSystemReporter(),
          system         = reporter.getSystemInfo(),
          libraries      = reporter.getLibraryInfo(),
          gitHead        = spawnSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'}),
          executionOrder = [],
          subprocessRuns = [],
          allAttempts    = [],
          controlsByArm  = {};

    for (let pair = 1; pair <= pairs; pair++) {
        // Balanced arm order (Pair 1: neo -> react; Pair 2: react -> neo) and balanced width order
        const armOrder = pair % 2 === 1 ? ['neo', 'react'] : ['react', 'neo'],
              widths   = pair % 2 === 1 ? baseWidths : [...baseWidths].reverse();

        for (const arm of armOrder) {
            const runControls = pair === 1;
            executionOrder.push({pair, arm, armOrder, widths: widths.map(w => w.label), runControls});
            const sub = runArmSubprocess({arm, pair, armOrder, widths, outDir, runControls, dpr});
            subprocessRuns.push({
                pair          : sub.pair,
                arm           : sub.arm,
                armOrder      : sub.armOrder,
                recordedWidths: sub.recordedWidths,
                runControls   : sub.runControls,
                startedAt     : sub.startedAt,
                finishedAt    : sub.finishedAt,
                loadBefore    : sub.loadBefore,
                loadAfter     : sub.loadAfter,
                exitCode      : sub.exitCode,
                signal        : sub.signal,
                logFile       : sub.logFile,
                armReportFile : sub.armReportFile
            });

            if (sub.armReport?.attempts) {
                allAttempts.push(...sub.armReport.attempts);
            }
            if (sub.armReport?.controls) {
                controlsByArm[arm] = sub.armReport.controls;
            }
        }
    }

    const comparisonsByWidth = {};
    for (const vp of baseWidths) {
        const neoScored   = allAttempts
                  .filter(a => a.arm === 'neo' && a.viewport?.label === vp.label && a.captureMode === 'screencast-png')
                  .map(a => ({
                      supported            : a.readability?.supported,
                      readable             : a.readability?.readable,
                      skippedFrame         : a.readability?.skippedFrame,
                      firstReadableFrameMs : a.observations?.firstReadableFrameMs,
                      fcpMs                : a.observations?.fcpMs,
                      firstDomRowMs        : a.observations?.firstDomRowMs,
                      uncertaintyIntervalMs: a.observations?.uncertaintyIntervalMs
                  })),
              reactScored = allAttempts
                  .filter(a => a.arm === 'react' && a.viewport?.label === vp.label && a.captureMode === 'screencast-png')
                  .map(a => ({
                      supported            : a.readability?.supported,
                      readable             : a.readability?.readable,
                      skippedFrame         : a.readability?.skippedFrame,
                      firstReadableFrameMs : a.observations?.firstReadableFrameMs,
                      fcpMs                : a.observations?.fcpMs,
                      firstDomRowMs        : a.observations?.firstDomRowMs,
                      uncertaintyIntervalMs: a.observations?.uncertaintyIntervalMs
                  }));

        comparisonsByWidth[vp.label] = evaluateArmComparisonVerdict(
            neoScored,
            reactScored,
            'neo',
            'react',
            {plannedAttemptsPerArm: pairs}
        );
    }

    const captureOverhead = summarizeCaptureOverhead(allAttempts),
          failedRuns      = subprocessRuns.filter(r => r.exitCode !== 0 || !r.armReportFile),
          report          = {
              schema            : REPORT_SCHEMA,
              kind              : 'consolidated-startup-report',
              startedAt,
              finishedAt        : new Date().toISOString(),
              project,
              workers           : 1,
              retries           : 0,
              pairs,
              deviceScaleFactor : dpr,
              widths            : baseWidths,
              methodologyCaveats: METHODOLOGY_CAVEATS,
              host              : {
                  os               : system.os,
                  osVersion        : system.osVersion,
                  platform         : system.platform,
                  arch             : system.arch,
                  cores            : system.cpuCores,
                  model            : system.cpuModel,
                  totalMemoryGB    : system.totalMemory,
                  nodeVersion      : system.nodeVersion,
                  playwrightVersion: system.playwrightVersion,
                  gitCommit        : gitHead.status === 0 ? gitHead.stdout.trim() : null
              },
              libraries,
              executionOrder,
              subprocessRuns,
              attempts          : allAttempts,
              controls          : {
                  captureOverheadByArmAndWidth: captureOverhead,
                  byArm                       : controlsByArm
              },
              comparisonsByWidth,
              status            : failedRuns.length === 0 ? 'passed' : 'failed'
          };

    const reportPath = path.join(outDir, 'report.json');
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');

    console.log('\n============================================================');
    console.log('FIRST READABLE ROW — CONSOLIDATED SUMMARY (EMULATED VIEWPORTS)');
    console.log('============================================================');
    for (const vp of baseWidths) {
        const cmp   = comparisonsByWidth[vp.label],
              neo   = cmp.arms.neo,
              react = cmp.arms.react,
              neoIv = neo.conservativeIntervalMs ? `[${neo.conservativeIntervalMs.lowerMs}, ${neo.conservativeIntervalMs.upperMs}]` : 'n/a',
              rIv   = react.conservativeIntervalMs ? `[${react.conservativeIntervalMs.lowerMs}, ${react.conservativeIntervalMs.upperMs}]` : 'n/a';
        console.log(
            `${vp.label.padEnd(8)} | Neo median=${neo.medianFirstReadableMs}ms ${neoIv} (FCP=${neo.fcpMedianMs}ms DOM=${neo.domRowMedianMs}ms) ` +
            `| React median=${react.medianFirstReadableMs}ms ${rIv} (FCP=${react.fcpMedianMs}ms DOM=${react.domRowMedianMs}ms) ` +
            `| verdict=${cmp.verdict}${cmp.winner ? ` (${cmp.winner})` : ''} [${cmp.reasons.join('; ')}]`
        );
    }
    console.log(`\nReport JSON: ${path.relative(root, reportPath)}`);
    console.log(`Crops Dir  : ${path.relative(root, path.join(outDir, 'crops'))}`);

    if (failedRuns.length > 0) {
        throw new Error(`One or more subprocess runs failed (${failedRuns.map(r => `p${r.pair}-${r.arm}:exit=${r.exitCode}`).join(', ')}). Report retained at ${reportPath}`);
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(error => {
        console.error(error.message);
        process.exitCode = 1;
    });
}
