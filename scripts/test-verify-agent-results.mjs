import assert              from 'node:assert/strict';
import {execFileSync}      from 'node:child_process';
import fs                  from 'fs-extra';
import os                  from 'node:os';
import path                from 'node:path';
import {describe, it}      from 'node:test';
import {fileURLToPath}     from 'node:url';
import {
    BUILD_TASK,
    OPERATE_TASK,
    buildRunManifest,
    parseTranscriptTelemetry
} from '../agent-benchmarks/runner/runAgentBenchmark.mjs';
import {
    formatSummaryJson,
    parseCliArgs,
    requiredManifestKeys,
    requiredPendingKeys,
    validateManifest,
    validatePending,
    verifyAgentResults
} from './verify-agent-results.mjs';
import {buildExport, readResults} from './generate-agent-benchmark-summary.mjs';

/**
 * @module scripts/test-verify-agent-results
 * @summary Zero-network Node unit tests for `scripts/verify-agent-results.mjs`.
 */

const __filename        = fileURLToPath(import.meta.url);
const __dirname         = path.dirname(__filename);
const repoRoot          = path.resolve(__dirname, '..');
const verifyScriptPath  = path.join(repoRoot, 'scripts', 'verify-agent-results.mjs');
const summaryScriptPath = path.join(repoRoot, 'scripts', 'generate-agent-benchmark-summary.mjs');

/**
 * @summary Creates a temporary workspace directory, executes `fn(dir)`, and cleans up in `finally`.
 * @param {Function} fn
 * @returns {Promise<void>}
 */
async function withTempDir(fn) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-verify-agent-results-'));
    try {
        await fn(dir);
    } finally {
        await fs.remove(dir);
    }
}

/**
 * @summary Builds a schema-valid manifest matching `buildRunManifest` output with optional overrides.
 * @param {Object} [overrides={}]
 * @returns {Object}
 */
function createValidManifest(overrides = {}) {
    return {
        schema        : 1,
        task          : BUILD_TASK,
        arm           : 'arm-c-neo-kb-neural-link',
        run           : 1,
        runs          : 3,
        harness       : 'claude-code',
        harnessVersion: '2.1.119',
        requestedModel: 'opus',
        model         : 'claude-opus-5-5',
        engine        : 'neo.mjs@14.3.0',
        skills        : 'neo-agent-skills@2.34.2',
        pass          : true,
        runOutcome    : 'passed',
        exit          : {code: 0, signal: null, timedOut: false},
        comparable    : true,
        startedAt     : '2026-12-26T10:00:00.000Z',
        endedAt       : '2026-12-26T10:02:00.000Z',
        wallTimeMs    : 120000,
        timeToGreenMs : 95000,
        tokens        : {
            inputTokens : 4000,
            outputTokens: 800,
            cachedTokens: 1200,
            total       : 4800
        },
        turns  : 8,
        costUsd: 0.42,
        ...overrides
    };
}

/**
 * @summary Builds a schema-valid `pending.json` declaration with optional overrides.
 * @param {Object} [overrides={}]
 * @returns {Object}
 */
function createValidPending(overrides = {}) {
    return {
        harness: 'claude-code',
        model  : 'claude-fable-5-2',
        reason : 'budget',
        since  : '2026-12-06',
        ...overrides
    };
}

/**
 * @summary Writes `summary.json` inside `resultsDir` using the live `generate-agent-benchmark-summary.mjs` pipeline.
 * @param {String} resultsDir
 * @returns {Promise<Object>}
 */
async function writeGeneratedSummary(resultsDir) {
    const summary = buildExport(await readResults(resultsDir));
    await fs.outputJson(path.join(resultsDir, 'summary.json'), summary, {spaces: 2});
    return summary;
}

