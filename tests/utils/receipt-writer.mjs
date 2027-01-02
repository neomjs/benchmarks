import {spawnSync} from 'node:child_process';
import fs          from 'node:fs';
import os          from 'node:os';
import path        from 'node:path';

export {
    frameActivityMetrics,
    measureFrameActivityInBrowser,
    measureJankInBrowser,
    measureMainThreadProbeInBrowser
} from './browser-test-helpers.mjs';

/**
 * @module tests/utils/receipt-writer
 * @summary Shared quiet-host guard, host/commit metadata collector, parity-checked receipt builder,
 * and honest side-by-side Markdown + JSON receipt writer for Epic #44 benchmark suites.
 * Re-exports browser frame/long-task probes from `tests/utils/browser-test-helpers.mjs` without duplicating them.
 */

/**
 * @summary Default 1-minute host load-average ceiling for publishable benchmark runs.
 * @type {Number}
 */
export const DEFAULT_MAX_LOAD = 4;

/**
 * @summary Formats a 1m/5m/15m load-average tuple for logs and Markdown receipts.
 * @param {Number[]|null|undefined} loadavg
 * @returns {String}
 */
function formatLoadAvg(loadavg) {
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
 * @summary Validates viewport/row parity metadata when a suite supplies a `parity` record.
 * @param {Object} parity
 */
function validateParity(parity) {
    if (typeof parity !== 'object' || parity === null || Array.isArray(parity)) {
        throw new TypeError('parity must be a plain object when provided.');
    }
    if (typeof parity.rowHeightPx !== 'number' || !Number.isFinite(parity.rowHeightPx) || parity.rowHeightPx <= 0) {
        throw new TypeError(`parity.rowHeightPx must be a positive finite number, got ${parity.rowHeightPx}.`);
    }
    if (!Number.isInteger(parity.neoVisibleRows) || parity.neoVisibleRows < 0) {
        throw new TypeError(`parity.neoVisibleRows must be a non-negative integer, got ${parity.neoVisibleRows}.`);
    }
    if (!Number.isInteger(parity.reactVisibleRows) || parity.reactVisibleRows < 0) {
        throw new TypeError(`parity.reactVisibleRows must be a non-negative integer, got ${parity.reactVisibleRows}.`);
    }
    if (typeof parity.parityMatched !== 'boolean') {
        throw new TypeError(`parity.parityMatched must be a boolean, got ${typeof parity.parityMatched}.`);
    }
}

/**
 * @summary Assembles a schema-consistent benchmark receipt object, validating parity fields when provided
 * and recording top-level `publishable` strictly from the quiet-host guard.
 * @param {Object} options
 * @param {String} options.suite Suite identifier (e.g. `'canvas-grid'`, `'live-stream'`).
 * @param {Number} [options.pairs=5] Number of alternating pairs executed.
 * @param {Boolean} [options.warmup=true] Whether warm-up passes were executed before measurement.
 * @param {Object|null} [options.parity=null] Row height and visible-row parity proof (`rowHeightPx`, `neoVisibleRows`, `reactVisibleRows`, `parityMatched`).
 * @param {Object[]} [options.metrics=[]] Array of `pairedComparisonSummary` records.
 * @param {Object|null} [options.host=null] Output of `collectHostMetadata`.
 * @param {Object|null} [options.quietCheck=null] Output of `assertQuietHost`.
 * @param {String[]} [options.notes=[]] Additional disclosure notes.
 * @param {String} [options.generatedAt] ISO-8601 receipt timestamp.
 * @returns {Object}
 */
export function buildReceipt({
    suite,
    pairs       = 5,
    warmup      = true,
    parity      = null,
    metrics     = [],
    host        = null,
    quietCheck  = null,
    notes       = [],
    generatedAt = new Date().toISOString()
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
    if (parity !== null && parity !== undefined) {
        validateParity(parity);
    }

    const publishable = Boolean(quietCheck?.publishable) && !quietCheck?.contaminated;
    const neoWins     = [];
    const reactWins   = [];
    const ties        = [];

    for (const metric of metrics) {
        const name = metric?.label || '(unlabeled metric)';
        if (metric?.winner === 'neo') neoWins.push(name);
        else if (metric?.winner === 'react') reactWins.push(name);
        else if (metric?.winner === 'tie') ties.push(name);
    }

    return {
        schema     : 1,
        suite      : suite.trim(),
        generatedAt,
        publishable,
        pairs,
        warmup     : Boolean(warmup),
        quietCheck : quietCheck ? {...quietCheck, loadavg: Array.isArray(quietCheck.loadavg) ? [...quietCheck.loadavg] : quietCheck.loadavg} : null,
        host       : host ? {...host} : null,
        parity     : parity ? {...parity} : null,
        summary    : {
            totalMetrics: metrics.length,
            neoWins,
            reactWins,
            ties
        },
        metrics    : metrics.map(metric => ({...metric})),
        notes      : Array.isArray(notes) ? [...notes] : []
    };
}

/**
 * @summary Formats a benchmark receipt into concise, honest Markdown where wins and losses appear side by side
 * in the primary table and first paragraph, with an explicit banner whenever the host was contaminated.
 * @param {Object} receipt Receipt returned by `buildReceipt`.
 * @returns {String}
 */
export function formatReceiptMarkdown(receipt) {
    const metrics   = Array.isArray(receipt.metrics) ? receipt.metrics : [];
    const neoWins   = metrics.filter(m => m.winner === 'neo');
    const reactWins = metrics.filter(m => m.winner === 'react');
    const ties      = metrics.filter(m => m.winner === 'tie');
    const lines     = [];

    lines.push(`# Benchmark Receipt: ${receipt.suite}`);
    lines.push('');

    if (receipt.publishable === false) {
        lines.push(
            '> **NON-PUBLISHABLE (CONTAMINATED HOST)** — Quiet-host verification did not pass ' +
            `(loadavg=${formatLoadAvg(receipt.quietCheck?.loadavg)}, maxLoad=${receipt.quietCheck?.maxLoad ?? DEFAULT_MAX_LOAD}). ` +
            'Do not cite these numbers as publishable benchmark results.'
        );
        lines.push('');
    }

    // First paragraph: wins AND losses stand beside each other up front.
    const warmupLabel = receipt.warmup ? 'with warm-up per arm' : 'without warm-up';
    const winSummary  = `Neo wins **${neoWins.length}/${metrics.length}** metrics` +
        (neoWins.length ? ` (${neoWins.map(m => m.label || 'unlabeled').join(', ')})` : '');
    const lossSummary = reactWins.length
        ? `React wins **${reactWins.length}/${metrics.length}** metrics — **Losses & Regressions:** ` +
          reactWins.map(m => {
              const unit = m.unit ? ` ${m.unit}` : '';
              return `${m.label || 'unlabeled'} (Neo ${formatNumber(m.neo?.median)}${unit} vs React ${formatNumber(m.react?.median)}${unit})`;
          }).join('; ')
        : `React wins **0/${metrics.length}** metrics (0 losses)`;
    const tieSummary  = ties.length ? `; **${ties.length}** ties` : '';

    lines.push(
        `Paired alternating comparison across **${receipt.pairs} pairs** (${warmupLabel}): ` +
        `${winSummary}; ${lossSummary}${tieSummary}.`
    );
    lines.push('');

    if (reactWins.length > 0) {
        lines.push('## Losses & Regressions');
        lines.push('');
        for (const metric of reactWins) {
            const unit  = metric.unit ? ` ${metric.unit}` : '';
            const sign  = typeof metric.deltaMedian === 'number' && metric.deltaMedian > 0 ? '+' : '';
            const ratio = metric.ratio !== null && metric.ratio !== undefined ? `${formatNumber(metric.ratio)}x` : '—';
            lines.push(
                `- **${metric.label || 'unlabeled'}** (React wins): ` +
                `Neo median **${formatNumber(metric.neo?.median)}${unit}** (p95 ${formatNumber(metric.neo?.p95)}${unit}) ` +
                `vs React median **${formatNumber(metric.react?.median)}${unit}** (p95 ${formatNumber(metric.react?.p95)}${unit}) ` +
                `— delta ${sign}${formatNumber(metric.deltaMedian)}${unit}, ratio ${ratio}.`
            );
        }
        lines.push('');
    }

    lines.push('## Results (Neo vs React)');
    lines.push('');
    lines.push('| Metric | Direction | Neo median (p95) | React median (p95) | Delta (Neo - React) | Ratio (Neo / React) | Winner |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- |');

    for (const metric of metrics) {
        const unit      = metric.unit ? ` ${metric.unit}` : '';
        const direction = metric.lowerIsBetter ? 'lower is better' : 'higher is better';
        const neoCell   = `${formatNumber(metric.neo?.median)}${unit} (${formatNumber(metric.neo?.p95)}${unit})`;
        const reactCell = `${formatNumber(metric.react?.median)}${unit} (${formatNumber(metric.react?.p95)}${unit})`;
        const deltaSign = typeof metric.deltaMedian === 'number' && metric.deltaMedian > 0 ? '+' : '';
        const deltaCell = metric.deltaMedian === null || metric.deltaMedian === undefined
            ? '—'
            : `${deltaSign}${formatNumber(metric.deltaMedian)}${unit}`;
        const ratioCell = metric.ratio === null || metric.ratio === undefined
            ? '—'
            : `${formatNumber(metric.ratio)}x`;
        const winnerCell = metric.winner === 'neo'
            ? 'Neo'
            : metric.winner === 'react'
                ? '**React (Neo loss)**'
                : metric.winner === 'tie'
                    ? 'Tie'
                    : 'N/A';

        lines.push(
            `| ${metric.label || 'unlabeled'} | ${direction} | ${neoCell} | ${reactCell} | ${deltaCell} | ${ratioCell} | ${winnerCell} |`
        );
    }
    lines.push('');

    lines.push('## Environment & Provenance');
    lines.push('');
    lines.push(`- **Publishable:** ${receipt.publishable ? 'yes' : 'no (contaminated / unverified host)'}`);
    lines.push(`- **Generated at:** ${receipt.generatedAt}`);
    lines.push(`- **Commit:** ${receipt.host?.commit ?? 'unknown'}`);
    lines.push(`- **Browser:** ${receipt.host?.browser ?? 'unknown'}`);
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
        lines.push('## Viewport & DOM Parity');
        lines.push('');
        lines.push(`- **Row height:** ${receipt.parity.rowHeightPx}px`);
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
