import assert                     from 'node:assert/strict';
import path                       from 'node:path';
import {fileURLToPath}            from 'node:url';
import {parseArgs}                from 'node:util';
import Ajv2020                    from 'ajv/dist/2020.js';
import addFormats                 from 'ajv-formats';
import fs                         from 'fs-extra';
import {buildExport, readResults} from './generate-agent-benchmark-summary.mjs';

/**
 * @module scripts/verify-agent-results
 * @summary Validates `agent-benchmarks/results/` against `agent-benchmarks/manifest.schema.json` and
 * `agent-benchmarks/pending.schema.json`, then checks what only code can verify: every `run-<k>` folder has a
 * manifest whose `run` fits `<k>` and `runs`, `endedAt >= startedAt`, no arm/model is pending and complete at once,
 * and `summary.json` matches `buildExport(await readResults(dir))` byte-for-byte.
 *
 * Usage: `node scripts/verify-agent-results.mjs [--dir <results-dir>] [--summary <summary-file>]`
 */

const __filename        = fileURLToPath(import.meta.url);
const repoRoot          = path.resolve(path.dirname(__filename), '..');
const defaultResultsDir = path.join(repoRoot, 'agent-benchmarks', 'results');
const runDirPattern     = /^run-(\d+)$/;

const ajv = new Ajv2020({allErrors: true});
addFormats(ajv);

const checkManifest = ajv.compile(await fs.readJson(path.join(repoRoot, 'agent-benchmarks', 'manifest.schema.json')));
const checkPending  = ajv.compile(await fs.readJson(path.join(repoRoot, 'agent-benchmarks', 'pending.schema.json')));

const isSameOrSubpath = (parent, child) => {
    const rel = path.relative(parent, child);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

const nonEmpty = value => typeof value === 'string' && value.trim().length > 0;

const modelKey = (harness, model) =>
    nonEmpty(harness) && nonEmpty(model) ? `${harness}\u0000${model}` : null;

/**
 * @summary Walks a results tree in code-point order, checking schemas, `run-<k>` folders, run indices, and timestamps.
 * @param {String} rootDir
 * @param {String} currentDir
 * @param {Object} state
 * @returns {Promise<void>}
 */
async function scanResultsTree(rootDir, currentDir, state) {
    const entries = (await fs.readdir(currentDir, {withFileTypes: true}))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
        const entryPath   = path.join(currentDir, entry.name),
              displayPath = path.relative(rootDir, entryPath) || entry.name;

        if (entry.isDirectory()) {
            if (runDirPattern.test(entry.name)) {
                const children = await fs.readdir(entryPath, {withFileTypes: true});
                if (!children.some(child => child.name === 'manifest.json' && child.isFile())) {
                    state.errors.push(`${displayPath}: orphaned run directory missing manifest.json`);
                }
            }
            await scanResultsTree(rootDir, entryPath, state);
            continue;
        }
        if (entry.name !== 'manifest.json' && entry.name !== 'pending.json') continue;

        const isManifest = entry.name === 'manifest.json';
        isManifest ? state.manifestCount++ : state.pendingCount++;

        let data;
        try {
            data = JSON.parse(await fs.readFile(entryPath, 'utf8'));
        } catch (err) {
            state.errors.push(`${displayPath}: invalid JSON (${err.message})`);
            state.hasJsonError = true;
            continue;
        }

        const check = isManifest ? checkManifest : checkPending;
        if (!check(data)) {
            state.errors.push(...ajv.errorsText(check.errors, {dataVar: displayPath, separator: '\n'}).split('\n'));
        }
        if (!data || typeof data !== 'object' || Array.isArray(data)) continue;

        if (isManifest) {
            const parentName = path.basename(currentDir);
            if (runDirPattern.test(parentName) && Number.isInteger(data.run) && parentName !== `run-${data.run}`) {
                state.errors.push(`${displayPath}: run (${data.run}) does not match parent directory "${parentName}"`);
            }
            if (Number.isInteger(data.run) && Number.isInteger(data.runs) && data.run > data.runs) {
                state.errors.push(`${displayPath}: run (${data.run}) exceeds runs (${data.runs})`);
            }
            if (Date.parse(data.endedAt) < Date.parse(data.startedAt)) {
                state.errors.push(`${displayPath}: endedAt (${data.endedAt}) precedes startedAt (${data.startedAt})`);
            }
            state.manifests.push({dirPath: currentDir, displayPath, data});
        } else {
            state.pending.push({dirPath: currentDir, displayPath, data});
        }
    }
}

/**
 * @summary Ensures no arm/model is both pending and complete, and no pending declaration is duplicated.
 * @param {Array<{dirPath: String, displayPath: String, data: Object}>} manifests
 * @param {Array<{dirPath: String, displayPath: String, data: Object}>} pending
 * @param {String[]} errors
 * @returns {void}
 */
