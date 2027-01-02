import {spawnSync}   from 'node:child_process';
import fs            from 'node:fs';
import os            from 'node:os';
import path          from 'node:path';
import {fileURLToPath} from 'node:url';

export {
    frameActivityMetrics,
    measureFrameActivityInBrowser,
    measureJankInBrowser,
    measureMainThreadProbeInBrowser
} from './browser-test-helpers.mjs';

/**
 * @module tests/utils/receipt-writer
 * @summary Shared quiet-host guard, host/commit/framework-version collector, parity-checked receipt builder,
 * and honest side-by-side Markdown + JSON receipt writer for Epic #44 benchmark suites.
 * Re-exports browser frame/long-task probes from `tests/utils/browser-test-helpers.mjs` without duplicating them.
 */

const
    __filename           = fileURLToPath(import.meta.url),
    DEFAULT_REPO_ROOT    = path.resolve(path.dirname(__filename), '../..'),
    NEO_VERSION_PKGS     = ['neo.mjs'],
    REACT_VERSION_PKGS   = ['react', 'react-dom', 'ag-grid-community', 'ag-grid-react', 'vite'];

/**
 * @summary Default 1-minute host load-average ceiling for publishable benchmark runs.
 * @type {Number}
 */
export const DEFAULT_MAX_LOAD = 4;

/**
 * @summary Parses a positive integer environment override, returning `fallback` when unset or empty
 * and throwing a `RangeError` for non-integer or `< 1` values.
 * @param {String|undefined} raw
 * @param {Number} fallback
 * @param {String} name
 * @returns {Number}
 */
export function parsePositiveIntEnv(raw, fallback, name) {
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        return fallback;
    }
    const parsed = Number(String(raw).trim());
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new RangeError(`${name} must be a positive integer, got "${raw}".`);
    }
    return parsed;
}

/**
 * @summary Parses a positive finite numeric environment override, returning `fallback` when unset or empty
 * and throwing a `RangeError` for non-finite or `<= 0` values.
 * @param {String|undefined} raw
 * @param {Number} fallback
 * @param {String} name
 * @returns {Number}
 */
export function parsePositiveNumberEnv(raw, fallback, name) {
    if (raw === undefined || raw === null || String(raw).trim() === '') {
        return fallback;
    }
    const parsed = Number(String(raw).trim());
    if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new RangeError(`${name} must be a positive finite number, got "${raw}".`);
    }
    return parsed;
}

/**
 * @summary Returns `true` when an environment string is `'1'`, `'true'`, or `'yes'` (case-insensitive).
 * @param {String|undefined} raw
 * @returns {Boolean}
 */
