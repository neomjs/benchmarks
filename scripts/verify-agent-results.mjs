import fs                         from 'fs-extra';
import path                       from 'node:path';
import {fileURLToPath}            from 'node:url';
import {buildExport, readResults} from './generate-agent-benchmark-summary.mjs';

/**
 * @module scripts/verify-agent-results
 * @summary Validates `agent-benchmarks/results/` artifacts and summary determinism for CI and local checks.
 *
 * Enforces the live run-manifest schema emitted by `buildRunManifest` in
 * `agent-benchmarks/runner/runAgentBenchmark.mjs`, the `pending.json` declaration contract consumed by
 * `scripts/generate-agent-benchmark-summary.mjs`, mutual exclusion between pending declarations and completed runs,
 * absence of orphaned `run-<k>` directories lacking `manifest.json`, and byte-for-byte determinism of `summary.json`
 * against an in-memory recomputation via `buildExport(await readResults(dir))`.
 *
 * Usage: `node scripts/verify-agent-results.mjs [--dir <results-dir>] [--summary <summary-file>]`
 */

const __filename          = fileURLToPath(import.meta.url);
const __dirname           = path.dirname(__filename);
const repoRoot            = path.resolve(__dirname, '..');
const defaultResultsDir   = path.join(repoRoot, 'agent-benchmarks', 'results');
const runDirPattern       = /^run-(\d+)$/;
const isoDatePattern      = /^(\d{4})-(\d{2})-(\d{2})$/;
const isoTimestampPattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * @summary Exact top-level keys emitted by `buildRunManifest` (`agent-benchmarks/runner/runAgentBenchmark.mjs`).
 * @type {ReadonlyArray<String>}
 */
export const requiredManifestKeys = Object.freeze([
    'schema',
    'task',
    'arm',
    'run',
    'runs',
    'harness',
    'harnessVersion',
    'requestedModel',
    'model',
    'engine',
    'skills',
    'pass',
    'runOutcome',
    'exit',
    'comparable',
    'startedAt',
    'endedAt',
    'wallTimeMs',
    'timeToGreenMs',
    'tokens',
    'turns',
    'costUsd'
]);

/**
 * @summary Exact required keys for a `pending.json` declaration.
 * @type {ReadonlyArray<String>}
 */
export const requiredPendingKeys = Object.freeze([
    'harness',
    'model',
    'reason',
    'since'
]);

/**
 * @summary Exact numeric fields of a non-null `manifest.tokens` object from `parseTranscriptTelemetry`.
 * @type {ReadonlyArray<String>}
 */
const requiredTokenKeys = Object.freeze([
    'inputTokens',
    'outputTokens',
    'cachedTokens',
    'total'
]);

/**
 * @summary Comparator sorting objects by string property in code-point order (locale-independent).
 * @param {String} key
 * @returns {Function}
 */
function byCodePoint(key) {
    return (a, b) => {
        const x = String(a[key] ?? ''),
              y = String(b[key] ?? '');

        return x === y ? 0 : (x < y ? -1 : 1);
    };
}

/**
 * @summary Returns true when `value` is a plain non-null, non-array object.
 * @param {*} value
 * @returns {Boolean}
 */
function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @summary Returns true when `value` is a non-empty string after trimming.
 * @param {*} value
 * @returns {Boolean}
 */
function isNonEmptyString(value) {
    return typeof value === 'string' && value.trim().length > 0;
}

/**
 * @summary Returns true when `value` is either `null` or a non-empty string.
 * @param {*} value
 * @returns {Boolean}
 */
function isNullableNonEmptyString(value) {
    return value === null || isNonEmptyString(value);
}

/**
 * @summary Returns true when `value` is a finite number `>= 0`.
 * @param {*} value
 * @returns {Boolean}
 */
function isNonNegativeFiniteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * @summary Returns true when `value` is a positive safe integer (`>= 1`).
 * @param {*} value
 * @returns {Boolean}
 */
function isPositiveInteger(value) {
    return Number.isInteger(value) && value >= 1;
}

/**
 * @summary Validates a calendar date `(year, month, day)` without JS Date rollover.
 * @param {Number} year
 * @param {Number} month 1-based month
 * @param {Number} day 1-based day
 * @returns {Boolean}
 */