function checkPendingMutualExclusion(manifests, pending, errors) {
    const completed = new Map(),
          seen      = new Map();

    for (const entry of manifests) {
        const model = nonEmpty(entry.data.model) ? entry.data.model : entry.data.requestedModel,
              key   = modelKey(entry.data.harness, model);
        if (key && !completed.has(key)) completed.set(key, entry.displayPath);
    }

    for (const entry of pending) {
        const {harness, model} = entry.data,
              key              = modelKey(harness, model),
              overlap          = key ? completed.get(key) : null;

        if (key && seen.has(key)) {
            errors.push(`${entry.displayPath}: duplicate pending declaration for (${harness}, ${model}); already in ${seen.get(key)}`);
        } else if (key) {
            seen.set(key, entry.displayPath);
        }
        if (overlap) {
            errors.push(`${entry.displayPath}: pending declaration for (${harness}, ${model}) conflicts with completed run in ${overlap}`);
        }

        const dirConflict = manifests.find(m => isSameOrSubpath(entry.dirPath, m.dirPath) || isSameOrSubpath(m.dirPath, entry.dirPath));
        if (dirConflict && dirConflict.displayPath !== overlap) {
            errors.push(`${entry.displayPath}: directory scope declares both pending.json and completed run ${dirConflict.displayPath}`);
        }
    }
}

/**
 * @summary Verifies an agent-benchmarks results directory against both JSON Schemas, relational rules, and `summary.json`.
 * @param {Object} [options]
 * @param {String} [options.dir=defaultResultsDir] Results root directory to verify
 * @param {String|null} [options.summaryPath=null] Optional explicit path to `summary.json` (defaults to `<dir>/summary.json`)
 * @param {Boolean} [options.allowMissingRoot=false] When true, a non-existent `dir` passes (default repo state)
 * @returns {Promise<{ok: Boolean, dir: String, manifests: Number, pending: Number, summaryChecked: Boolean, errors: String[], message: String}>}
 */
export async function verifyAgentResults({dir = defaultResultsDir, summaryPath = null, allowMissingRoot = false} = {}) {
    const resolvedDir         = path.resolve(dir),
          resolvedSummaryPath = summaryPath ? path.resolve(summaryPath) : path.join(resolvedDir, 'summary.json'),
          summaryLabel        = isSameOrSubpath(resolvedDir, resolvedSummaryPath)
              ? (path.relative(resolvedDir, resolvedSummaryPath) || 'summary.json')
              : resolvedSummaryPath;

    const rootStat = await fs.stat(resolvedDir).catch(() => null);
    if (!rootStat?.isDirectory()) {
        const ok  = !rootStat && Boolean(allowMissingRoot),
              msg = ok
                  ? `Results directory does not exist yet (${resolvedDir}): 0 manifests, 0 pending — OK`
                  : (rootStat ? `Results path is not a directory: ${resolvedDir}` : `Results directory does not exist: ${resolvedDir}`);
        return {ok, dir: resolvedDir, manifests: 0, pending: 0, summaryChecked: false, errors: ok ? [] : [msg], message: msg};
    }

    const state = {manifests: [], pending: [], manifestCount: 0, pendingCount: 0, hasJsonError: false, errors: []};
    await scanResultsTree(resolvedDir, resolvedDir, state);
    checkPendingMutualExclusion(state.manifests, state.pending, state.errors);

    const summaryExists  = await fs.pathExists(resolvedSummaryPath),
          summaryChecked = summaryExists || state.manifestCount > 0 || state.pendingCount > 0;

    if (summaryChecked && !summaryExists) {
        state.errors.push(`${summaryLabel}: missing summary.json; run \`npm run agent-benchmark:summary\``);
    } else if (summaryChecked && !state.hasJsonError) {
        try {
            const actual   = await fs.readFile(resolvedSummaryPath, 'utf8'),
                  expected = `${JSON.stringify(buildExport(await readResults(resolvedDir)), null, 2)}\n`;
            assert.strictEqual(actual, expected);
        } catch (err) {
            if (err instanceof assert.AssertionError) {
                state.errors.push(`${summaryLabel}: drifted from recomputed summary; regenerate with \`npm run agent-benchmark:summary\`\n${err.message}`);
            } else if (state.errors.length === 0) {
                state.errors.push(`Failed to recompute summary: ${err.message}`);
            }
        }
    }

    const ok      = state.errors.length === 0,
          message = ok
              ? `Verified ${resolvedDir}: ${state.manifestCount} manifest(s), ${state.pendingCount} pending${summaryChecked ? ', summary.json deterministic' : ''} — OK`
              : `Verification failed for ${resolvedDir} with ${state.errors.length} error(s)`;

    return {ok, dir: resolvedDir, manifests: state.manifestCount, pending: state.pendingCount, summaryChecked, errors: state.errors, message};
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
    const usage = 'Usage: node scripts/verify-agent-results.mjs [--dir <results-dir>] [--summary <summary-file>]';
    let parsed;
    try {
        parsed = parseArgs({args: process.argv.slice(2), options: {dir: {type: 'string'}, summary: {type: 'string'}, help: {type: 'boolean', short: 'h'}}, allowPositionals: true});
        if (parsed.positionals.length > 1) throw new Error(`Unexpected argument: ${parsed.positionals[1]}`);
        if (parsed.values.dir === '' || parsed.values.summary === '') throw new Error('Option value cannot be empty');
    } catch (err) {
        console.error(`${err.message}\n${usage}`);
        process.exit(1);
    }
    if (parsed.values.help) {
        console.log(usage);
        process.exit(0);
    }

    const explicitDir = parsed.values.dir ?? parsed.positionals[0] ?? null,
          result      = await verifyAgentResults({dir: explicitDir ?? defaultResultsDir, summaryPath: parsed.values.summary ?? null, allowMissingRoot: explicitDir === null});

    console[result.ok ? 'log' : 'error'](result.message);
    if (!result.ok) {
        result.errors.forEach(error => console.error(`  - ${error}`));
        process.exit(1);
    }
}