export function isTruthyEnv(raw) {
    const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

/**
 * @summary Reads a JSON file if it exists, returning `null` otherwise.
 * @param {String} filePath
 * @returns {Object|null}
 */
function readJsonIfPresent(filePath) {
    if (!fs.existsSync(filePath)) {
        return null;
    }
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

/**
 * @summary Resolves exact package versions for a workspace from installed `node_modules`, then `package-lock.json`,
 * falling back to `package.json` specs when no lockfile or install is present.
 * @param {String} workspaceDir
 * @param {String[]} packageNames
 * @returns {{versions: Object<String, String|null>, source: 'node_modules'|'package-lock'|'package.json'|'missing'}}
 */
function readWorkspaceVersions(workspaceDir, packageNames) {
    const pkgJson  = readJsonIfPresent(path.join(workspaceDir, 'package.json'));
    const lockJson = readJsonIfPresent(path.join(workspaceDir, 'package-lock.json'));
    const versions = {};
    const sources  = new Set();

    for (const pkgName of packageNames) {
        const installedPkg = readJsonIfPresent(path.join(workspaceDir, 'node_modules', pkgName, 'package.json'));
        if (typeof installedPkg?.version === 'string' && installedPkg.version.trim()) {
            versions[pkgName] = installedPkg.version.trim();
            sources.add('node_modules');
            continue;
        }

        const lockedVersion = lockJson?.packages?.[`node_modules/${pkgName}`]?.version
            ?? lockJson?.dependencies?.[pkgName]?.version;
        if (typeof lockedVersion === 'string' && lockedVersion.trim()) {
            versions[pkgName] = lockedVersion.trim();
            sources.add('package-lock');
            continue;
        }

        const declared = pkgJson?.dependencies?.[pkgName] ?? pkgJson?.devDependencies?.[pkgName] ?? null;
        if (typeof declared === 'string' && declared.trim()) {
            versions[pkgName] = declared.trim();
            sources.add('package.json');
        } else {
            versions[pkgName] = null;
            sources.add('missing');
        }
    }

    const source = sources.has('missing')
        ? 'missing'
        : sources.has('package.json')
            ? 'package.json'
            : sources.has('package-lock')
                ? 'package-lock'
                : 'node_modules';

    return {versions, source};
}

/**
 * @summary Captures pinned framework versions for both the shared Neo and React benchmark workspaces.
 * @param {Object} [options]
 * @param {String} [options.neoWorkspaceDir] Path to the Neo suite workspace (defaults to `apps/suites/neo`).
 * @param {String} [options.reactWorkspaceDir] Path to the React suite workspace (defaults to `apps/suites/react`).
 * @returns {{
 *   neo: Object<String, String|null>,
 *   react: Object<String, String|null>,
 *   sources: {neo: String, react: String}
 * }}
 */
export function collectFrameworkVersions({
    neoWorkspaceDir   = path.join(DEFAULT_REPO_ROOT, 'apps/suites/neo'),
    reactWorkspaceDir = path.join(DEFAULT_REPO_ROOT, 'apps/suites/react')
} = {}) {
    const neoResolved   = readWorkspaceVersions(neoWorkspaceDir, NEO_VERSION_PKGS);
    const reactResolved = readWorkspaceVersions(reactWorkspaceDir, REACT_VERSION_PKGS);

    return {
        neo    : neoResolved.versions,
        react  : reactResolved.versions,
        sources: {
            neo  : neoResolved.source,
            react: reactResolved.source
        }
    };
}

/**
 * @summary Verifies that observed runtime framework versions match the receipt's expected versions,
 * returning human-readable mismatch strings (empty array when all observed versions match).
 * @param {{neo?: Object, react?: Object}|null|undefined} expectedVersions
 * @param {{neo?: Object, react?: Object}|null|undefined} observedVersions
 * @returns {String[]}
 */
export function findFrameworkVersionMismatches(expectedVersions, observedVersions) {
    if (!observedVersions) {
        return [];
    }
    const mismatches = [];

    for (const side of ['neo', 'react']) {
        const expectedSide = expectedVersions?.[side] ?? {};
        const observedSide = observedVersions?.[side];
        if (!observedSide || typeof observedSide !== 'object') {
            continue;
        }
        for (const [pkg, observedVersion] of Object.entries(observedSide)) {
            const expectedVersion = expectedSide[pkg];
            if (typeof expectedVersion === 'string' && observedVersion !== expectedVersion) {
                mismatches.push(
                    `${side} ${pkg} version mismatch (expected ${expectedVersion}, observed ${observedVersion ?? 'missing'})`
                );
            }
        }
    }

    return mismatches;
}

/**
 * @summary Refuses a benchmark run when any observed framework/engine version disagrees with the receipt's
 * pinned versions (matching `scripts/run-paired-big-data.mjs` Engine provenance checks).
 * @param {{neo?: Object, react?: Object}} expectedVersions
 * @param {{neo?: Object, react?: Object}} observedVersions
 */
export function assertMatchingFrameworkVersions(expectedVersions, observedVersions) {
    const mismatches = findFrameworkVersionMismatches(expectedVersions, observedVersions);
    if (mismatches.length > 0) {
        throw new Error(`Refusing benchmark comparison with mismatched framework versions: ${mismatches.join('; ')}.`);
    }
}

/**
 * @summary Formats a framework version map (`{pkg: ver}`) as a concise comma-separated string.
 * @param {Object|null|undefined} map
 * @returns {String}
 */
function formatVersionMap(map) {
    if (!map || typeof map !== 'object') {
        return 'unknown';
    }
    const entries = Object.entries(map).map(([pkg, ver]) => `${pkg}@${ver ?? 'unknown'}`);
    return entries.length > 0 ? entries.join(', ') : 'unknown';
}

/**
 * @summary Formats a 1m/5m/15m load-average tuple for logs and Markdown receipts.
 * @param {Number[]|null|undefined} loadavg
 * @returns {String}
 */
export function formatLoadAvg(loadavg) {
    if (!Array.isArray(loadavg) || loadavg.length === 0) {
        return '—';
    }
    return loadavg.map(value => (typeof value === 'number' && Number.isFinite(value) ? value.toFixed(2) : '—')).join(' / ');
}

/**
 * @summary Formats a numeric measurement for Markdown display, returning `'—'` when null/non-finite.
 * @param {Number|null|undefined} value
 * @param {Number} [decimals=2]
 * @returns {String}
 */
function formatNumber(value, decimals = 2) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return '—';
    }
    return Number.isInteger(value) ? String(value) : value.toFixed(decimals);
}

/**
 * @summary Enforces the quiet-host precondition before a publishable benchmark run.
 * Throws when the 1-minute load average exceeds `maxLoad` unless `allowBusyHost: true` is passed for exploratory runs,
 * in which case the returned check explicitly marks `contaminated: true, publishable: false`.
 * @param {Object} [options]
 * @param {Number} [options.maxLoad=4] Maximum allowed 1-minute load average.
 * @param {Boolean} [options.allowBusyHost=false] Allow continuing on a busy host as a non-publishable run.
 * @param {Number[]} [options.loadavg=os.loadavg()] Measured `[1m, 5m, 15m]` host load averages.
 * @returns {{quiet: Boolean, contaminated: Boolean, publishable: Boolean, maxLoad: Number, loadavg: Number[]}}
 */
