import fs              from 'fs-extra';
import path            from 'path';
import {fileURLToPath} from 'url';

/**
 * @module scripts/generate-agent-benchmark-summary
 * @summary Folds the agent benchmark's run manifests (`<out-dir>/<arm>/run-<k>/manifest.json`, written by
 * `agent-benchmarks/runner/runAgentBenchmark.mjs --runs N`) into one table per task: runs, success rate, and the
 * median and range of tokens, cost, wall time and turns per arm and model. A failed or aborted run counts toward its
 * cell, and a measure no run reported reads `n/a`.
 *
 * Usage: `node scripts/generate-agent-benchmark-summary.mjs <results-dir> [--json <export-file>]`
 */

const __filename = fileURLToPath(import.meta.url);

/**
 * @summary Reads every `manifest.json` below a directory.
 * @param {String} dir
 * @returns {Promise<Object[]>}
 */
export async function readManifests(dir) {
    const manifests = [];

    for (const entry of await fs.readdir(dir, {withFileTypes: true})) {
        const entryPath = path.join(dir, entry.name);

        if (entry.isDirectory()) {
            manifests.push(...await readManifests(entryPath));
        } else if (entry.name === 'manifest.json') {
            manifests.push(await fs.readJson(entryPath));
        }
    }

    return manifests;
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
 * @summary Groups manifests into cells (task, arm, harness, model) and folds each cell's runs. A run whose transcript
 * named no model is grouped under its requested model, marked as such, so it never passes for a confirmed one.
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

    const distinct = values => [...new Set(values.filter(Boolean))].join(', ') || null;

    return [...cells.values()].map(({runs, ...cell}) => {
        const passed = runs.filter(run => run.pass === true).length;

        return {
            ...cell,
            runs       : runs.length,
            passed,
            successRate: passed / runs.length,
            comparable : runs.every(run => run.comparable !== false),
            engine     : distinct(runs.map(run => run.engine)),
            skills     : distinct(runs.map(run => run.skills)),
            tokens     : spread(runs.map(run => run.tokens?.total)),
            costUsd    : spread(runs.map(run => run.costUsd)),
            wallTimeMs : spread(runs.map(run => run.wallTimeMs)),
            turns      : spread(runs.map(run => run.turns))
        };
    }).sort((a, b) => `${a.task}${a.arm}${a.model}`.localeCompare(`${b.task}${b.arm}${b.model}`));
}

/**
 * @summary Renders the summary rows as one Markdown table per task.
 * @param {Object[]} rows From {@link summarizeManifests}
 * @returns {String}
 */
export function renderMarkdown(rows) {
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

    return lines.join('\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
    const args     = process.argv.slice(2),
          jsonIdx  = args.indexOf('--json'),
          jsonFile = jsonIdx > -1 ? args[jsonIdx + 1] : null,
          dir      = args.find((arg, i) => !arg.startsWith('--') && (jsonIdx === -1 || i !== jsonIdx + 1));

    if (!dir) {
        console.error('Usage: node scripts/generate-agent-benchmark-summary.mjs <results-dir> [--json <export-file>]');
        process.exit(1);
    }

    const rows = summarizeManifests(await readManifests(path.resolve(dir)));

    if (jsonFile) {
        await fs.writeJson(path.resolve(jsonFile), {generatedAt: new Date().toISOString(), rows}, {spaces: 2});
    }
    console.log(renderMarkdown(rows));
}
