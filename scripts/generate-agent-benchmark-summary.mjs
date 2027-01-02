import fs              from 'fs-extra';
import path            from 'path';
import {fileURLToPath} from 'url';

/**
 * @module scripts/generate-agent-benchmark-summary
 * @summary Folds the agent benchmark's results into one table per task and into the export that published views
 * read. Run manifests (`<arm>/run-<k>/manifest.json`, written by `agent-benchmarks/runner/runAgentBenchmark.mjs
 * --runs N`) become rows: runs, success rate, and the median and range of tokens, cost, wall time and turns per arm
 * and model. A failed or aborted run counts toward its cell, and a measure no run reported reads `n/a`.
 *
 * A model that has not run yet is declared by a `pending.json` in its results directory,
 * `{"harness": "claude-code", "model": "claude-fable-5-2", "reason": "budget", "since": "2026-12-06"}`, so a view
 * shows it as pending from data, never from its own source.
 *
 * The export is a function of the results alone: regenerating it from the same directory yields the same bytes.
 *
 * Usage: `node scripts/generate-agent-benchmark-summary.mjs <results-dir> [--json <export-file>]`
 */

const __filename = fileURLToPath(import.meta.url);

/**
 * @summary A comparator over the given keys in code-point order, so the order never depends on the host's locale.
 * @param {...String} keys
 * @returns {Function}
 */
function byKeys(...keys) {
    return (a, b) => {
        for (const key of keys) {
            const x = String(a[key] ?? ''),
                  y = String(b[key] ?? '');

            if (x !== y) return x < y ? -1 : 1;
        }

        return 0;
    };
}

/**
 * @summary Reads every `manifest.json` and `pending.json` below a directory, in name order.
 * @param {String} dir
 * @returns {Promise<{manifests: Object[], pending: Object[]}>}
 * @throws {Error} When a `pending.json` lacks its harness, model or reason
 */
export async function readResults(dir) {
    const manifests = [],
          pending   = [],
          entries   = (await fs.readdir(dir, {withFileTypes: true})).sort(byKeys('name'));

    for (const entry of entries) {
        const entryPath = path.join(dir, entry.name);

        if (entry.isDirectory()) {
            const nested = await readResults(entryPath);

            manifests.push(...nested.manifests);
            pending.push(...nested.pending);
        } else if (entry.name === 'manifest.json') {
            manifests.push(await fs.readJson(entryPath));
        } else if (entry.name === 'pending.json') {
            const declared = await fs.readJson(entryPath);

            if (!['harness', 'model', 'reason'].every(key => typeof declared[key] === 'string' && declared[key])) {
                throw new Error(`${entryPath} must name a harness, a model and a reason`);
            }
            pending.push({harness: declared.harness, model: declared.model, reason: declared.reason, since: declared.since ?? null});
        }
    }

    return {manifests, pending};
}

/**
 * @summary The median, minimum and maximum of the finite numbers among the values.
 * @param {Array<Number|null|undefined>} values
 * @returns {{median: Number, min: Number, max: Number, n: Number}|null} `null` when no value is a number
 */
export function spread(values) {
    const nums = values.filter(value => typeof value === 'number' && Number.isFinite(value)).sort((a, b) => a - b);

    if (nums.length === 0) return null;

    const mid = Math.floor(nums.length / 2);

    return {
        median: nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2,
        min   : nums[0],
        max   : nums[nums.length - 1],
        n     : nums.length
    };
}

/**
 * @summary Compares two values deterministically: null/undefined last, numbers numerically, booleans false before true,
 * and strings in code-point order.
 * @param {*} a
 * @param {*} b
 * @returns {Number}
 */