export function assertQuietHost({
    maxLoad       = DEFAULT_MAX_LOAD,
    allowBusyHost = false,
    loadavg       = os.loadavg()
} = {}) {
    if (typeof maxLoad !== 'number' || !Number.isFinite(maxLoad) || maxLoad <= 0) {
        throw new RangeError(`maxLoad must be a positive finite number, got ${maxLoad}.`);
    }
    if (!Array.isArray(loadavg) || typeof loadavg[0] !== 'number' || !Number.isFinite(loadavg[0])) {
        throw new TypeError(`loadavg must be an array starting with a finite 1-minute load average.`);
    }

    const quiet        = loadavg[0] <= maxLoad;
    const contaminated = !quiet;
    const publishable  = quiet;

    if (contaminated && !allowBusyHost) {
        throw new Error(
            `Refusing publishable benchmark run on busy host: loadavg (1m/5m/15m) = ${formatLoadAvg(loadavg)} ` +
            `exceeds maxLoad=${maxLoad}. Wait for a quiet host or set allowBusyHost: true for a non-publishable run.`
        );
    }

    return {
        quiet,
        contaminated,
        publishable,
        maxLoad,
        loadavg: [...loadavg]
    };
}

/**
 * @summary Captures host hardware, OS, Node.js, git commit SHA, browser version, and before/after host load samples.
 * @param {Object} [options]
 * @param {String|null} [options.commit] Git commit SHA (defaults to `git rev-parse HEAD` in `cwd`).
 * @param {String|null} [options.browser=null] Browser version string (e.g. `Chromium Headless Shell 145.x`).
 * @param {Number[]|null} [options.loadBefore] Host load average before the run (defaults to current `os.loadavg()`).
 * @param {Number[]|null} [options.loadAfter=null] Host load average after the run.
 * @param {String} [options.cwd=process.cwd()] Working directory used to resolve `git rev-parse HEAD`.
 * @returns {Object}
 */
export function collectHostMetadata({
    commit,
    browser    = null,
    loadBefore,
    loadAfter  = null,
    cwd        = process.cwd(),
    ...extra
} = {}) {
    let resolvedCommit = commit;
    if (resolvedCommit === undefined) {
        const git = spawnSync('git', ['rev-parse', 'HEAD'], {cwd, encoding: 'utf8'});
        resolvedCommit = git.status === 0 ? git.stdout.trim() : null;
    }

    const cpus = os.cpus() || [];

    return {
        platform     : os.platform(),
        release      : os.release(),
        arch         : os.arch(),
        cpuModel     : cpus[0]?.model ?? 'unknown',
        cpuCores     : cpus.length,
        totalMemoryGB: Number((os.totalmem() / (1024 ** 3)).toFixed(2)),
        nodeVersion  : process.version,
        commit       : resolvedCommit,
        browser,
        loadBefore   : loadBefore === undefined ? os.loadavg() : (Array.isArray(loadBefore) ? [...loadBefore] : loadBefore),
        loadAfter    : Array.isArray(loadAfter) ? [...loadAfter] : loadAfter,
        ...extra
    };
}

/**
 * @summary Validates viewport/row parity counts and computes `rowHeightMatched`, `visibleRowsMatched`,
 * and `parityMatched` directly from both sides' measured values — never trusting a caller boolean.
 * @param {Object} parity
 * @returns {{
 *   rowHeightPx: Number|null,
 *   neoRowHeightPx: Number,
 *   reactRowHeightPx: Number,
 *   neoVisibleRows: Number,
 *   reactVisibleRows: Number,
 *   rowHeightMatched: Boolean,
 *   visibleRowsMatched: Boolean,
 *   parityMatched: Boolean
 * }}
 */
function evaluateParity(parity) {
    if (typeof parity !== 'object' || parity === null || Array.isArray(parity)) {
        throw new TypeError('parity must be a plain object when provided.');
    }

    const neoRowHeightPx   = parity.neoRowHeightPx ?? parity.rowHeightPx;
    const reactRowHeightPx = parity.reactRowHeightPx ?? parity.rowHeightPx;

    if (typeof neoRowHeightPx !== 'number' || !Number.isFinite(neoRowHeightPx) || neoRowHeightPx <= 0) {
        throw new TypeError(`parity.neoRowHeightPx / rowHeightPx must be a positive finite number, got ${neoRowHeightPx}.`);
    }
    if (typeof reactRowHeightPx !== 'number' || !Number.isFinite(reactRowHeightPx) || reactRowHeightPx <= 0) {
        throw new TypeError(`parity.reactRowHeightPx / rowHeightPx must be a positive finite number, got ${reactRowHeightPx}.`);
    }
    if (!Number.isInteger(parity.neoVisibleRows) || parity.neoVisibleRows < 0) {
        throw new TypeError(`parity.neoVisibleRows must be a non-negative integer, got ${parity.neoVisibleRows}.`);
    }
    if (!Number.isInteger(parity.reactVisibleRows) || parity.reactVisibleRows < 0) {
        throw new TypeError(`parity.reactVisibleRows must be a non-negative integer, got ${parity.reactVisibleRows}.`);
    }

    const rowHeightMatched   = neoRowHeightPx === reactRowHeightPx;
    const visibleRowsMatched = parity.neoVisibleRows === parity.reactVisibleRows;
    const parityMatched      = rowHeightMatched && visibleRowsMatched;

    return {
        rowHeightPx     : rowHeightMatched ? neoRowHeightPx : null,
        neoRowHeightPx,
        reactRowHeightPx,
        neoVisibleRows  : parity.neoVisibleRows,
        reactVisibleRows: parity.reactVisibleRows,
        rowHeightMatched,
        visibleRowsMatched,
        parityMatched
    };
}