describe('validateManifest', () => {
    it('accepts a complete passing manifest, a failed manifest, and a launch_failure manifest', () => {
        assert.deepEqual(validateManifest(createValidManifest(), 'arm-c/run-1/manifest.json'), []);

        assert.deepEqual(
            validateManifest(createValidManifest({
                run          : 2,
                pass         : false,
                runOutcome   : 'task_failed',
                exit         : {code: 1, signal: null, timedOut: false},
                timeToGreenMs: null
            }), 'arm-c/run-2/manifest.json'),
            []
        );

        assert.deepEqual(
            validateManifest(createValidManifest({
                run          : 3,
                pass         : false,
                runOutcome   : 'launch_failure',
                exit         : {code: null, signal: 'SIGTERM', timedOut: true},
                model        : null,
                timeToGreenMs: null,
                tokens       : null,
                turns        : null,
                costUsd      : null
            }), 'arm-c/run-3/manifest.json'),
            []
        );

        assert.deepEqual(
            validateManifest(createValidManifest({
                arm       : 'arm-a-react-ag-grid-mcp',
                engine    : 'ag-grid-community@36.3.0',
                skills    : null,
                exit      : null,
                runOutcome: null
            }), 'arm-a/run-1/manifest.json'),
            []
        );
    });

    it('rejects non-object values and any missing required key', () => {
        for (const bad of [null, [], 'manifest', 42]) {
            const errors = validateManifest(bad, 'bad/manifest.json');
            assert.ok(errors.some(err => err.includes('must be a JSON object')), `expected object error for ${JSON.stringify(bad)}`);
        }

        for (const key of requiredManifestKeys) {
            const manifest = createValidManifest();
            delete manifest[key];
            const errors = validateManifest(manifest, 'arm-c/run-1/manifest.json');
            assert.ok(
                errors.some(err => err.includes(`missing required field "${key}"`)),
                `expected missing field error for "${key}", got: ${JSON.stringify(errors)}`
            );
        }
    });

    it('rejects invalid field types, out-of-range run indices, bad timestamps, and cross-field contradictions', () => {
        const cases = [
            {overrides: {schema: 2},                                                    pattern: /"schema" must be 1/},
            {overrides: {task: ''},                                                     pattern: /"task" must be a non-empty string/},
            {overrides: {arm: '   '},                                                   pattern: /"arm" must be a non-empty string/},
            {overrides: {harness: 123},                                                 pattern: /"harness" must be a non-empty string/},
            {overrides: {run: 0},                                                       pattern: /"run" must be a positive integer/},
            {overrides: {runs: 1.5},                                                    pattern: /"runs" must be a positive integer/},
            {overrides: {run: 4, runs: 3},                                              pattern: /"run" \(4\) must be <= "runs" \(3\)/},
            {overrides: {harnessVersion: ''},                                           pattern: /"harnessVersion" must be a non-empty string or null/},
            {overrides: {model: 99},                                                    pattern: /"model" must be a non-empty string or null/},
            {overrides: {pass: 'true'},                                                 pattern: /"pass" must be a boolean/},
            {overrides: {comparable: 1},                                                pattern: /"comparable" must be a boolean/},
            {overrides: {exit: 'zero'},                                                 pattern: /"exit" must be null or an object/},
            {overrides: {exit: {code: '0', signal: '', timedOut: 'no'}},                pattern: /"exit\.code" must be an integer or null/},
            {overrides: {startedAt: 'not-a-timestamp'},                                 pattern: /"startedAt" must be a valid ISO-8601 timestamp/},
            {overrides: {endedAt: '2026-02-30T10:00:00.000Z'},                          pattern: /"endedAt" must be a valid ISO-8601 timestamp/},
            {overrides: {startedAt: '2026-12-26T10:05:00.000Z', endedAt: '2026-12-26T10:00:00.000Z'}, pattern: /must not precede "startedAt"/},
            {overrides: {wallTimeMs: -1},                                               pattern: /"wallTimeMs" must be a non-negative finite number/},
            {overrides: {wallTimeMs: Number.NaN},                                       pattern: /"wallTimeMs" must be a non-negative finite number/},
            {overrides: {timeToGreenMs: -5},                                            pattern: /"timeToGreenMs" must be a non-negative finite number or null/},
            {overrides: {tokens: {inputTokens: 10, outputTokens: 5, cachedTokens: 0}},  pattern: /"tokens\.total" is required/},
            {overrides: {tokens: {inputTokens: -1, outputTokens: 5, cachedTokens: 0, total: 4}}, pattern: /"tokens\.inputTokens" must be a non-negative finite number/},
            {overrides: {turns: 2.5},                                                   pattern: /"turns" must be a non-negative integer or null/},
            {overrides: {costUsd: -0.01},                                               pattern: /"costUsd" must be a non-negative finite number or null/},
            {overrides: {runOutcome: 'launch_failure', pass: false},                    pattern: /"runOutcome" is "launch_failure" so "tokens" must be null/},
            {overrides: {runOutcome: 'launch_failure', pass: true, tokens: null},       pattern: /"runOutcome" is "launch_failure" so "pass" must be false/},
            {overrides: {pass: true, exit: {code: 1, signal: null, timedOut: false}},   pattern: /unsuccessful agent exit/},
            {overrides: {pass: true, exit: {code: 0, signal: null, timedOut: true}},    pattern: /unsuccessful agent exit/}
        ];

        for (const {overrides, pattern} of cases) {
            const errors = validateManifest(createValidManifest(overrides), 'arm-c/run-1/manifest.json');
            assert.ok(
                errors.some(err => pattern.test(err)),
                `expected error matching ${pattern} for ${JSON.stringify(overrides)}, got: ${JSON.stringify(errors)}`
            );
        }

        const dirMismatch = validateManifest(createValidManifest({run: 2}), 'arm-c/run-1/manifest.json');
        assert.ok(dirMismatch.some(err => /does not match parent directory "run-1"/.test(err)));

        const paddedDirMismatch = validateManifest(createValidManifest({run: 1}), 'arm-c/run-01/manifest.json');
        assert.ok(paddedDirMismatch.some(err => /does not match parent directory "run-01"/.test(err)));
    });
});