function compareValue(a, b) {
    if (a === b) return 0;
    if (a === null || a === undefined) return 1;
    if (b === null || b === undefined) return -1;

    if (typeof a === 'number' && typeof b === 'number') {
        return a - b;
    }
    if (typeof a === 'boolean' && typeof b === 'boolean') {
        return a ? 1 : -1;
    }

    const x = String(a),
          y = String(b);

    return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * @summary Deterministic comparator for per-run provenance entries inside a cell's `runDetails` array.
 * @param {Object} a
 * @param {Object} b
 * @returns {Number}
 */
function compareRunDetail(a, b) {
    const keys = [
        'run', 'endedAt', 'harnessVersion', 'model', 'requestedModel',
        'runOutcome', 'pass', 'comparable', 'engine', 'skills',
        'wallTimeMs', 'timeToGreenMs', 'tokens', 'costUsd', 'turns',
        'verificationFailures'
    ];

    for (const key of keys) {
        const diff = compareValue(a[key], b[key]);
        if (diff !== 0) return diff;
    }

    for (const key of ['code', 'signal', 'timedOut']) {
        const diff = compareValue(a.exit?.[key] ?? null, b.exit?.[key] ?? null);
        if (diff !== 0) return diff;
    }

    return 0;
}

/**
 * @summary Groups manifests into cells (task, arm, harness, model) and folds each cell's runs, preserving
 * deterministic per-run provenance in `runDetails`. A run whose transcript named no model is grouped under its
 * requested model, marked as such, so it never passes for a confirmed one.
 * @param {Object[]} manifests
 * @returns {Object[]} One row per cell, sorted by task, arm and model
 */
export function summarizeManifests(manifests) {
    const cells = new Map();

    for (const manifest of manifests) {
        const model = manifest.model ?? (manifest.requestedModel ? `${manifest.requestedModel} (requested)` : 'unknown'),
              key   = [manifest.task, manifest.arm, manifest.harness, model].join('\u0000');

        if (!cells.has(key)) {
            cells.set(key, {task: manifest.task, arm: manifest.arm, harness: manifest.harness, model, runs: []});
        }
        cells.get(key).runs.push(manifest);
    }

    const distinct     = values => [...new Set(values.filter(Boolean))].sort().join(', ') || null,
          finiteOrNull = value  => typeof value === 'number' && Number.isFinite(value) ? value : null;

    return [...cells.values()].map(({runs, ...cell}) => {
        const passed = runs.filter(run => run.pass === true).length;

        return {
            ...cell,
            runs         : runs.length,
            passed,
            successRate  : passed / runs.length,
            comparable   : runs.every(run => run.comparable !== false),
            engine       : distinct(runs.map(run => run.engine)),
            skills       : distinct(runs.map(run => run.skills)),
            tokens       : spread(runs.map(run => run.tokens?.total)),
            costUsd      : spread(runs.map(run => run.costUsd)),
            wallTimeMs   : spread(runs.map(run => run.wallTimeMs)),
            timeToGreenMs: spread(runs.map(run => run.timeToGreenMs)),
            turns        : spread(runs.map(run => run.turns)),
            runDetails   : runs.map(run => ({
                run                 : Number.isInteger(run.run) ? run.run : null,
                pass                : run.pass === true,
                runOutcome          : run.runOutcome ?? null,
                exit                : run.exit ? {
                    code    : run.exit.code ?? null,
                    signal  : run.exit.signal ?? null,
                    timedOut: Boolean(run.exit.timedOut)
                } : null,
                harnessVersion      : run.harnessVersion ?? null,
                model               : run.model ?? null,
                requestedModel      : run.requestedModel ?? null,
                engine              : run.engine ?? null,
                skills              : run.skills ?? null,
                wallTimeMs          : finiteOrNull(run.wallTimeMs),
                timeToGreenMs       : finiteOrNull(run.timeToGreenMs),
                tokens              : finiteOrNull(run.tokens?.total),
                costUsd             : finiteOrNull(run.costUsd),
                turns               : finiteOrNull(run.turns),
                verificationFailures: finiteOrNull(run.verificationFailures),
                comparable          : run.comparable !== false,
                endedAt             : run.endedAt ?? null
            })).sort(compareRunDetail)
        };
    }).sort(byKeys('task', 'arm', 'harness', 'model'));
}

/**
 * @summary Builds the export a published view reads: the measured rows, the declared pending models, and the end of
 * the newest run they include.
 * @param {{manifests: Object[], pending: Object[]}} results From {@link readResults}
 * @returns {{schema: Number, measuredThrough: String|null, rows: Object[], pending: Object[]}}
 */
export function buildExport({manifests, pending}) {
    const ends = manifests.map(manifest => manifest.endedAt).filter(Boolean).sort();

    return {
        schema         : 1,
        measuredThrough: ends.at(-1) ?? null,
        rows           : summarizeManifests(manifests),
        pending        : [...pending].sort(byKeys('harness', 'model'))
    };
}

/**
 * @summary Renders the summary rows as one Markdown table per task, then the pending models.
 * @param {Object[]} rows From {@link summarizeManifests}
 * @param {Object[]} [pending=[]] From {@link readResults}
 * @returns {String}
 */
export function renderMarkdown(rows, pending = []) {
    const format = (value, digits = 0) => value === null ? 'n/a' :
              `${value.median.toFixed(digits)} (${value.min.toFixed(digits)}–${value.max.toFixed(digits)})`,
          tasks  = [...new Set(rows.map(row => row.task))],
          lines  = [];

    for (const task of tasks) {
        lines.push(`## ${task}`, '',
            '| Arm | Harness | Model | Runs | Passed | Tokens, median (range) | Cost USD | Wall time s | Turns | Engine | Skills |',
            '|:---|:---|:---|---:|---:|---:|---:|---:|---:|:---|:---|');

        for (const row of rows.filter(row => row.task === task)) {
            const wallTime = row.wallTimeMs && {...row.wallTimeMs, median: row.wallTimeMs.median / 1000,
                min: row.wallTimeMs.min / 1000, max: row.wallTimeMs.max / 1000};

            lines.push(`| ${row.arm}${row.comparable ? '' : ' (not comparable)'} | ${row.harness} | ${row.model} | ${row.runs} | ${row.passed} | ` +
                `${format(row.tokens)} | ${format(row.costUsd, 2)} | ${format(wallTime, 1)} | ${format(row.turns)} | ` +
                `${row.engine ?? 'n/a'} | ${row.skills ?? 'n/a'} |`);
        }
        lines.push('');
    }

    if (pending.length) {
        lines.push('## Pending', '', '| Harness | Model | Reason | Since |', '|:---|:---|:---|:---|');
        pending.forEach(entry => lines.push(`| ${entry.harness} | ${entry.model} | ${entry.reason} | ${entry.since ?? 'n/a'} |`));
        lines.push('');
    }

    return lines.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
    const args     = process.argv.slice(2),
          jsonIdx  = args.indexOf('--json'),
          jsonFile = jsonIdx > -1 ? args[jsonIdx + 1] : null,
          dir      = args.find((arg, i) => !arg.startsWith('--') && (jsonIdx === -1 || i !== jsonIdx + 1));

    if (!dir || (jsonIdx > -1 && (!jsonFile || jsonFile.startsWith('--')))) {
        console.error('Usage: node scripts/generate-agent-benchmark-summary.mjs <results-dir> [--json <export-file>]');
        process.exit(1);
    }

    const summary = buildExport(await readResults(path.resolve(dir)));

    if (jsonFile) {
        await fs.outputJson(path.resolve(jsonFile), summary, {spaces: 2});
    }
    console.log(renderMarkdown(summary.rows, summary.pending));
}
