import {spawnSync}     from 'node:child_process';
import fs              from 'node:fs';
import path            from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs}     from 'node:util';

const __filename = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(__filename), '..');
const isInside = (parent, target) => { const rel = path.relative(parent, target); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); };

/** @summary Reads the built Neo bundle's `engine-provenance.json` version and stops if it differs from `package.json`. */
export function verifyBuiltNeoVersion(cwd = root, overrides = {}) {
    const provPath = overrides.bundleProvenancePath || path.join(cwd, 'apps/bigData/neo/dist/production/resources/engine-provenance.json');
    const pkgPath = overrides.packageJsonPath || path.join(cwd, 'apps/bigData/neo/package.json');
    if (!fs.existsSync(provPath)) throw new Error(`Missing Neo built bundle provenance at ${provPath}. Rebuild apps/bigData/neo.`);
    if (!fs.existsSync(pkgPath)) throw new Error(`Missing Neo package manifest at ${pkgPath}.`);
    const provenance = JSON.parse(fs.readFileSync(provPath, 'utf8'));
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const version = String(provenance?.version || '').trim();
    const packageVersion = String(pkg?.dependencies?.['neo.mjs'] || '').trim().replace(/^[\^~]/, '');
    if (!version || !packageVersion) throw new Error(`Missing version in ${provPath} or ${pkgPath}.`);
    if (version !== packageVersion) throw new Error(`Neo version mismatch: built bundle is ${version} (${provPath}), package.json declares ${packageVersion} (${pkgPath}). Rebuild apps/bigData/neo.`);
    return {version, packageVersion, provenance};
}

/** @summary Writes a heap diagnostic report JSON to its dedicated folder outside `test-results/`. */
export function writeHeapReport(reportFile, report) {
    fs.mkdirSync(path.dirname(reportFile), {recursive: true});
    fs.writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n');
}

/** @summary Runs a diagnostic body and always writes `reportFile` (recording partial data and failure reason if it throws). */
export async function runWithPartialReport(reportFile, report, fn) {
    try { await fn(report); return report; }
    catch (error) { report.status = 'inconclusive'; report.reason = error?.message || String(error); throw error; }
    finally { report.finishedAt = new Date().toISOString(); writeHeapReport(reportFile, report); }
}

/** @summary Builds an isolated run plan writing reports under `reports/big-data-heap/` (outside `test-results/` and `test-results-data/`). */
export function buildHeapRunPlan(args = process.argv.slice(2), env = process.env, cwd = root) {
    const {values} = parseArgs({args, strict: true, options: {pairs: {type: 'string'}, 'first-arm': {type: 'string'}, 'vdom-worker': {type: 'string'}, 'sample-interval-ms': {type: 'string'}, 'out-dir': {type: 'string'}}});
    const pairs = Number(values.pairs ?? env.NEO_HEAP_PAIRS ?? '1');
    if (!Number.isInteger(pairs) || pairs < 1) throw new Error(`--pairs must be a positive integer (got "${values.pairs ?? env.NEO_HEAP_PAIRS}").`);
    const firstArm = (values['first-arm'] ?? env.NEO_HEAP_FIRST_ARM ?? 'neo').trim().toLowerCase();
    if (firstArm !== 'neo' && firstArm !== 'react') throw new Error(`--first-arm must be "neo" or "react" (got "${firstArm}").`);
    const vdomRaw = values['vdom-worker'] ?? env.NEO_USE_VDOM_WORKER;
    if (vdomRaw !== undefined && vdomRaw !== '' && vdomRaw !== 'true' && vdomRaw !== 'false') throw new Error(`--vdom-worker must be "true" or "false" (got "${vdomRaw}").`);
    const sampleIntervalMs = Number(values['sample-interval-ms'] ?? env.NEO_HEAP_SAMPLE_INTERVAL_MS ?? '40');
    if (!Number.isFinite(sampleIntervalMs) || sampleIntervalMs < 10 || sampleIntervalMs > 5000) throw new Error(`--sample-interval-ms must be 10..5000 (got "${sampleIntervalMs}").`);

    const outputDir = path.resolve(cwd, values['out-dir'] ?? env.NEO_HEAP_OUT ?? path.join('reports', 'big-data-heap', `run-${new Date().toISOString().replace(/[:.]/g, '-')}`));
    for (const dir of ['test-results', 'test-results-data']) {
        if (isInside(path.resolve(cwd, dir), outputDir)) throw new Error(`Refusing heap output directory inside "${dir}/" (${outputDir}).`);
    }
    const pwScratch = path.resolve(cwd, 'test-results', 'big-data-heap');
    const childEnv = {
        ...env, NEO_BIG_DATA_HEAP: '1', FRAMEWORK: 'big-data-paired', APP: 'bigData',
        NEO_HEAP_OUT: outputDir, NEO_HEAP_PAIRS: String(pairs), NEO_HEAP_FIRST_ARM: firstArm, NEO_HEAP_SAMPLE_INTERVAL_MS: String(sampleIntervalMs),
        PLAYWRIGHT_JSON_OUTPUT_FILE: path.join(outputDir, 'playwright-results.json'), PLAYWRIGHT_OUTPUT_DIR: pwScratch,
        NEO_BENCHMARK_SYSTEM_INFO_FILE: path.join(outputDir, 'benchmark-system-info.json'),
        ...(vdomRaw === 'true' || vdomRaw === 'false' ? {NEO_USE_VDOM_WORKER: vdomRaw} : {})
    };
    return {
        pairs, firstArm, sampleIntervalMs, outputDir, reportFile: path.join(outputDir, 'big-data-heap-report.json'), childEnv,
        playwrightArgs: [path.join(cwd, 'node_modules/@playwright/test/cli.js'), 'test', 'tests/big-data-heap.spec.mjs', '--project=chromium-prod', '--workers=1', '--retries=0', '--output', pwScratch]
    };
}

/** @summary Verifies both production Big Data builds exist and the Neo bundle provenance matches `package.json`. */
export function assertProductionBuildsExist(cwd = root) {
    const missing = ['apps/bigData/neo/dist/production/apps/bigdata/index.html', 'apps/bigData/react/dist/index.html'].filter(rel => !fs.existsSync(path.join(cwd, rel)));
    if (missing.length) throw new Error(`Missing production Big Data builds:\n- ${missing.join('\n- ')}`);
    return verifyBuiltNeoVersion(cwd);
}

/** @summary CLI entrypoint for the opt-in paired Big Data multi-isolate heap diagnostic. */
export function main() {
    const neoBuild = assertProductionBuildsExist(root);
    const plan = buildHeapRunPlan(process.argv.slice(2), process.env, root);
    fs.mkdirSync(plan.outputDir, {recursive: true});
    console.log(`[BigData Heap] Neo ${neoBuild.version} (${neoBuild.provenance.source}) -> ${path.relative(root, plan.outputDir)}`);
    const result = spawnSync(process.execPath, plan.playwrightArgs, {cwd: root, env: plan.childEnv, stdio: 'inherit'});
    if (fs.existsSync(plan.reportFile)) console.log(`[BigData Heap] Report saved: ${path.relative(root, plan.reportFile)}`);
    process.exitCode = result.status ?? 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
    try { main(); } catch (err) { console.error(`[BigData Heap] ${err.message}`); process.exitCode = 1; }
}
