import {chromium} from '@playwright/test';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {parseArgs} from 'node:util';
import {fileURLToPath} from 'node:url';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';

import BenchmarkSystemReporter from '../custom-reporter.js';
import {buildBenchmarkConfig} from './run-benchmarks.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const project = 'chromium-prod';
const frameworks = ['neo', 'react'];

/**
 * @summary Reads each Playwright test outcome and its recorded metrics and diagnostics.
 * @param {Object[]} suites Playwright JSON suites.
 * @returns {Object[]}
 */
function readTests(suites) {
    return suites.flatMap(suite => [
        ...(suite.specs ?? []).flatMap(spec => spec.tests.map(test => {
            const metrics = {};
            const diagnostic = {};

            for (const {type, description} of test.annotations) {
                if (type === 'performance') {
                    Object.assign(metrics, JSON.parse(description));
                } else if (type === 'engineProvenance' || type.startsWith('workerMessages') || type.startsWith('highBuffer')) {
                    diagnostic[type] = JSON.parse(description);
                }
            }

            return {
                title: spec.title,
                project: test.projectName,
                status: test.status,
                metrics,
                ...(Object.keys(diagnostic).length ? {diagnostic} : {})
            };
        })),
        ...readTests(suite.suites ?? [])
    ]);
}

/**
 * @summary Runs and retains one arm with its own Playwright JSON, logs, artifacts and host-load samples.
 * @param {Object} config Shared benchmark environment builder.
 * @param {String} outputDir Fresh output directory for the comparison.
 * @param {Number} pair Pair index.
 * @param {String} framework Neo or React.
 * @returns {Object}
 */
function runArm(config, outputDir, pair, framework) {
    const runDir = path.join(outputDir, 'test-results-data', framework, 'big-data');
    const artifacts = path.join(outputDir, 'raw', `pair-${pair}-${framework}`);
    const resultsFile = path.join(runDir, `test-results-run-${pair}.json`);
    fs.ensureDirSync(runDir);
    fs.ensureDirSync(artifacts);

    const startedAt = new Date().toISOString();
    const loadBefore = os.loadavg();
    const env = {
        ...config.buildChildEnv(framework, 'big-data'),
        NEO_BENCHMARK_SYSTEM_INFO_FILE: path.join(artifacts, 'benchmark-system-info.json'),
        PLAYWRIGHT_JSON_OUTPUT_FILE: resultsFile
    };
    const log = fs.openSync(path.join(artifacts, 'stdout.log'), 'wx');
    console.log(`Pair ${pair}, ${framework}: ${path.relative(root, resultsFile)}`);

    let result;
    try {
        result = spawnSync(process.execPath, [
            'node_modules/@playwright/test/cli.js', 'test', `tests/${framework}-big-data.spec.mjs`,
            `--project=${project}`, '--workers=1', '--retries=0', '--output', path.join(artifacts, 'playwright')
        ], {cwd: root, env, stdio: ['ignore', log, log]});
    } finally {
        fs.closeSync(log);
    }

    const finishedAt = new Date().toISOString();
    const loadAfter = os.loadavg();
    const raw = fs.existsSync(resultsFile) ? fs.readFileSync(resultsFile) : null;
    let report, tests, reportError;
    if (raw) {
        try {
            report = JSON.parse(raw);
            tests = readTests(report.suites);
        } catch (error) {
            reportError = error.message;
        }
    }

    return {
        pair, framework, startedAt, finishedAt, loadBefore, loadAfter,
        exitCode: result.status,
        signal: result.signal,
        ...(result.error ? {error: result.error.message} : {}),
        ...(reportError ? {reportError} : {}),
        stats: report?.stats ?? null,
        rawPlaywrightSha256: raw ? createHash('sha256').update(raw).digest('hex') : null,
        tests: tests ?? []
    };
}

/**
 * @summary Runs paired Chromium production comparisons, retaining the receipt even when tests fail.
 */