describe('validatePending', () => {
    it('accepts a valid pending declaration and rejects missing or malformed fields', () => {
        assert.deepEqual(validatePending(createValidPending(), 'claude/claude-fable-5-2/pending.json'), []);

        assert.ok(validatePending(null, 'pending.json').some(err => /must be a JSON object/.test(err)));

        for (const key of requiredPendingKeys) {
            const pending = createValidPending();
            delete pending[key];
            const errors = validatePending(pending, 'claude/pending.json');
            assert.ok(
                errors.some(err => err.includes(`missing required field "${key}"`)),
                `expected missing field error for "${key}"`
            );
        }

        for (const badSince of ['', '2026-12-06T00:00:00Z', '2026-02-30', 'yesterday', null]) {
            const errors = validatePending(createValidPending({since: badSince}), 'claude/pending.json');
            assert.ok(
                errors.some(err => /"since" must be a valid ISO date/.test(err)),
                `expected invalid since error for ${JSON.stringify(badSince)}`
            );
        }
    });
});

describe('verifyAgentResults', () => {
    it('passes on a valid multi-run results tree with passing, failing, and pending arms plus matching summary.json', async () => {
        await withTempDir(async dir => {
            await fs.outputJson(
                path.join(dir, 'claude/claude-opus-5-5/arm-c-neo-kb-neural-link/run-1/manifest.json'),
                createValidManifest({run: 1, runs: 2, pass: true}),
                {spaces: 2}
            );
            await fs.outputJson(
                path.join(dir, 'claude/claude-opus-5-5/arm-c-neo-kb-neural-link/run-2/manifest.json'),
                createValidManifest({
                    run          : 2,
                    runs         : 2,
                    pass         : false,
                    runOutcome   : 'task_failed',
                    exit         : {code: 1, signal: null, timedOut: false},
                    timeToGreenMs: null,
                    endedAt      : '2026-12-26T10:05:00.000Z',
                    wallTimeMs   : 300000
                }),
                {spaces: 2}
            );
            await fs.outputJson(
                path.join(dir, 'claude/claude-fable-5-2/pending.json'),
                createValidPending(),
                {spaces: 2}
            );

            await writeGeneratedSummary(dir);

            const result = await verifyAgentResults({dir});
            assert.equal(result.ok, true, `expected pass, got errors: ${result.errors.join('; ')}`);
            assert.equal(result.manifests, 2);
            assert.equal(result.pending, 1);
            assert.equal(result.summaryChecked, true);

            const cliStdout = execFileSync(process.execPath, [verifyScriptPath, '--dir', dir], {encoding: 'utf8'});
            assert.match(cliStdout, /2 manifest\(s\), 1 pending, summary\.json deterministic — OK/);
        });
    });

    it('passes on the default repo state when results dir does not exist yet, and fails loudly on explicit missing --dir', async () => {
        await withTempDir(async parent => {
            const missingDir = path.join(parent, 'does-not-exist');

            const allowed = await verifyAgentResults({dir: missingDir, allowMissingRoot: true});
            assert.equal(allowed.ok, true);
            assert.equal(allowed.manifests, 0);
            assert.equal(allowed.pending, 0);
            assert.equal(allowed.summaryChecked, false);

            const disallowed = await verifyAgentResults({dir: missingDir, allowMissingRoot: false});
            assert.equal(disallowed.ok, false);
            assert.ok(disallowed.errors.some(err => /Results directory does not exist/.test(err)));

            assert.throws(
                () => execFileSync(process.execPath, [verifyScriptPath, '--dir', missingDir], {encoding: 'utf8', stdio: 'pipe'}),
                err => /Results directory does not exist/.test(err.stderr)
            );
        });

        const defaultStdout = execFileSync(process.execPath, [verifyScriptPath], {cwd: repoRoot, encoding: 'utf8'});
        assert.match(defaultStdout, /OK/);
    });

    it('handles an empty existing results directory with or without a valid summary.json', async () => {
        await withTempDir(async dir => {
            const emptyNoSummary = await verifyAgentResults({dir});
            assert.equal(emptyNoSummary.ok, true);
            assert.equal(emptyNoSummary.summaryChecked, false);

            await writeGeneratedSummary(dir);
            const emptyWithSummary = await verifyAgentResults({dir});
            assert.equal(emptyWithSummary.ok, true);
            assert.equal(emptyWithSummary.summaryChecked, true);

            await fs.writeFile(path.join(dir, 'summary.json'), '{}\n', 'utf8');
            const driftedEmpty = await verifyAgentResults({dir});
            assert.equal(driftedEmpty.ok, false);
            assert.ok(driftedEmpty.errors.some(err => /drifted from recomputed summary/.test(err)));
        });
    });

    it('fails loudly when summary.json is missing, malformed, or drifted by even one byte', async () => {
        await withTempDir(async dir => {
            await fs.outputJson(
                path.join(dir, 'claude/claude-opus-5-5/arm-c-neo-kb-neural-link/run-1/manifest.json'),
                createValidManifest({run: 1, runs: 1}),
                {spaces: 2}
            );

            // Missing summary.json
            const missing = await verifyAgentResults({dir});
            assert.equal(missing.ok, false);
            assert.ok(missing.errors.some(err => /missing summary\.json/.test(err)));

            // Exact generated summary passes
            const summary  = await writeGeneratedSummary(dir),
                  expected = formatSummaryJson(summary);
            assert.equal((await verifyAgentResults({dir})).ok, true);

            // Metric drift
            const tampered = structuredClone(summary);
            tampered.rows[0].passed = 0;
            await fs.outputJson(path.join(dir, 'summary.json'), tampered, {spaces: 2});
            const metricDrift = await verifyAgentResults({dir});
            assert.equal(metricDrift.ok, false);
            assert.ok(metricDrift.errors.some(err => /drifted from recomputed summary/.test(err) && /--- summary\.json \(actual\)/.test(err)));

            // 1-byte whitespace drift (missing trailing newline)
            await fs.writeFile(path.join(dir, 'summary.json'), expected.slice(0, -1), 'utf8');
            const newlineDrift = await verifyAgentResults({dir});
            assert.equal(newlineDrift.ok, false);
            assert.ok(newlineDrift.errors.some(err => /Missing trailing newline/.test(err)));

            // CRLF line ending drift
            await fs.writeFile(path.join(dir, 'summary.json'), expected.replace(/\n/g, '\r\n'), 'utf8');
            const crlfDrift = await verifyAgentResults({dir});
            assert.equal(crlfDrift.ok, false);
            assert.ok(crlfDrift.errors.some(err => /CRLF line endings/.test(err)));

            // Invalid JSON in summary.json
            await fs.writeFile(path.join(dir, 'summary.json'), '{"schema": 1, broken}', 'utf8');
            const malformed = await verifyAgentResults({dir});
            assert.equal(malformed.ok, false);
            assert.ok(malformed.errors.some(err => /summary\.json: invalid JSON/.test(err)));
        });
    });

    it('fails loudly on malformed JSON in manifest.json or pending.json, naming the exact file path', async () => {
        await withTempDir(async dir => {
            await fs.outputFile(
                path.join(dir, 'claude/claude-opus-5-5/arm-c-neo-kb-neural-link/run-1/manifest.json'),
                '{not-json'
            );
            await fs.outputFile(
                path.join(dir, 'claude/claude-fable-5-2/pending.json'),
                '{also-not-json'
            );

            const result = await verifyAgentResults({dir});
            assert.equal(result.ok, false);
            assert.ok(result.errors.some(err => /run-1[/\\]manifest\.json: invalid JSON/.test(err)));
            assert.ok(result.errors.some(err => /claude-fable-5-2[/\\]pending\.json: invalid JSON/.test(err)));
        });
    });

    it('fails loudly on orphaned run-<k> directories lacking manifest.json', async () => {
        await withTempDir(async dir => {
            await fs.outputJson(
                path.join(dir, 'claude/claude-opus-5-5/arm-c-neo-kb-neural-link/run-1/manifest.json'),
                createValidManifest({run: 1, runs: 3}),
                {spaces: 2}
            );
            // Empty orphaned run dir
            await fs.ensureDir(path.join(dir, 'claude/claude-opus-5-5/arm-c-neo-kb-neural-link/run-2'));
            // Transcript-only orphaned run dir
            await fs.outputFile(
                path.join(dir, 'claude/claude-opus-5-5/arm-c-neo-kb-neural-link/run-3/arm-c-neo-kb-neural-link-transcript.jsonl'),
                '{"type":"system"}\n'
            );
            await writeGeneratedSummary(dir);

            const result = await verifyAgentResults({dir});
            assert.equal(result.ok, false);
            assert.ok(result.errors.some(err => /run-2: orphaned run directory missing manifest\.json/.test(err)));
            assert.ok(result.errors.some(err => /run-3: orphaned run directory missing manifest\.json/.test(err)));
        });
    });

    it('fails loudly on mutual exclusion violations and duplicate pending declarations', async () => {
        // 1. Same model directory declares pending.json AND has nested completed run
        await withTempDir(async dir => {
            await fs.outputJson(
                path.join(dir, 'claude/claude-opus-5-5/arm-c-neo-kb-neural-link/run-1/manifest.json'),
                createValidManifest({run: 1, runs: 1}),
                {spaces: 2}
            );
            await fs.outputJson(
                path.join(dir, 'claude/claude-opus-5-5/pending.json'),
                createValidPending({harness: 'claude-code', model: 'claude-opus-5-5'}),
                {spaces: 2}
            );
            await writeGeneratedSummary(dir);

            const result = await verifyAgentResults({dir});
            assert.equal(result.ok, false);
            assert.ok(result.errors.some(err => /conflicts with completed run/.test(err)));
        });

        // 2. Sibling directory declares pending.json for a (harness, model) that already has completed runs elsewhere
        await withTempDir(async dir => {
            await fs.outputJson(
                path.join(dir, 'runs/arm-c/run-1/manifest.json'),
                createValidManifest({run: 1, runs: 1, harness: 'codex', model: 'gpt-5-4'}),
                {spaces: 2}
            );
            await fs.outputJson(
                path.join(dir, 'pending/codex-gpt-5-4/pending.json'),
                createValidPending({harness: 'codex', model: 'gpt-5-4'}),
                {spaces: 2}
            );
            await writeGeneratedSummary(dir);

            const result = await verifyAgentResults({dir});
            assert.equal(result.ok, false);
            assert.ok(result.errors.some(err => /conflicts with completed run/.test(err)));
        });

        // 3. Same directory scope declares pending.json (different model) alongside completed run
        await withTempDir(async dir => {
            await fs.outputJson(
                path.join(dir, 'arm-c/run-1/manifest.json'),
                createValidManifest({run: 1, runs: 1, harness: 'claude-code', model: 'claude-opus-5-5'}),
                {spaces: 2}
            );
            await fs.outputJson(
                path.join(dir, 'arm-c/pending.json'),
                createValidPending({harness: 'claude-code', model: 'claude-fable-5-2'}),
                {spaces: 2}
            );
            await writeGeneratedSummary(dir);

            const result = await verifyAgentResults({dir});
            assert.equal(result.ok, false);
            assert.ok(result.errors.some(err => /directory scope declares both pending\.json and completed run/.test(err)));
        });

        // 4. Duplicate pending.json for the same (harness, model)
        await withTempDir(async dir => {
            await fs.outputJson(
                path.join(dir, 'first/pending.json'),
                createValidPending({harness: 'gemini', model: 'gemini-3-pro'}),
                {spaces: 2}
            );
            await fs.outputJson(
                path.join(dir, 'second/pending.json'),
                createValidPending({harness: 'gemini', model: 'gemini-3-pro', reason: 'quota'}),
                {spaces: 2}
            );
            await writeGeneratedSummary(dir);

            const result = await verifyAgentResults({dir});
            assert.equal(result.ok, false);
            assert.ok(result.errors.some(err => /duplicate pending declaration/.test(err)));
        });
    });

    it('accepts live buildRunManifest output round-tripped through generate-agent-benchmark-summary.mjs', async () => {
        await withTempDir(async dir => {
            const claudeTranscript = [
                JSON.stringify({
                    type               : 'system',
                    timestamp          : '2026-12-26T10:00:00.000Z',
                    claude_code_version: '2.1.119',
                    model              : 'claude-opus-5-5'
                }),
                JSON.stringify({
                    type     : 'assistant',
                    timestamp: '2026-12-26T10:00:20.000Z',
                    message  : {
                        id     : 'msg_01',
                        model  : 'claude-opus-5-5',
                        usage  : {input_tokens: 1500, output_tokens: 300, cache_read_input_tokens: 500},
                        content: [{type: 'tool_use', id: 'tool_1', name: 'mcp__neural-link__get_component_tree', input: {}}]
                    }
                }),
                JSON.stringify({
                    type          : 'result',
                    timestamp     : '2026-12-26T10:01:00.000Z',
                    num_turns     : 4,
                    total_cost_usd: 0.19,
                    duration_ms   : 60000
                })
            ].join('\n');

            const passTelemetry = parseTranscriptTelemetry(claudeTranscript, {
                arm             : 'arm-c-neo-kb-neural-link',
                verificationRuns: [{timestamp: '2026-12-26T10:00:45.000Z', pass: true}],
                rootDir         : repoRoot
            });
            passTelemetry.exit       = {code: 0, signal: null, timedOut: false};
            passTelemetry.runOutcome = 'passed';

            const passManifest = buildRunManifest({
                telemetry     : passTelemetry,
                task          : BUILD_TASK,
                run           : 1,
                runs          : 2,
                requestedModel: 'opus',
                startedAt     : new Date('2026-12-26T10:00:00.000Z'),
                endedAt       : new Date('2026-12-26T10:01:00.000Z'),
                rootDir       : repoRoot
            });

            const launchFailureTranscript = JSON.stringify({
                type      : 'benchmark_launch_failure',
                timestamp : '2026-12-26T10:02:00.000Z',
                arm       : 'arm-c-neo-kb-neural-link',
                harness   : 'claude-code',
                exitCode  : 1,
                signal    : null,
                diagnostic: 'auth missing'
            });

            const launchFailTelemetry = parseTranscriptTelemetry(launchFailureTranscript, {
                arm    : 'arm-c-neo-kb-neural-link',
                harness: 'claude-code',
                rootDir: repoRoot
            });
            launchFailTelemetry.exit = {code: 1, signal: null, timedOut: false};

            const launchFailManifest = buildRunManifest({
                telemetry     : launchFailTelemetry,
                task          : BUILD_TASK,
                run           : 2,
                runs          : 2,
                requestedModel: 'opus',
                startedAt     : new Date('2026-12-26T10:02:00.000Z'),
                endedAt       : new Date('2026-12-26T10:02:02.000Z'),
                rootDir       : repoRoot
            });

            const operateTelemetry = parseTranscriptTelemetry('', {
                arm    : 'operate-react-dom',
                harness: 'codex',
                rootDir: repoRoot
            });
            operateTelemetry.exit       = {code: 0, signal: null, timedOut: false};
            operateTelemetry.runOutcome = 'task_failed';

            const operateManifest = buildRunManifest({
                telemetry     : operateTelemetry,
                task          : OPERATE_TASK,
                run           : 1,
                runs          : 1,
                requestedModel: 'gpt-5-4',
                startedAt     : new Date('2026-12-26T10:03:00.000Z'),
                endedAt       : new Date('2026-12-26T10:03:15.000Z'),
                rootDir       : repoRoot
            });

            await fs.outputJson(path.join(dir, 'claude/arm-c-neo-kb-neural-link/run-1/manifest.json'), passManifest, {spaces: 2});
            await fs.outputJson(path.join(dir, 'claude/arm-c-neo-kb-neural-link/run-2/manifest.json'), launchFailManifest, {spaces: 2});
            await fs.outputJson(path.join(dir, 'codex/operate-react-dom/run-1/manifest.json'), operateManifest, {spaces: 2});

            execFileSync(
                process.execPath,
                [summaryScriptPath, dir, '--json', path.join(dir, 'summary.json')],
                {cwd: repoRoot, encoding: 'utf8'}
            );

            const result = await verifyAgentResults({dir});
            assert.equal(result.ok, true, `live buildRunManifest round-trip failed: ${result.errors.join('; ')}`);
            assert.equal(result.manifests, 3);
            assert.equal(result.summaryChecked, true);
        });
    });

    it('validates CLI arguments cleanly', () => {
        assert.equal(parseCliArgs([]).allowMissingRoot, true);
        assert.equal(parseCliArgs(['--dir', 'custom/dir']).allowMissingRoot, false);
        assert.equal(parseCliArgs(['--dir=custom/dir']).allowMissingRoot, false);
        assert.equal(parseCliArgs(['--help']).help, true);

        assert.throws(() => parseCliArgs(['--dir']), /--dir requires a directory path/);
        assert.throws(() => parseCliArgs(['--summary']), /--summary requires a file path/);
        assert.throws(() => parseCliArgs(['--bogus']), /Unknown option: --bogus/);

        const helpOut = execFileSync(process.execPath, [verifyScriptPath, '--help'], {encoding: 'utf8'});
        assert.match(helpOut, /Usage: node scripts\/verify-agent-results\.mjs/);
    });
});