/**
 * @summary Returns true when a version string is non-empty and exact (not a floating range like `^` or `~`).
 * @param {*} version
 * @returns {Boolean}
 */
function isPinnedVersion(version) {
    return typeof version === 'string'
        && version.trim().length > 0
        && !/^[~^><=*x]/i.test(version.trim());
}

/**
 * @summary Validates and normalizes an optional suite-specific publication policy passed to `buildReceipt`.
 * @param {Object|null|undefined} publicationPolicy
 * @returns {{minPairs?: Number, requireWarmup?: Boolean, maxLoad?: Number}|null}
 */
function normalizePublicationPolicy(publicationPolicy) {
    if (publicationPolicy === null || publicationPolicy === undefined) {
        return null;
    }
    if (typeof publicationPolicy !== 'object' || Array.isArray(publicationPolicy)) {
        throw new TypeError('publicationPolicy must be a plain object when provided.');
    }

    const normalized = {};

    if (publicationPolicy.minPairs !== undefined) {
        if (!Number.isSafeInteger(publicationPolicy.minPairs) || publicationPolicy.minPairs < 1) {
            throw new RangeError(`publicationPolicy.minPairs must be a positive integer, got ${publicationPolicy.minPairs}.`);
        }
        normalized.minPairs = publicationPolicy.minPairs;
    }

    if (publicationPolicy.requireWarmup !== undefined) {
        if (typeof publicationPolicy.requireWarmup !== 'boolean') {
            throw new TypeError(`publicationPolicy.requireWarmup must be a boolean, got ${typeof publicationPolicy.requireWarmup}.`);
        }
        normalized.requireWarmup = publicationPolicy.requireWarmup;
    }

    if (publicationPolicy.maxLoad !== undefined) {
        if (typeof publicationPolicy.maxLoad !== 'number' || !Number.isFinite(publicationPolicy.maxLoad) || publicationPolicy.maxLoad <= 0) {
            throw new RangeError(`publicationPolicy.maxLoad must be a positive finite number, got ${publicationPolicy.maxLoad}.`);
        }
        normalized.maxLoad = publicationPolicy.maxLoad;
    }

    return Object.keys(normalized).length > 0 ? normalized : null;
}

/**
 * @summary Assembles a schema-consistent benchmark receipt object, computing row/viewport parity directly
 * from both sides' counts, recording both sides' framework versions, and gating `publishable` on the whole
 * measurement floor (quiet host before and after, exact row height & visible-row parity, all planned pairs
 * complete, pinned matching framework versions, and any optional suite-specific `publicationPolicy`).
 * @param {Object} options
 * @param {String} options.suite Suite identifier (e.g. `'canvas-grid'`, `'live-stream'`).
 * @param {Number} [options.pairs=5] Number of alternating pairs planned.
 * @param {Boolean} [options.warmup=true] Whether warm-up passes were executed before measurement.
 * @param {Object|null} [options.parity=null] Row height and visible-row counts (`rowHeightPx` or `neoRowHeightPx`+`reactRowHeightPx`, `neoVisibleRows`, `reactVisibleRows`).
 * @param {Object[]} [options.metrics=[]] Array of `pairedComparisonSummary` records.
 * @param {Object|null} [options.host=null] Output of `collectHostMetadata`.
 * @param {Object|null} [options.quietCheck=null] Output of `assertQuietHost`.
 * @param {Object} [options.versions] Framework versions for both sides (defaults to `collectFrameworkVersions()`).
 * @param {Object|null} [options.observedVersions=null] Runtime-observed framework versions verified against `versions`.
 * @param {String[]} [options.notes=[]] Additional disclosure notes.
 * @param {String|null} [options.openingNote=null] Optional single-sentence context appended to the opening summary paragraph in Markdown receipts.
 * @param {String} [options.generatedAt] ISO-8601 receipt timestamp.
 * @param {Object|null} [options.publicationPolicy=null] Optional suite-specific publication conditions (`minPairs`, `requireWarmup`, `maxLoad`) enforced independently of requested run settings while preserving stricter host limits.
 * @returns {Object}
 */