function isValidCalendarDate(year, month, day) {
    if (month < 1 || month > 12 || day < 1 || day > 31) {
        return false;
    }

    const probe = new Date(Date.UTC(year, month - 1, day));

    return (
        probe.getUTCFullYear() === year &&
        probe.getUTCMonth() === month - 1 &&
        probe.getUTCDate() === day
    );
}

/**
 * @summary Returns true when `value` is a valid `YYYY-MM-DD` calendar date string.
 * @param {*} value
 * @returns {Boolean}
 */
function isIsoDate(value) {
    if (typeof value !== 'string') return false;

    const match = value.match(isoDatePattern);
    if (!match) return false;

    return isValidCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]));
}

/**
 * @summary Returns true when `value` is a valid ISO-8601 timestamp string with timezone offset or `Z`.
 * @param {*} value
 * @returns {Boolean}
 */
function isIsoTimestamp(value) {
    if (typeof value !== 'string') return false;

    const match = value.match(isoTimestampPattern);
    if (!match) return false;

    const year   = Number(match[1]),
          month  = Number(match[2]),
          day    = Number(match[3]),
          hour   = Number(match[4]),
          minute = Number(match[5]),
          second = Number(match[6]);

    if (!isValidCalendarDate(year, month, day)) return false;
    if (hour > 23 || minute > 59 || second > 59) return false;

    if (match[7]) {
        const tzHour   = Number(match[8]),
              tzMinute = Number(match[9]);
        if (tzHour > 23 || tzMinute > 59) return false;
    }

    return Number.isFinite(Date.parse(value));
}

/**
 * @summary Returns true when `childDir` is equal to or nested beneath `parentDir`.
 * @param {String} parentDir
 * @param {String} childDir
 * @returns {Boolean}
 */