async function main() {
    const {values} = parseArgs({
        options: {pairs: {type: 'string', default: '5'}}
    });
    const pairs = Number(values.pairs);
    if (!Number.isSafeInteger(pairs) || pairs < 1) {
        throw new Error('--pairs must be a positive integer.');
    }

    const provenance = fs.readJsonSync(path.join(root, 'apps/bigData/neo/resources/engine-provenance.json'));
    const reporter = new BenchmarkSystemReporter();
    const installedVersion = (app, packageName) =>
        fs.readJsonSync(path.join(root, 'apps/bigData', app, 'node_modules', packageName, 'package.json')).version;
    const libraries = {
        neo: installedVersion('neo', 'neo.mjs'),
        react: installedVersion('react', 'react'),
        agGrid: installedVersion('react', 'ag-grid-community')
    };
    if (provenance.source !== 'npm-package' || provenance.overlaid || provenance.version !== libraries.neo) {
        throw new Error('Build the pinned published Neo package with npm run setup before running the comparison.');
    }

    const resultsRoot = path.join(root, 'test-results');
    fs.ensureDirSync(resultsRoot);
    const lock = path.join(resultsRoot, 'paired-big-data.lock');
    fs.mkdirSync(lock);

    try {
        const outputDir = fs.mkdtempSync(path.join(resultsRoot, 'paired-big-data-'));
        const receiptPath = path.join(outputDir, 'receipt.json');
        const system = reporter.getSystemInfo();
        const browser = await chromium.launch();
        let browserVersion;
        try {
            browserVersion = `Chromium Headless Shell ${browser.version()}`;
        } finally {
            await browser.close();
        }

        const fixture = spawnSync('git', ['rev-parse', 'HEAD'], {cwd: root, encoding: 'utf8'});
        const receipt = {
            fixture: fixture.status === 0 ? fixture.stdout.trim() : null,
            neo: libraries.neo,
            agGrid: libraries.agGrid,
            react: libraries.react,
            expectedUseVdomWorker: false,
            pairs, project,
            workers: 1,
            retries: 0,
            cpuThrottle: 1,
            startedAt: new Date().toISOString(),
            host: {
                os: system.os,
                osVersion: system.osVersion,
                platform: system.platform,
                arch: system.arch,
                cores: system.cpuCores,
                model: system.cpuModel,
                totalMemoryGB: system.totalMemory,
                nodeVersion: system.nodeVersion,
                playwrightVersion: system.playwrightVersion,
                browser: browserVersion
            },
            neoTopology: {
                configuredUseVdomWorker: false,
                observedSeparateVdomWorker: null,
                verification: 'The stock Neo beforeEach assertion checks both properties for every test.'
            },
            runs: []
        };
        const config = buildBenchmarkConfig(['--suite=big-data', '--vdom-worker=false', '--cpu-throttle=1'], process.env, root);

        for (let pair = 1; pair <= pairs; pair++) {
            const order = pair % 2 === 1 ? frameworks : [...frameworks].reverse();
            for (const framework of order) {
                receipt.runs.push(runArm(config, outputDir, pair, framework));
                fs.writeJsonSync(receiptPath, receipt, {spaces: 2});
            }
        }

        const incomplete = receipt.runs.some(run =>
            run.exitCode !== 0 || run.reportError || !run.tests.length || run.tests.some(test => test.status !== 'expected' ||
                (run.framework === 'neo' && (test.diagnostic?.engineProvenance?.source !== 'npm-package' ||
                    test.diagnostic.engineProvenance.version !== receipt.neo)))
        );
        if (incomplete) {
            throw new Error(`The comparison contains incomplete or failed runs. Receipt: ${receiptPath}`);
        }

        receipt.neoTopology.observedSeparateVdomWorker = false;
        fs.writeJsonSync(receiptPath, receipt, {spaces: 2});
        const lastRun = receipt.runs.at(-1);
        fs.copyFileSync(
            path.join(outputDir, 'raw', `pair-${lastRun.pair}-${lastRun.framework}`, 'benchmark-system-info.json'),
            path.join(outputDir, 'benchmark-system-info.json')
        );

        for (const [script, argument, report] of [
            ['generate-big-data-report.mjs', '--framework=neo', 'BENCHMARK_RESULTS_NEO_BIG_DATA.md'],
            ['generate-big-data-report.mjs', '--framework=react', 'BENCHMARK_RESULTS_REACT_BIG_DATA.md'],
            ['generate-combined-big-data-report.mjs', '--receipt=receipt.json', 'COMBINED_BIG_DATA_REPORT.md']
        ]) {
            const result = spawnSync(process.execPath, [path.join(root, 'scripts', script), argument], {
                cwd: outputDir,
                stdio: 'inherit'
            });
            if (result.status !== 0 || !fs.existsSync(path.join(outputDir, report))) {
                throw new Error(`Report generation failed for ${script}. Receipt: ${receiptPath}`);
            }
        }

        console.log(`Paired benchmark outputs: ${outputDir}`);
    } finally {
        fs.rmdirSync(lock);
    }
}

main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