export function buildReceipt({
    suite,
    pairs             = 5,
    warmup            = true,
    parity            = null,
    metrics           = [],
    host              = null,
    quietCheck        = null,
    versions,
    observedVersions  = null,
    notes             = [],
    openingNote       = null,
    generatedAt       = new Date().toISOString(),
    publicationPolicy = null
} = {}) {
    if (typeof suite !== 'string' || !suite.trim()) {
        throw new TypeError('buildReceipt requires a non-empty suite name.');
    }
    if (!Number.isSafeInteger(pairs) || pairs < 1) {
        throw new RangeError(`pairs must be a positive integer, got ${pairs}.`);
    }
    if (!Array.isArray(metrics)) {
        throw new TypeError('metrics must be an array of pairedComparisonSummary objects.');
    }

    const normalizedPolicy = normalizePublicationPolicy(publicationPolicy);
    const computedParity   = parity !== null && parity !== undefined ? evaluateParity(parity) : null;
    const resolvedVersions = versions === undefined ? collectFrameworkVersions() : versions;
    const requestedMaxLoad = typeof quietCheck?.maxLoad === 'number' && Number.isFinite(quietCheck.maxLoad) && quietCheck.maxLoad > 0
        ? quietCheck.maxLoad
        : DEFAULT_MAX_LOAD;
    const policyMaxLoad    = normalizedPolicy?.maxLoad;
    const effectiveMaxLoad = policyMaxLoad !== undefined
        ? Math.min(requestedMaxLoad, policyMaxLoad)
        : requestedMaxLoad;
    const loadLimitLabel   = policyMaxLoad !== undefined && policyMaxLoad < requestedMaxLoad
        ? `publication maxLoad=${effectiveMaxLoad} (requested maxLoad=${requestedMaxLoad})`
        : `maxLoad=${effectiveMaxLoad}`;
    const floorFailures    = [];

    // 1. Quiet host BEFORE the run
    let preRunBusyFlagged = false;
    if (!quietCheck) {
        floorFailures.push('pre-run quiet-host check missing');
    } else if (!quietCheck.publishable || quietCheck.contaminated) {
        preRunBusyFlagged = true;
        floorFailures.push(`host busy before run (loadavg=${formatLoadAvg(quietCheck.loadavg)} > ${loadLimitLabel})`);
    } else if (
        Array.isArray(quietCheck.loadavg)
        && typeof quietCheck.loadavg[0] === 'number'
        && Number.isFinite(quietCheck.loadavg[0])
        && quietCheck.loadavg[0] > effectiveMaxLoad
    ) {
        preRunBusyFlagged = true;
        floorFailures.push(`host busy before run (loadavg=${formatLoadAvg(quietCheck.loadavg)} > ${loadLimitLabel})`);
    }
    if (!preRunBusyFlagged && Array.isArray(host?.loadBefore) && typeof host.loadBefore[0] === 'number' && Number.isFinite(host.loadBefore[0])) {
        if (host.loadBefore[0] > effectiveMaxLoad) {
            floorFailures.push(`host busy before run (loadBefore=${formatLoadAvg(host.loadBefore)} > ${loadLimitLabel})`);
        }
    }

    // 2. Quiet host AFTER the run
    if (!Array.isArray(host?.loadAfter) || typeof host.loadAfter[0] !== 'number' || !Number.isFinite(host.loadAfter[0])) {
        floorFailures.push('post-run host load (loadAfter) missing');
    } else if (host.loadAfter[0] > effectiveMaxLoad) {
        floorFailures.push(`host busy after run (loadAfter=${formatLoadAvg(host.loadAfter)} > ${loadLimitLabel})`);
    }

    // 2b. Optional suite-specific publication policy (pair floor & warm-up requirement)
    if (normalizedPolicy?.minPairs !== undefined && pairs < normalizedPolicy.minPairs) {
        floorFailures.push(`insufficient pairs for publication (pairs=${pairs} < minPairs=${normalizedPolicy.minPairs})`);
    }
    if (normalizedPolicy?.requireWarmup === true && !warmup) {
        floorFailures.push('warm-up disabled (warmup=false; publication requires warm-up)');
    }

    // 3. Viewport / row parity computed from both sides' counts
    if (!computedParity) {
        floorFailures.push('viewport/row parity missing');
    } else {
        if (!computedParity.rowHeightMatched) {
            floorFailures.push(
                `row height mismatch (Neo=${computedParity.neoRowHeightPx}px vs React=${computedParity.reactRowHeightPx}px)`
            );
        }
        if (!computedParity.visibleRowsMatched) {
            floorFailures.push(
                `visible row count mismatch (Neo=${computedParity.neoVisibleRows} vs React=${computedParity.reactVisibleRows})`
            );
        }
    }

    // 4. All planned pairs complete across every metric
    const neoWins           = [];
    const reactWins         = [];
    const ties              = [];
    const inconclusive      = [];
    const incompleteMetrics = [];

    if (metrics.length === 0) {
        floorFailures.push('no metrics recorded');
    }

    for (const metric of metrics) {
        const name          = metric?.label || '(unlabeled metric)';
        const planned       = Number.isSafeInteger(metric?.plannedPairs) ? metric.plannedPairs : pairs;
        const completeCount = Number.isSafeInteger(metric?.completePairs) ? metric.completePairs : 0;
        const failedCount   = Array.isArray(metric?.failedPairs)
            ? metric.failedPairs.length
            : Math.max(0, pairs - completeCount);
        const isComplete    = metric?.complete === true && completeCount >= pairs && planned >= pairs && failedCount === 0;

        if (!isComplete) {
            incompleteMetrics.push({
                label        : name,
                completePairs: completeCount,
                plannedPairs : Math.max(pairs, planned),
                failedPairs  : failedCount
            });
            floorFailures.push(
                `incomplete pairs on "${name}" (${completeCount}/${Math.max(pairs, planned)} complete)`
            );
        }

        if (metric?.winner === 'neo') neoWins.push(name);
        else if (metric?.winner === 'react') reactWins.push(name);
        else if (metric?.winner === 'tie') ties.push(name);
        else inconclusive.push(name);
    }

    // 5. Framework version provenance and runtime match check
    for (const pkg of NEO_VERSION_PKGS) {
        const ver = resolvedVersions?.neo?.[pkg];
        if (!isPinnedVersion(ver)) {
            floorFailures.push(`unpinned or missing Neo version (${pkg}=${ver ?? 'missing'})`);
        }
    }
    for (const pkg of REACT_VERSION_PKGS) {
        const ver = resolvedVersions?.react?.[pkg];
        if (!isPinnedVersion(ver)) {
            floorFailures.push(`unpinned or missing React version (${pkg}=${ver ?? 'missing'})`);
        }
    }
    for (const mismatch of findFrameworkVersionMismatches(resolvedVersions, observedVersions)) {
        floorFailures.push(mismatch);
    }

    const publishable          = floorFailures.length === 0;
    const trimmedOpeningNote   = typeof openingNote === 'string' && openingNote.trim() ? openingNote.trim() : null;

    return {
        schema       : 1,
        suite        : suite.trim(),
        generatedAt,
        publishable,
        floorFailures,
        ...(normalizedPolicy ? {publicationPolicy: {...normalizedPolicy}} : {}),
        ...(trimmedOpeningNote ? {openingNote: trimmedOpeningNote} : {}),
        pairs,
        warmup       : Boolean(warmup),
        quietCheck   : quietCheck ? {...quietCheck, loadavg: Array.isArray(quietCheck.loadavg) ? [...quietCheck.loadavg] : quietCheck.loadavg} : null,
        host         : host ? {...host} : null,
        versions     : resolvedVersions
            ? {
                neo    : {...(resolvedVersions.neo ?? {})},
                react  : {...(resolvedVersions.react ?? {})},
                sources: resolvedVersions.sources ? {...resolvedVersions.sources} : undefined
            }
            : null,
        parity       : computedParity,
        summary      : {
            totalMetrics: metrics.length,
            neoWins,
            reactWins,
            ties,
            inconclusive,
            incompleteMetrics
        },
        metrics      : metrics.map(metric => ({
            ...metric,
            failedPairs: Array.isArray(metric?.failedPairs) ? metric.failedPairs.map(f => ({...f, missing: [...f.missing]})) : [],
            pairWins   : metric?.pairWins ? {...metric.pairWins} : undefined
        })),
        notes        : Array.isArray(notes) ? [...notes] : []
    };
}