function isSameOrSubpath(parentDir, childDir) {
    const rel = path.relative(parentDir, childDir);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * @summary Serializes a summary export identically to `fs.outputJson(..., {spaces: 2})`.
 * @param {Object} summary
 * @returns {String}
 */
export function formatSummaryJson(summary) {
    return `${JSON.stringify(summary, null, 2)}\n`;
}

/**
 * @summary Formats a bounded human-readable diff between an on-disk `summary.json` and the recomputed export.
 * @param {String} actualText
 * @param {String} expectedText
 * @param {Object} [options]
 * @param {Number} [options.maxDiffLines=24]
 * @returns {String}
 */
export function formatTextDiff(actualText, expectedText, {maxDiffLines = 24} = {}) {
    const lines = [
        '--- summary.json (actual)',
        '+++ summary.json (expected from scripts/generate-agent-benchmark-summary.mjs)'
    ];

    if (actualText.charCodeAt(0) === 0xFEFF && actualText.slice(1) === expectedText) {
        lines.push('UTF-8 BOM detected at start of summary.json (expected no BOM)');
        return lines.join('\n');
    }

    if (actualText.replace(/\r\n/g, '\n') === expectedText) {
        lines.push('CRLF line endings detected in summary.json (expected LF)');
        return lines.join('\n');
    }

    if (`${actualText}\n` === expectedText) {
        lines.push('Missing trailing newline at end of summary.json');
        return lines.join('\n');
    }

    if (actualText === `${expectedText}\n`) {
        lines.push('Extra trailing newline at end of summary.json');
        return lines.join('\n');
    }

    const actualLines   = actualText.split('\n'),
          expectedLines = expectedText.split('\n'),
          maxLen        = Math.max(actualLines.length, expectedLines.length);

    let shown      = 0,
        mismatches = 0;

    for (let i = 0; i < maxLen; i++) {
        const actualLine   = actualLines[i],
              expectedLine = expectedLines[i];

        if (actualLine === expectedLine) continue;

        mismatches++;

        if (shown < maxDiffLines) {
            if (actualLine !== undefined) {
                lines.push(`- L${i + 1}: ${actualLine}`);
                shown++;
            }
            if (expectedLine !== undefined && shown < maxDiffLines) {
                lines.push(`+ L${i + 1}: ${expectedLine}`);
                shown++;
            }
        }
    }

    if (mismatches === 0) {
        lines.push(`Byte mismatch detected (actual ${Buffer.byteLength(actualText, 'utf8')} bytes, expected ${Buffer.byteLength(expectedText, 'utf8')} bytes)`);
    } else if (shown >= maxDiffLines) {
        lines.push(`... (${mismatches} differing line(s) total)`);
    }

    return lines.join('\n');
}

/**
 * @summary Validates one `manifest.json` object against the live `buildRunManifest` schema.
 * @param {*} manifest Parsed JSON value from `manifest.json`
 * @param {String} [filePath='manifest.json'] File path used in error diagnostics and `run-<k>` index consistency checks
 * @returns {String[]} List of validation errors (empty when valid)
 */
export function validateManifest(manifest, filePath = 'manifest.json') {
    const errors = [];

    if (!isPlainObject(manifest)) {
        return [`${filePath}: manifest must be a JSON object`];
    }

    for (const key of requiredManifestKeys) {
        if (!Object.hasOwn(manifest, key)) {
            errors.push(`${filePath}: missing required field "${key}"`);
        }
    }

    if (Object.hasOwn(manifest, 'schema') && manifest.schema !== 1) {
        errors.push(`${filePath}: "schema" must be 1, got ${JSON.stringify(manifest.schema)}`);
    }

    for (const key of ['task', 'arm', 'harness']) {
        if (Object.hasOwn(manifest, key) && !isNonEmptyString(manifest[key])) {
            errors.push(`${filePath}: "${key}" must be a non-empty string`);
        }
    }

    const validRun  = Object.hasOwn(manifest, 'run') && isPositiveInteger(manifest.run),
          validRuns = Object.hasOwn(manifest, 'runs') && isPositiveInteger(manifest.runs);

    if (Object.hasOwn(manifest, 'run') && !validRun) {
        errors.push(`${filePath}: "run" must be a positive integer`);
    }
    if (Object.hasOwn(manifest, 'runs') && !validRuns) {
        errors.push(`${filePath}: "runs" must be a positive integer`);
    }
    if (validRun && validRuns && manifest.run > manifest.runs) {
        errors.push(`${filePath}: "run" (${manifest.run}) must be <= "runs" (${manifest.runs})`);
    }

    const parentMatch = path.basename(path.dirname(filePath)).match(runDirPattern);
    if (parentMatch && validRun && parentMatch[0] !== `run-${manifest.run}`) {
        errors.push(`${filePath}: "run" (${manifest.run}) does not match parent directory "${parentMatch[0]}"`);
    }

    for (const key of ['harnessVersion', 'requestedModel', 'model', 'engine', 'skills', 'runOutcome']) {
        if (Object.hasOwn(manifest, key) && !isNullableNonEmptyString(manifest[key])) {
            errors.push(`${filePath}: "${key}" must be a non-empty string or null`);
        }
    }

    if (Object.hasOwn(manifest, 'pass') && typeof manifest.pass !== 'boolean') {
        errors.push(`${filePath}: "pass" must be a boolean`);
    }

    if (Object.hasOwn(manifest, 'comparable') && typeof manifest.comparable !== 'boolean') {
        errors.push(`${filePath}: "comparable" must be a boolean`);
    }

    if (Object.hasOwn(manifest, 'exit') && manifest.exit !== null) {
        if (!isPlainObject(manifest.exit)) {
            errors.push(`${filePath}: "exit" must be null or an object {code, signal, timedOut}`);
        } else {
            const {exit} = manifest;

            if (!Object.hasOwn(exit, 'code')) {
                errors.push(`${filePath}: "exit.code" is required`);
            } else if (exit.code !== null && !Number.isInteger(exit.code)) {
                errors.push(`${filePath}: "exit.code" must be an integer or null`);
            }

            if (!Object.hasOwn(exit, 'signal')) {
                errors.push(`${filePath}: "exit.signal" is required`);
            } else if (!isNullableNonEmptyString(exit.signal)) {
                errors.push(`${filePath}: "exit.signal" must be a non-empty string or null`);
            }

            if (!Object.hasOwn(exit, 'timedOut')) {
                errors.push(`${filePath}: "exit.timedOut" is required`);
            } else if (typeof exit.timedOut !== 'boolean') {
                errors.push(`${filePath}: "exit.timedOut" must be a boolean`);
            }
        }
    }

    const validStartedAt = Object.hasOwn(manifest, 'startedAt') && isIsoTimestamp(manifest.startedAt),
          validEndedAt   = Object.hasOwn(manifest, 'endedAt') && isIsoTimestamp(manifest.endedAt);

    if (Object.hasOwn(manifest, 'startedAt') && !validStartedAt) {
        errors.push(`${filePath}: "startedAt" must be a valid ISO-8601 timestamp`);
    }
    if (Object.hasOwn(manifest, 'endedAt') && !validEndedAt) {
        errors.push(`${filePath}: "endedAt" must be a valid ISO-8601 timestamp`);
    }
    if (validStartedAt && validEndedAt && Date.parse(manifest.endedAt) < Date.parse(manifest.startedAt)) {
        errors.push(`${filePath}: "endedAt" (${manifest.endedAt}) must not precede "startedAt" (${manifest.startedAt})`);
    }

    if (Object.hasOwn(manifest, 'wallTimeMs') && !isNonNegativeFiniteNumber(manifest.wallTimeMs)) {
        errors.push(`${filePath}: "wallTimeMs" must be a non-negative finite number`);
    }

    if (Object.hasOwn(manifest, 'timeToGreenMs') && manifest.timeToGreenMs !== null && !isNonNegativeFiniteNumber(manifest.timeToGreenMs)) {
        errors.push(`${filePath}: "timeToGreenMs" must be a non-negative finite number or null`);
    }

    if (Object.hasOwn(manifest, 'tokens') && manifest.tokens !== null) {
        if (!isPlainObject(manifest.tokens)) {
            errors.push(`${filePath}: "tokens" must be null or an object with numeric token totals`);
        } else {
            for (const tokenKey of requiredTokenKeys) {
                if (!Object.hasOwn(manifest.tokens, tokenKey)) {
                    errors.push(`${filePath}: "tokens.${tokenKey}" is required`);
                } else if (!isNonNegativeFiniteNumber(manifest.tokens[tokenKey])) {
                    errors.push(`${filePath}: "tokens.${tokenKey}" must be a non-negative finite number`);
                }
            }
        }
    }

    if (Object.hasOwn(manifest, 'turns') && manifest.turns !== null && (!Number.isInteger(manifest.turns) || manifest.turns < 0)) {
        errors.push(`${filePath}: "turns" must be a non-negative integer or null`);
    }

    if (Object.hasOwn(manifest, 'costUsd') && manifest.costUsd !== null && !isNonNegativeFiniteNumber(manifest.costUsd)) {
        errors.push(`${filePath}: "costUsd" must be a non-negative finite number or null`);
    }

    if (manifest.runOutcome === 'launch_failure') {
        if (manifest.pass !== false) {
            errors.push(`${filePath}: "runOutcome" is "launch_failure" so "pass" must be false`);
        }
        if (manifest.tokens !== null) {
            errors.push(`${filePath}: "runOutcome" is "launch_failure" so "tokens" must be null`);
        }
    }

    if (manifest.pass === true && isPlainObject(manifest.exit)) {
        const exitedUnsuccessfully = (
            manifest.exit.timedOut === true ||
            manifest.exit.signal !== null ||
            (typeof manifest.exit.code === 'number' && manifest.exit.code !== 0)
        );
        if (exitedUnsuccessfully) {
            errors.push(`${filePath}: "pass" is true but "exit" indicates an unsuccessful agent exit (${JSON.stringify(manifest.exit)})`);
        }
    }

    return errors;
}

/**
 * @summary Validates one `pending.json` declaration against the summary-generator contract.
 * @param {*} pending Parsed JSON value from `pending.json`
 * @param {String} [filePath='pending.json'] File path used in error diagnostics
 * @returns {String[]} List of validation errors (empty when valid)
 */
export function validatePending(pending, filePath = 'pending.json') {
    const errors = [];

    if (!isPlainObject(pending)) {
        return [`${filePath}: pending declaration must be a JSON object`];
    }

    for (const key of requiredPendingKeys) {
        if (!Object.hasOwn(pending, key)) {
            errors.push(`${filePath}: missing required field "${key}"`);
        }
    }

    for (const key of ['harness', 'model', 'reason']) {
        if (Object.hasOwn(pending, key) && !isNonEmptyString(pending[key])) {
            errors.push(`${filePath}: "${key}" must be a non-empty string`);
        }
    }

    if (Object.hasOwn(pending, 'since') && !isIsoDate(pending.since)) {
        errors.push(`${filePath}: "since" must be a valid ISO date (YYYY-MM-DD)`);
    }

    return errors;
}

/**
 * @summary Parses a JSON file from disk, returning either `{ok: true, data}` or `{ok: false, error}`.
 * @param {String} filePath
 * @param {String} displayPath
 * @returns {Promise<{ok: Boolean, data?: *, error?: String}>}
 */
async function readJsonSafely(filePath, displayPath) {
    try {
        const raw = await fs.readFile(filePath, 'utf8');
        return {ok: true, data: JSON.parse(raw)};
    } catch (err) {
        return {ok: false, error: `${displayPath}: invalid JSON (${err.message})`};
    }
}

/**
 * @summary Recursively scans a results directory for manifests, pending declarations, and orphaned `run-<k>` dirs.
 * @param {String} rootDir
 * @param {String} currentDir
 * @param {Object} state
 * @returns {Promise<void>}
 */
async function scanResultsTree(rootDir, currentDir, state) {
    const entries = (await fs.readdir(currentDir, {withFileTypes: true})).sort(byCodePoint('name'));

    for (const entry of entries) {
        const entryPath   = path.join(currentDir, entry.name),
              displayPath = path.relative(rootDir, entryPath) || entry.name;

        if (entry.name === 'manifest.json') {
            if (!entry.isFile()) {
                state.errors.push(`${displayPath}: expected manifest.json to be a regular file`);
                continue;
            }

            state.manifestFileCount++;
            const parsed = await readJsonSafely(entryPath, displayPath);

            if (!parsed.ok) {
                state.errors.push(parsed.error);
                state.hasJsonError = true;
                continue;
            }

            const manifestErrors = validateManifest(parsed.data, displayPath);
            state.errors.push(...manifestErrors);

            if (isPlainObject(parsed.data)) {
                state.manifests.push({
                    filePath   : entryPath,
                    displayPath,
                    dirPath    : currentDir,
                    data       : parsed.data
                });
            }
        } else if (entry.name === 'pending.json') {
            if (!entry.isFile()) {
                state.errors.push(`${displayPath}: expected pending.json to be a regular file`);
                continue;
            }

            state.pendingFileCount++;
            const parsed = await readJsonSafely(entryPath, displayPath);

            if (!parsed.ok) {
                state.errors.push(parsed.error);
                state.hasJsonError = true;
                continue;
            }

            const pendingErrors = validatePending(parsed.data, displayPath);
            state.errors.push(...pendingErrors);

            if (isPlainObject(parsed.data)) {
                state.pending.push({
                    filePath   : entryPath,
                    displayPath,
                    dirPath    : currentDir,
                    data       : parsed.data
                });
            }
        } else if (entry.isDirectory()) {
            if (runDirPattern.test(entry.name)) {
                const runEntries  = await fs.readdir(entryPath, {withFileTypes: true}),
                      hasManifest = runEntries.some(child => child.name === 'manifest.json' && child.isFile());

                if (!hasManifest) {
                    state.errors.push(`${displayPath}: orphaned run directory missing manifest.json`);
                }
            }

            await scanResultsTree(rootDir, entryPath, state);
        }
    }
}

/**
 * @summary Verifies mutual exclusion between `pending.json` declarations and completed runs, plus pending uniqueness.
 * @param {Array<{dirPath: String, displayPath: String, data: Object}>} manifests
 * @param {Array<{dirPath: String, displayPath: String, data: Object}>} pending
 * @param {String[]} errors
 * @returns {void}
 */
function checkPendingMutualExclusion(manifests, pending, errors) {
    const seenPending      = new Map(),
          completedByModel = new Map();

    for (const entry of manifests) {
        const harness = entry.data.harness,
              model   = isNonEmptyString(entry.data.model) ? entry.data.model : entry.data.requestedModel;

        if (isNonEmptyString(harness) && isNonEmptyString(model)) {
            const key = `${harness}\u0000${model}`;
            if (!completedByModel.has(key)) {
                completedByModel.set(key, entry.displayPath);
            }
        }
    }

    for (const entry of pending) {
        const {harness, model} = entry.data;
        let reportedOverlap    = null;

        if (isNonEmptyString(harness) && isNonEmptyString(model)) {
            const key = `${harness}\u0000${model}`;

            if (seenPending.has(key)) {
                errors.push(
                    `${entry.displayPath}: duplicate pending declaration for (${harness}, ${model}); already declared in ${seenPending.get(key)}`
                );
            } else {
                seenPending.set(key, entry.displayPath);
            }

            if (completedByModel.has(key)) {
                reportedOverlap = completedByModel.get(key);
                errors.push(
                    `${entry.displayPath}: pending declaration for (${harness}, ${model}) conflicts with completed run in ${reportedOverlap}`
                );
            }
        }

        const dirConflict = manifests.find(
            manifest => isSameOrSubpath(entry.dirPath, manifest.dirPath) || isSameOrSubpath(manifest.dirPath, entry.dirPath)
        );

        if (dirConflict && dirConflict.displayPath !== reportedOverlap) {
            errors.push(
                `${entry.displayPath}: directory scope declares both pending.json and completed run ${dirConflict.displayPath}`
            );
        }
    }
}

/**
 * @summary Verifies an agent-benchmarks results directory: manifest schemas, pending declarations, mutual exclusion,
 * orphaned `run-<k>` directories, and byte-exact `summary.json` determinism.
 * @param {Object} [options]
 * @param {String} [options.dir=defaultResultsDir] Results root directory to verify
 * @param {String|null} [options.summaryPath=null] Optional explicit path to `summary.json` (defaults to `<dir>/summary.json`)
 * @param {Boolean} [options.allowMissingRoot=false] When true, a non-existent `dir` passes cleanly (used for default repo state)
 * @returns {Promise<{ok: Boolean, dir: String, manifests: Number, pending: Number, summaryChecked: Boolean, errors: String[], message: String}>}
 */
export async function verifyAgentResults({
    dir              = defaultResultsDir,
    summaryPath      = null,
    allowMissingRoot = false
} = {}) {
    const resolvedDir         = path.resolve(dir),
          resolvedSummaryPath = summaryPath ? path.resolve(summaryPath) : path.join(resolvedDir, 'summary.json'),
          summaryDisplayPath  = isSameOrSubpath(resolvedDir, resolvedSummaryPath)
              ? (path.relative(resolvedDir, resolvedSummaryPath) || 'summary.json')
              : resolvedSummaryPath;

    if (!await fs.pathExists(resolvedDir)) {
        if (allowMissingRoot) {
            return {
                ok            : true,
                dir           : resolvedDir,
                manifests     : 0,
                pending       : 0,
                summaryChecked: false,
                errors        : [],
                message       : `Results directory does not exist yet (${resolvedDir}): 0 manifests, 0 pending — OK`
            };
        }

        const error = `Results directory does not exist: ${resolvedDir}`;
        return {
            ok            : false,
            dir           : resolvedDir,
            manifests     : 0,
            pending       : 0,
            summaryChecked: false,
            errors        : [error],
            message       : error
        };
    }

    const rootStat = await fs.stat(resolvedDir);
    if (!rootStat.isDirectory()) {
        const error = `Results path is not a directory: ${resolvedDir}`;
        return {
            ok            : false,
            dir           : resolvedDir,
            manifests     : 0,
            pending       : 0,
            summaryChecked: false,
            errors        : [error],
            message       : error
        };
    }

    const state = {
        manifests        : [],
        pending          : [],
        manifestFileCount: 0,
        pendingFileCount : 0,
        hasJsonError     : false,
        errors           : []
    };

    await scanResultsTree(resolvedDir, resolvedDir, state);
    checkPendingMutualExclusion(state.manifests, state.pending, state.errors);

    const summaryExists      = await fs.pathExists(resolvedSummaryPath),
          shouldCheckSummary = summaryExists || state.manifestFileCount > 0 || state.pendingFileCount > 0;

    let summaryChecked = false;

    if (shouldCheckSummary) {
        summaryChecked = true;

        if (!summaryExists) {
            state.errors.push(
                `${summaryDisplayPath}: missing summary.json (${state.manifestFileCount} manifest(s), ${state.pendingFileCount} pending declaration(s)); run \`npm run agent-benchmark:summary\``
            );
        } else {
            const summaryStat = await fs.stat(resolvedSummaryPath);

            if (!summaryStat.isFile()) {
                state.errors.push(`${summaryDisplayPath}: expected summary.json to be a regular file`);
            } else {
                const actualBuffer = await fs.readFile(resolvedSummaryPath),
                      actualText   = actualBuffer.toString('utf8');

                let summaryJsonValid = true;
                try {
                    JSON.parse(actualText);
                } catch (err) {
                    summaryJsonValid = false;
                    state.errors.push(`${summaryDisplayPath}: invalid JSON (${err.message})`);
                }

                if (!state.hasJsonError) {
                    let expectedSummary = null;
                    try {
                        expectedSummary = buildExport(await readResults(resolvedDir));
                    } catch (err) {
                        if (state.errors.length === 0) {
                            state.errors.push(`Failed to recompute summary via readResults/buildExport: ${err.message}`);
                        }
                    }

                    if (expectedSummary !== null) {
                        const expectedText   = formatSummaryJson(expectedSummary),
                              expectedBuffer = Buffer.from(expectedText, 'utf8');

                        if (Buffer.compare(actualBuffer, expectedBuffer) !== 0 && summaryJsonValid) {
                            state.errors.push(
                                `${summaryDisplayPath}: drifted from recomputed summary; regenerate with \`npm run agent-benchmark:summary\`\n${formatTextDiff(actualText, expectedText)}`
                            );
                        }
                    }
                }
            }
        }
    }

    const ok      = state.errors.length === 0,
          message = ok
              ? `Verified ${resolvedDir}: ${state.manifestFileCount} manifest(s), ${state.pendingFileCount} pending` +
                `${summaryChecked ? ', summary.json deterministic' : ''} — OK`
              : `Verification failed for ${resolvedDir} with ${state.errors.length} error(s)`;

    return {
        ok,
        dir      : resolvedDir,
        manifests: state.manifestFileCount,
        pending  : state.pendingFileCount,
        summaryChecked,
        errors   : state.errors,
        message
    };
}

/**
 * @summary Parses CLI arguments for `scripts/verify-agent-results.mjs`.
 * @param {String[]} argv Arguments after script path (`process.argv.slice(2)`)
 * @returns {{help?: Boolean, dir: String, summaryPath: String|null, allowMissingRoot: Boolean}}
 * @throws {Error} On unknown flags or missing option values
 */
export function parseCliArgs(argv) {
    let explicitDir = null,
        summaryPath = null;

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];

        if (arg === '--help' || arg === '-h') {
            return {help: true, dir: defaultResultsDir, summaryPath: null, allowMissingRoot: true};
        }

        if (arg === '--dir') {
            const next = argv[++i];
            if (!next || next.startsWith('--')) {
                throw new Error('--dir requires a directory path');
            }
            explicitDir = next;
        } else if (arg.startsWith('--dir=')) {
            const value = arg.slice('--dir='.length);
            if (!value) {
                throw new Error('--dir requires a directory path');
            }
            explicitDir = value;
        } else if (arg === '--summary') {
            const next = argv[++i];
            if (!next || next.startsWith('--')) {
                throw new Error('--summary requires a file path');
            }
            summaryPath = next;
        } else if (arg.startsWith('--summary=')) {
            const value = arg.slice('--summary='.length);
            if (!value) {
                throw new Error('--summary requires a file path');
            }
            summaryPath = value;
        } else if (arg.startsWith('-')) {
            throw new Error(`Unknown option: ${arg}`);
        } else if (explicitDir === null) {
            explicitDir = arg;
        } else {
            throw new Error(`Unexpected argument: ${arg}`);
        }
    }

    return {
        dir             : explicitDir ? path.resolve(explicitDir) : defaultResultsDir,
        summaryPath     : summaryPath ? path.resolve(summaryPath) : null,
        allowMissingRoot: explicitDir === null
    };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
    const usage = 'Usage: node scripts/verify-agent-results.mjs [--dir <results-dir>] [--summary <summary-file>]';

    let options;
    try {
        options = parseCliArgs(process.argv.slice(2));
    } catch (err) {
        console.error(`${err.message}\n${usage}`);
        process.exit(1);
    }

    if (options.help) {
        console.log(usage);
        process.exit(0);
    }

    const result = await verifyAgentResults(options);

    if (result.ok) {
        console.log(result.message);
    } else {
        console.error(result.message);
        for (const error of result.errors) {
            console.error(`  - ${error}`);
        }
        process.exit(1);
    }
}