/**
 * @summary Formats a benchmark receipt into concise, honest Markdown where wins, losses, pair-ahead counts,
 * incomplete pair counts, and every failed floor rule appear up front in the first paragraph and primary table.
 * @param {Object} receipt Receipt returned by `buildReceipt`.
 * @returns {String}
 */
export function formatReceiptMarkdown(receipt) {
    const metrics           = Array.isArray(receipt.metrics) ? receipt.metrics : [];
    const neoWins           = metrics.filter(m => m.winner === 'neo');
    const reactWins         = metrics.filter(m => m.winner === 'react');
    const ties              = metrics.filter(m => m.winner === 'tie');
    const inconclusive      = metrics.filter(m => m.winner === null || m.winner === undefined);
    const floorFailures     = Array.isArray(receipt.floorFailures) ? receipt.floorFailures : [];
    const incompleteMetrics = Array.isArray(receipt.summary?.incompleteMetrics) ? receipt.summary.incompleteMetrics : [];
    const lines             = [];

    lines.push(`# Benchmark Receipt: ${receipt.suite}`);
    lines.push('');

    if (receipt.publishable === false) {
        const reasonList = floorFailures.length > 0
            ? floorFailures.join('; ')
            : `quiet-host verification did not pass (loadavg=${formatLoadAvg(receipt.quietCheck?.loadavg)}, maxLoad=${receipt.quietCheck?.maxLoad ?? DEFAULT_MAX_LOAD})`;
        lines.push(
            `> **NON-PUBLISHABLE** — Floor rules failed: ${reasonList}. ` +
            'Do not cite these numbers as publishable benchmark results.'
        );
        lines.push('');
    }

    // First paragraph: pair completeness, wins, losses, inconclusive, and every failed floor rule up front.
    const warmupLabel = receipt.warmup ? 'with warm-up per arm' : 'without warm-up';
    const pairClause  = incompleteMetrics.length > 0
        ? `The comparison contains incomplete or failed runs (${incompleteMetrics.map(m => `${m.label}: ${m.completePairs}/${m.plannedPairs} complete pairs`).join('; ')})`
        : `Paired alternating comparison across **${receipt.pairs} pairs** (${warmupLabel})`;
    const winSummary  = `Neo wins **${neoWins.length}/${metrics.length}** metrics` +
        (neoWins.length ? ` (${neoWins.map(m => m.label || 'unlabeled').join(', ')})` : '');
    const lossSummary = reactWins.length
        ? `React wins **${reactWins.length}/${metrics.length}** metrics — **Losses & Regressions:** ` +
          reactWins.map(m => {
              const unit = m.unit ? ` ${m.unit}` : '';
              return `${m.label || 'unlabeled'} (Neo ${formatNumber(m.neo?.median)}${unit} vs React ${formatNumber(m.react?.median)}${unit})`;
          }).join('; ')
        : `React wins **0/${metrics.length}** metrics (0 losses)`;
    const tieSummary          = ties.length ? `; **${ties.length}** ties` : '';
    const inconclusiveSummary = inconclusive.length ? `; **${inconclusive.length}** no-winner/incomplete` : '';
    const failureSummary      = floorFailures.length > 0
        ? ` **Failed floor rules:** ${floorFailures.join('; ')}.`
        : '';
    const openingNoteSuffix   = typeof receipt.openingNote === 'string' && receipt.openingNote.trim()
        ? ` ${receipt.openingNote.trim()}`
        : '';

    lines.push(
        `${pairClause}: ${winSummary}; ${lossSummary}${tieSummary}${inconclusiveSummary}.${failureSummary}${openingNoteSuffix}`
    );
    lines.push('');

    if (reactWins.length > 0) {
        lines.push('## Losses & Regressions');
        lines.push('');
        for (const metric of reactWins) {
            const unit  = metric.unit ? ` ${metric.unit}` : '';
            const sign  = typeof metric.deltaMedian === 'number' && metric.deltaMedian > 0 ? '+' : '';
            const ratio = metric.ratio !== null && metric.ratio !== undefined ? `${formatNumber(metric.ratio)}x` : '—';
            const pw    = metric.pairWins
                ? `, pairs ahead Neo ${metric.pairWins.neo} / React ${metric.pairWins.react} / Tie ${metric.pairWins.ties}`
                : '';
            lines.push(
                `- **${metric.label || 'unlabeled'}** (React wins): ` +
                `Neo median **${formatNumber(metric.neo?.median)}${unit}** (p95 ${formatNumber(metric.neo?.p95)}${unit}) ` +
                `vs React median **${formatNumber(metric.react?.median)}${unit}** (p95 ${formatNumber(metric.react?.p95)}${unit}) ` +
                `— delta ${sign}${formatNumber(metric.deltaMedian)}${unit}, ratio ${ratio}${pw}.`
            );
        }
        lines.push('');
    }

    lines.push('## Results (Neo vs React)');
    lines.push('');
    lines.push('| Metric | Direction | Pairs (complete) | Pairs ahead (Neo / React / Tie) | Neo median (p95) | React median (p95) | Delta (Neo - React) | Ratio (Neo / React) | Winner |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');

    for (const metric of metrics) {
        const unit          = metric.unit ? ` ${metric.unit}` : '';
        const direction     = metric.lowerIsBetter ? 'lower is better' : 'higher is better';
        const planned       = metric.plannedPairs ?? receipt.pairs;
        const completeCount = metric.completePairs ?? 0;
        const pairsCell     = `${completeCount}/${planned}`;
        const aheadCell     = metric.pairWins
            ? `${metric.pairWins.neo} / ${metric.pairWins.react} / ${metric.pairWins.ties}`
            : '—';
        const neoCell       = `${formatNumber(metric.neo?.median)}${unit} (${formatNumber(metric.neo?.p95)}${unit})`;
        const reactCell     = `${formatNumber(metric.react?.median)}${unit} (${formatNumber(metric.react?.p95)}${unit})`;
        const deltaSign     = typeof metric.deltaMedian === 'number' && metric.deltaMedian > 0 ? '+' : '';
        const deltaCell     = metric.deltaMedian === null || metric.deltaMedian === undefined
            ? '—'
            : `${deltaSign}${formatNumber(metric.deltaMedian)}${unit}`;
        const ratioCell     = metric.ratio === null || metric.ratio === undefined
            ? '—'
            : `${formatNumber(metric.ratio)}x`;
        const winnerCell    = metric.winner === 'neo'
            ? 'Neo'
            : metric.winner === 'react'
                ? '**React (Neo loss)**'
                : metric.winner === 'tie'
                    ? 'Tie'
                    : metric.winnerReason === 'median-pair-disagreement'
                        ? 'No win (pairs disagree)'
                        : `Incomplete (${completeCount}/${planned})`;

        lines.push(
            `| ${metric.label || 'unlabeled'} | ${direction} | ${pairsCell} | ${aheadCell} | ${neoCell} | ${reactCell} | ${deltaCell} | ${ratioCell} | ${winnerCell} |`
        );
    }
    lines.push('');

    lines.push('## Environment & Provenance');
    lines.push('');
    lines.push(`- **Publishable:** ${receipt.publishable ? 'yes' : `no (${floorFailures.join('; ') || 'floor check failed'})`}`);
    if (receipt.publicationPolicy && typeof receipt.publicationPolicy === 'object') {
        const policyParts = [];
        if (receipt.publicationPolicy.minPairs !== undefined) {
            policyParts.push(`minPairs=${receipt.publicationPolicy.minPairs}`);
        }
        if (receipt.publicationPolicy.requireWarmup !== undefined) {
            policyParts.push(`requireWarmup=${receipt.publicationPolicy.requireWarmup}`);
        }
        if (receipt.publicationPolicy.maxLoad !== undefined) {
            policyParts.push(`maxLoad=${receipt.publicationPolicy.maxLoad}`);
        }
        if (policyParts.length > 0) {
            lines.push(`- **Publication policy:** ${policyParts.join(', ')}`);
        }
    }
    lines.push(`- **Generated at:** ${receipt.generatedAt}`);
    lines.push(`- **Commit:** ${receipt.host?.commit ?? 'unknown'}`);
    lines.push(`- **Browser:** ${receipt.host?.browser ?? 'unknown'}`);
    lines.push(`- **Neo versions:** ${formatVersionMap(receipt.versions?.neo)}`);
    lines.push(`- **React versions:** ${formatVersionMap(receipt.versions?.react)}`);
    lines.push(
        `- **Host:** ${receipt.host?.platform ?? 'unknown'} ${receipt.host?.release ?? ''} (${receipt.host?.arch ?? 'unknown'}), ` +
        `${receipt.host?.cpuModel ?? 'unknown'} (${receipt.host?.cpuCores ?? '—'} cores, ${receipt.host?.totalMemoryGB ?? '—'} GB RAM), ` +
        `Node ${receipt.host?.nodeVersion ?? 'unknown'}`
    );
    lines.push(
        `- **Host load (1m / 5m / 15m):** quiet-check=${formatLoadAvg(receipt.quietCheck?.loadavg)} ` +
        `(maxLoad=${receipt.quietCheck?.maxLoad ?? DEFAULT_MAX_LOAD}, contaminated=${Boolean(receipt.quietCheck?.contaminated)}); ` +
        `before=${formatLoadAvg(receipt.host?.loadBefore)}; after=${formatLoadAvg(receipt.host?.loadAfter)}`
    );
    lines.push('');

    if (receipt.parity) {
        const rowHeightText = receipt.parity.rowHeightMatched
            ? `${receipt.parity.neoRowHeightPx}px`
            : `Neo=${receipt.parity.neoRowHeightPx}px, React=${receipt.parity.reactRowHeightPx}px (MISMATCH)`;
        lines.push('## Viewport & DOM Parity');
        lines.push('');
        lines.push(`- **Row height:** ${rowHeightText}`);
        lines.push(`- **Visible rows:** Neo=${receipt.parity.neoVisibleRows}, React=${receipt.parity.reactVisibleRows}`);
        lines.push(`- **Parity matched:** ${receipt.parity.parityMatched ? 'yes' : 'NO (MISMATCH)'}`);
        lines.push('');
    }

    if (Array.isArray(receipt.notes) && receipt.notes.length > 0) {
        lines.push('## Notes');
        lines.push('');
        for (const note of receipt.notes) {
            lines.push(`- ${note}`);
        }
        lines.push('');
    }

    return `${lines.join('\n').trimEnd()}\n`;
}

/**
 * @summary Writes both `<basename>.json` and `<basename>.md` into `outputDir`, creating the directory if needed.
 * @param {String} outputDir Destination directory path.
 * @param {Object} receipt Receipt returned by `buildReceipt`.
 * @param {Object} [options]
 * @param {String} [options.basename='receipt'] Filename stem without extension.
 * @returns {{jsonPath: String, mdPath: String}}
 */
export function writeReceipt(outputDir, receipt, {basename = 'receipt'} = {}) {
    if (typeof outputDir !== 'string' || !outputDir.trim()) {
        throw new TypeError('writeReceipt requires a non-empty outputDir path.');
    }
    if (typeof basename !== 'string' || !basename.trim() || basename.includes('/') || basename.includes('\\')) {
        throw new TypeError(`basename must be a plain filename stem, got "${basename}".`);
    }

    fs.mkdirSync(outputDir, {recursive: true});

    const jsonPath = path.join(outputDir, `${basename}.json`);
    const mdPath   = path.join(outputDir, `${basename}.md`);

    fs.writeFileSync(jsonPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
    fs.writeFileSync(mdPath, formatReceiptMarkdown(receipt), 'utf8');

    return {jsonPath, mdPath};
}
