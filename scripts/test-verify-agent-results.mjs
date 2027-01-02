import assert              from 'node:assert/strict';
import {execFileSync}      from 'node:child_process';
import os                  from 'node:os';
import path                from 'node:path';
import {describe, it}      from 'node:test';
import {fileURLToPath}     from 'node:url';
import fs                  from 'fs-extra';
import {
    BUILD_TASK,
    OPERATE_TASK,
    buildRunManifest,
    parseTranscriptTelemetry
} from '../agent-benchmarks/runner/runAgentBenchmark.mjs';
import {buildExport, readResults} from './generate-agent-benchmark-summary.mjs';
import {verifyAgentResults}       from './verify-agent-results.mjs';

/**
 * @module scripts/test-verify-agent-results
 * @summary Zero-network Node unit tests for `scripts/verify-agent-results.mjs` and the agent-benchmark JSON Schemas.
 */

const __filename        = fileURLToPath(import.meta.url);
const repoRoot          = path.resolve(path.dirname(__filename), '..');
const verifyScriptPath  = path.join(repoRoot, 'scripts', 'verify-agent-results.mjs');
const summaryScriptPath = path.join(repoRoot, 'scripts', 'generate-agent-benchmark-summary.mjs');

/**
 * @summary Creates a temporary workspace directory, runs `fn(dir)`, and cleans up in `finally`.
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
        tokens        : {inputTokens: 4000, outputTokens: 800, cachedTokens: 1200, total: 4800},
        turns         : 8,
        costUsd       : 0.42,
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
 * @summary Writes `summary.json` inside `resultsDir` via `generate-agent-benchmark-summary.mjs`.
 * @param {String} resultsDir
 * @returns {Promise<Object>}
 */
async function writeGeneratedSummary(resultsDir) {
    const summary = buildExport(await readResults(resultsDir));
    await fs.outputJson(path.join(resultsDir, 'summary.json'), summary, {spaces: 2});
    return summary;
}

describe('verifyAgentResults', () => {
    it('passes on a valid multi-run tree (passed, task_failed, launch_failure, null-exit replay, and pending) with matching summary.json', async () => {
        await withTempDir(async dir => {
            await fs.outputJson(
                path.join(dir, 'claude/claude-opus-5-5/arm-c-neo-kb-neural-link/run-1/manifest.json'),
                createValidManifest({run: 1, runs: 3, pass: true}),
                {spaces: 2}
            );
            await fs.outputJson(
                path.join(dir, 'claude/claude-opus-5-5/arm-c-neo-kb-neural-link/run-2/manifest.json'),
                createValidManifest({
                    run          : 2,
                    runs         : 3,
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
                path.join(dir, 'claude/claude-opus-5-5/arm-c-neo-kb-neural-link/run-3/manifest.json'),
                createValidManifest({
                    run          : 3,
                    runs         : 3,
                    pass         : false,
                    runOutcome   : 'launch_failure',
                    exit         : {code: null, signal: 'SIGTERM', timedOut: true},
                    model        : null,
                    timeToGreenMs: null,
                    tokens       : null,
                    turns        : null,
                    costUsd      : null
                }),
                {spaces: 2}
            );
            await fs.outputJson(
                path.join(dir, 'claude/claude-opus-5-5/arm-a-react-ag-grid-mcp/run-1/manifest.json'),
                createValidManifest({
                    arm       : 'arm-a-react-ag-grid-mcp',
                    run       : 1,
                    runs      : 1,
                    engine    : 'ag-grid-community@36.3.0',
                    skills    : null,
                    exit      : null,
                    runOutcome: null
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
            assert.equal(result.ok, true, `expected pass, got: ${result.errors.join('; ')}`);
            assert.equal(result.manifests, 4);
            assert.equal(result.pending, 1);
            assert.equal(result.summaryChecked, true);

            const cliStdout = execFileSync(process.execPath, [verifyScriptPath, '--dir', dir], {encoding: 'utf8'});
            assert.match(cliStdout, /4 manifest\(s\), 1 pending, summary\.json deterministic — OK/);
        });
    });

    it('enforces schema if/then contracts, additionalProperties, and date/date-time formats', async () => {
        const invalidManifests = [
            {name: 'launch_failure cannot pass',        overrides: {runOutcome: 'launch_failure', pass: true, tokens: null},  pattern: /manifest\.json\/pass/},
            {name: 'launch_failure must null tokens',   overrides: {runOutcome: 'launch_failure', pass: false},               pattern: /manifest\.json\/tokens/},
            {name: 'passed outcome requires pass=true', overrides: {runOutcome: 'passed', pass: false},                       pattern: /manifest\.json\/pass/},
            {name: 'task_failed requires pass=false',   overrides: {runOutcome: 'task_failed', pass: true},                   pattern: /manifest\.json\/pass/},
            {name: 'pass=true rejects non-zero exit',   overrides: {pass: true, exit: {code: 1, signal: null, timedOut: false}}, pattern: /manifest\.json\/exit\/code/},
            {name: 'pass=true rejects timedOut exit',   overrides: {pass: true, exit: {code: 0, signal: null, timedOut: true}},  pattern: /manifest\.json\/exit\/timedOut/},
            {name: 'pass=true rejects signaled exit',   overrides: {pass: true, exit: {code: 0, signal: 'SIGTERM', timedOut: false}}, pattern: /manifest\.json\/exit\/signal/},
            {name: 'rejects extra manifest properties', overrides: {unexpectedKey: true},                                     pattern: /additional properties/},
            {name: 'rejects invalid calendar date-time', overrides: {endedAt: '2026-02-30T10:00:00.000Z'},                    pattern: /format "date-time"/}
        ];

        for (const {name, overrides, pattern} of invalidManifests) {
            await withTempDir(async dir => {
                await fs.outputJson(path.join(dir, 'arm-c/run-1/manifest.json'), createValidManifest(overrides), {spaces: 2});
                await writeGeneratedSummary(dir);

                const result = await verifyAgentResults({dir});
                assert.equal(result.ok, false, `expected failure for: ${name}`);
                assert.ok(result.errors.some(err => pattern.test(err)), `${name}: expected ${pattern}, got ${JSON.stringify(result.errors)}`);
            });
        }

        await withTempDir(async dir => {
            await fs.outputJson(
                path.join(dir, 'claude/pending.json'),
                createValidPending({since: '2026-02-30', extra: 1}),
                {spaces: 2}
            );
            await writeGeneratedSummary(dir);

            const result = await verifyAgentResults({dir});
            assert.equal(result.ok, false);
            assert.ok(result.errors.some(err => /pending\.json\/since.*format "date"/.test(err)));
            assert.ok(result.errors.some(err => /additional properties/.test(err)));
        });
    });

    it('rejects orphaned run-<k> folders, mismatched run-<k> numbers, and run > runs', async () => {
        await withTempDir(async dir => {
            await fs.outputJson(path.join(dir, 'arm-c/run-1/manifest.json'), createValidManifest({run: 2, runs: 3}), {spaces: 2});
            await fs.outputJson(path.join(dir, 'arm-c/run-01/manifest.json'), createValidManifest({run: 1, runs: 3}), {spaces: 2});
            await fs.outputJson(path.join(dir, 'arm-c/run-4/manifest.json'), createValidManifest({run: 4, runs: 3}), {spaces: 2});
            await fs.ensureDir(path.join(dir, 'arm-c/run-2'));
            await fs.outputFile(path.join(dir, 'arm-c/run-3/transcript.jsonl'), '{"type":"system"}\n');
            await writeGeneratedSummary(dir);

            const result = await verifyAgentResults({dir});
            assert.equal(result.ok, false);
            assert.ok(result.errors.some(err => /run-1[/\\]manifest\.json: run \(2\) does not match parent directory "run-1"/.test(err)));
            assert.ok(result.errors.some(err => /run-01[/\\]manifest\.json: run \(1\) does not match parent directory "run-01"/.test(err)));
            assert.ok(result.errors.some(err => /run-4[/\\]manifest\.json: run \(4\) exceeds runs \(3\)/.test(err)));
            assert.ok(result.errors.some(err => /run-2: orphaned run directory missing manifest\.json/.test(err)));
            assert.ok(result.errors.some(err => /run-3: orphaned run directory missing manifest\.json/.test(err)));
        });
    });

    it('rejects manifests where endedAt precedes startedAt', async () => {
        await withTempDir(async dir => {
            await fs.outputJson(
                path.join(dir, 'arm-c/run-1/manifest.json'),
                createValidManifest({
                    startedAt: '2026-12-26T10:05:00.000Z',
                    endedAt  : '2026-12-26T10:00:00.000Z'
                }),
                {spaces: 2}
            );
            await writeGeneratedSummary(dir);

            const result = await verifyAgentResults({dir});
            assert.equal(result.ok, false);
            assert.ok(result.errors.some(err => /endedAt .* precedes startedAt/.test(err)));
        });
    });

    it('rejects pending/complete mutual exclusion violations and duplicate pending declarations', async () => {
        // 1. Same model directory declares pending.json AND has a nested completed run
        await withTempDir(async dir => {
            await fs.outputJson(path.join(dir, 'claude/claude-opus-5-5/arm-c/run-1/manifest.json'), createValidManifest({run: 1, runs: 1}), {spaces: 2});
            await fs.outputJson(path.join(dir, 'claude/claude-opus-5-5/pending.json'), createValidPending({harness: 'claude-code', model: 'claude-opus-5-5'}), {spaces: 2});
            await writeGeneratedSummary(dir);

            const result = await verifyAgentResults({dir});
            assert.equal(result.ok, false);
            assert.ok(result.errors.some(err => /conflicts with completed run/.test(err)));
        });

        // 2. Sibling directory declares pending.json for a (harness, model) completed elsewhere
        await withTempDir(async dir => {
            await fs.outputJson(path.join(dir, 'runs/arm-c/run-1/manifest.json'), createValidManifest({run: 1, runs: 1, harness: 'codex', model: 'gpt-5-4'}), {spaces: 2});
            await fs.outputJson(path.join(dir, 'pending/codex-gpt-5-4/pending.json'), createValidPending({harness: 'codex', model: 'gpt-5-4'}), {spaces: 2});
            await writeGeneratedSummary(dir);

            const result = await verifyAgentResults({dir});
            assert.equal(result.ok, false);
            assert.ok(result.errors.some(err => /conflicts with completed run/.test(err)));
        });

        // 3. Same directory scope declares pending.json (different model) alongside a completed run
        await withTempDir(async dir => {
            await fs.outputJson(path.join(dir, 'arm-c/run-1/manifest.json'), createValidManifest({run: 1, runs: 1}), {spaces: 2});
            await fs.outputJson(path.join(dir, 'arm-c/pending.json'), createValidPending(), {spaces: 2});
            await writeGeneratedSummary(dir);

            const result = await verifyAgentResults({dir});
            assert.equal(result.ok, false);
            assert.ok(result.errors.some(err => /directory scope declares both pending\.json and completed run/.test(err)));
        });

        // 4. Duplicate pending.json for the same (harness, model)
        await withTempDir(async dir => {
            await fs.outputJson(path.join(dir, 'first/pending.json'), createValidPending({harness: 'gemini', model: 'gemini-3-pro'}), {spaces: 2});
            await fs.outputJson(path.join(dir, 'second/pending.json'), createValidPending({harness: 'gemini', model: 'gemini-3-pro', reason: 'quota'}), {spaces: 2});
            await writeGeneratedSummary(dir);

            const result = await verifyAgentResults({dir});
            assert.equal(result.ok, false);
            assert.ok(result.errors.some(err => /duplicate pending declaration/.test(err)));
        });
    });

    it('fails loudly when summary.json is missing, tampered, whitespace-drifted, or when JSON is malformed', async () => {
        await withTempDir(async dir => {
            await fs.outputJson(path.join(dir, 'arm-c/run-1/manifest.json'), createValidManifest({run: 1, runs: 1}), {spaces: 2});

            const missing = await verifyAgentResults({dir});
            assert.equal(missing.ok, false);
            assert.ok(missing.errors.some(err => /missing summary\.json/.test(err)));

            const summary  = await writeGeneratedSummary(dir),
                  expected = `${JSON.stringify(summary, null, 2)}\n`;
            assert.equal((await verifyAgentResults({dir})).ok, true);

            // Tampered metric prints Node's assert.strictEqual diff
            const tampered = structuredClone(summary);
            tampered.rows[0].passed = 0;
            await fs.outputJson(path.join(dir, 'summary.json'), tampered, {spaces: 2});
            const metricDrift = await verifyAgentResults({dir});
            assert.equal(metricDrift.ok, false);
            assert.ok(metricDrift.errors.some(err => /drifted from recomputed summary/.test(err) && /"passed": 0/.test(err)));

            // 1-byte missing trailing newline & CRLF drift
            for (const mutated of [expected.slice(0, -1), expected.replace(/\n/g, '\r\n'), '{"schema": 1, broken}']) {
                await fs.writeFile(path.join(dir, 'summary.json'), mutated, 'utf8');
                const drifted = await verifyAgentResults({dir});
                assert.equal(drifted.ok, false);
                assert.ok(drifted.errors.some(err => /drifted from recomputed summary/.test(err)));
            }
        });

        await withTempDir(async dir => {
            await fs.outputFile(path.join(dir, 'arm-c/run-1/manifest.json'), '{not-json');
            await fs.outputFile(path.join(dir, 'claude/pending.json'), '{also-not-json');

            const result = await verifyAgentResults({dir});
            assert.equal(result.ok, false);
            assert.ok(result.errors.some(err => /run-1[/\\]manifest\.json: invalid JSON/.test(err)));
            assert.ok(result.errors.some(err => /claude[/\\]pending\.json: invalid JSON/.test(err)));
        });
    });

    it('handles default missing root, explicit missing --dir, empty dirs, and CLI flags', async () => {
        await withTempDir(async parent => {
            const missingDir = path.join(parent, 'does-not-exist'),
                  emptyDir   = path.join(parent, 'empty');

            assert.equal((await verifyAgentResults({dir: missingDir, allowMissingRoot: true})).ok, true);
            assert.equal((await verifyAgentResults({dir: missingDir, allowMissingRoot: false})).ok, false);

            await fs.ensureDir(emptyDir);
            assert.equal((await verifyAgentResults({dir: emptyDir})).ok, true);
            await writeGeneratedSummary(emptyDir);
            assert.equal((await verifyAgentResults({dir: emptyDir})).ok, true);
            await fs.writeFile(path.join(emptyDir, 'summary.json'), '{}\n', 'utf8');
            assert.equal((await verifyAgentResults({dir: emptyDir})).ok, false);

            assert.throws(
                () => execFileSync(process.execPath, [verifyScriptPath, '--dir', missingDir], {encoding: 'utf8', stdio: 'pipe'}),
                err => /Results directory does not exist/.test(err.stderr)
            );
            assert.throws(
                () => execFileSync(process.execPath, [verifyScriptPath, '--bogus'], {encoding: 'utf8', stdio: 'pipe'}),
                err => /Unknown option/.test(err.stderr)
            );
        });

        assert.match(execFileSync(process.execPath, [verifyScriptPath], {cwd: repoRoot, encoding: 'utf8'}), /OK/);
        assert.match(execFileSync(process.execPath, [verifyScriptPath, '--help'], {encoding: 'utf8'}), /Usage: node scripts\/verify-agent-results\.mjs/);
    });

    it('round-trips live buildRunManifest output through generate-agent-benchmark-summary.mjs', async () => {
        await withTempDir(async dir => {
            const claudeTranscript = [
                JSON.stringify({type: 'system', timestamp: '2026-12-26T10:00:00.000Z', claude_code_version: '2.1.119', model: 'claude-opus-5-5'}),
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
                JSON.stringify({type: 'result', timestamp: '2026-12-26T10:01:00.000Z', num_turns: 4, total_cost_usd: 0.19, duration_ms: 60000})
            ].join('\n');

            const passTelemetry = parseTranscriptTelemetry(claudeTranscript, {
                arm             : 'arm-c-neo-kb-neural-link',
                verificationRuns: [{timestamp: '2026-12-26T10:00:45.000Z', pass: true}],
                rootDir         : repoRoot
            });
            passTelemetry.exit       = {code: 0, signal: null, timedOut: false};
            passTelemetry.runOutcome = 'passed';

            const launchFailTelemetry = parseTranscriptTelemetry(JSON.stringify({
                type      : 'benchmark_launch_failure',
                timestamp : '2026-12-26T10:02:00.000Z',
                arm       : 'arm-c-neo-kb-neural-link',
                harness   : 'claude-code',
                exitCode  : 1,
                signal    : null,
                diagnostic: 'auth missing'
            }), {arm: 'arm-c-neo-kb-neural-link', harness: 'claude-code', rootDir: repoRoot});
            launchFailTelemetry.exit = {code: 1, signal: null, timedOut: false};

            const operateTelemetry = parseTranscriptTelemetry('', {
                arm    : 'operate-react-dom',
                harness: 'codex',
                rootDir: repoRoot
            });
            operateTelemetry.exit       = {code: 0, signal: null, timedOut: false};
            operateTelemetry.runOutcome = 'task_failed';

            await fs.outputJson(path.join(dir, 'claude/arm-c/run-1/manifest.json'), buildRunManifest({
                telemetry: passTelemetry, task: BUILD_TASK, run: 1, runs: 2, requestedModel: 'opus',
                startedAt: new Date('2026-12-26T10:00:00.000Z'), endedAt: new Date('2026-12-26T10:01:00.000Z'), rootDir: repoRoot
            }), {spaces: 2});

            await fs.outputJson(path.join(dir, 'claude/arm-c/run-2/manifest.json'), buildRunManifest({
                telemetry: launchFailTelemetry, task: BUILD_TASK, run: 2, runs: 2, requestedModel: 'opus',
                startedAt: new Date('2026-12-26T10:02:00.000Z'), endedAt: new Date('2026-12-26T10:02:02.000Z'), rootDir: repoRoot
            }), {spaces: 2});

            await fs.outputJson(path.join(dir, 'codex/operate-react-dom/run-1/manifest.json'), buildRunManifest({
                telemetry: operateTelemetry, task: OPERATE_TASK, run: 1, runs: 1, requestedModel: 'gpt-5-4',
                startedAt: new Date('2026-12-26T10:03:00.000Z'), endedAt: new Date('2026-12-26T10:03:15.000Z'), rootDir: repoRoot
            }), {spaces: 2});

            execFileSync(process.execPath, [summaryScriptPath, dir, '--json', path.join(dir, 'summary.json')], {cwd: repoRoot, encoding: 'utf8'});

            const result = await verifyAgentResults({dir});
            assert.equal(result.ok, true, `live buildRunManifest round-trip failed: ${result.errors.join('; ')}`);
            assert.equal(result.manifests, 3);
            assert.equal(result.summaryChecked, true);
        });
    });

    it('round-trips live Memory Core buildRunManifest output (all 3 arms) through schema and summary verification', async () => {
        await withTempDir(async dir => {
            const corpusSha = 'f5e885bba8c281ba3c14130f37b17368ec64aa98fd7b91ea354072baeb97499d',
                  taskId    = 'memory-core-t01-adr0050-d8',
                  arms      = [
                      {arm: 'memory-core-nothing', memoryMode: 'nothing', packageVersion: null, corpusSha: null, pass: false, runOutcome: 'task_failed'},
                      {arm: 'memory-core-workspace-markdown', memoryMode: 'workspace-markdown', packageVersion: null, corpusSha, pass: true, runOutcome: 'passed'},
                      {arm: 'memory-core-1.0.0', memoryMode: 'memory-core', packageVersion: '1.0.0', corpusSha, pass: true, runOutcome: 'passed'}
                  ];

            for (const cfg of arms) {
                const telemetry = parseTranscriptTelemetry('', {
                    arm             : cfg.arm,
                    harness         : 'claude-code',
                    verificationRuns: cfg.pass ? [{timestamp: '2026-12-27T10:00:45.000Z', pass: true}] : [],
                    rootDir         : repoRoot
                });
                telemetry.exit          = {code: 0, signal: null, timedOut: false};
                telemetry.runOutcome    = cfg.runOutcome;
                telemetry.resolvedModel = 'claude-opus-5-6';
                telemetry.memoryCore    = {
                    memoryMode           : cfg.memoryMode,
                    packageVersion       : cfg.packageVersion,
                    corpusSha            : cfg.corpusSha,
                    splitId              : 'eval-v1',
                    unsupportedModalities: cfg.packageVersion ? ['embeddings', 'visual'] : [],
                    grading              : {
                        pass  : cfg.pass,
                        score : cfg.pass ? 1 : 0.25,
                        stages: {
                            searchPrecededAction  : cfg.memoryMode !== 'nothing',
                            stage2Hit             : cfg.pass,
                            stage2HitRate         : cfg.pass ? 1 : 0,
                            decidingDetailRead    : cfg.pass,
                            actionHonouredDecision: cfg.pass
                        }
                    }
                };

                await fs.outputJson(path.join(dir, `claude/${cfg.arm}/run-1/manifest.json`), buildRunManifest({
                    telemetry,
                    task          : taskId,
                    run           : 1,
                    runs          : 1,
                    requestedModel: 'opus',
                    startedAt     : new Date('2026-12-27T10:00:00.000Z'),
                    endedAt       : new Date('2026-12-27T10:01:00.000Z'),
                    rootDir       : repoRoot
                }), {spaces: 2});
            }

            execFileSync(process.execPath, [summaryScriptPath, dir, '--json', path.join(dir, 'summary.json')], {cwd: repoRoot, encoding: 'utf8'});

            const result = await verifyAgentResults({dir});
            assert.equal(result.ok, true, `Memory Core buildRunManifest round-trip failed: ${result.errors.join('; ')}`);
            assert.equal(result.manifests, 3);
            assert.equal(result.summaryChecked, true);

            const summary = await fs.readJson(path.join(dir, 'summary.json'));
            assert.equal(summary.memoryCore.comparisons.length, 1);
            assert.equal(summary.memoryCore.comparisons[0].eligibility.eligible, true);
            assert.equal(summary.memoryCore.comparisons[0].signTest.verdict, 'insufficient-pairs');
        });
    });

    it('retains null-model launch_failure trials in the Memory Core comparison denominator through schema and summary verification', async () => {
        await withTempDir(async dir => {
            const corpusSha = 'f5e885bba8c281ba3c14130f37b17368ec64aa98fd7b91ea354072baeb97499d',
                  taskId    = 'memory-core-t01-adr0050-d8',
                  entries   = [
                      {arm: 'memory-core-workspace-markdown', memoryMode: 'workspace-markdown', packageVersion: null, run: 1, runs: 2, pass: true,  runOutcome: 'passed',         resolvedModel: 'claude-opus-5-6'},
                      {arm: 'memory-core-workspace-markdown', memoryMode: 'workspace-markdown', packageVersion: null, run: 2, runs: 2, pass: true,  runOutcome: 'passed',         resolvedModel: 'claude-opus-5-6'},
                      {arm: 'memory-core-1.0.0',              memoryMode: 'memory-core',        packageVersion: '1.0.0', run: 1, runs: 2, pass: true,  runOutcome: 'passed',      resolvedModel: 'claude-opus-5-6'},
                      {arm: 'memory-core-1.0.0',              memoryMode: 'memory-core',        packageVersion: '1.0.0', run: 2, runs: 2, pass: false, runOutcome: 'launch_failure', resolvedModel: null}
                  ];

            for (const cfg of entries) {
                const isLaunchFail = cfg.runOutcome === 'launch_failure',
                      telemetry    = parseTranscriptTelemetry(
                          isLaunchFail
                              ? JSON.stringify({type: 'benchmark_launch_failure', timestamp: '2026-12-27T10:02:00.000Z', arm: cfg.arm, harness: 'claude-code', exitCode: 1, signal: null, diagnostic: 'launch failed'})
                              : '',
                          {
                              arm             : cfg.arm,
                              harness         : 'claude-code',
                              verificationRuns: cfg.pass ? [{timestamp: '2026-12-27T10:00:45.000Z', pass: true}] : [],
                              rootDir         : repoRoot
                          }
                      );
                telemetry.exit          = {code: isLaunchFail ? 1 : 0, signal: null, timedOut: false};
                telemetry.runOutcome    = cfg.runOutcome;
                telemetry.resolvedModel = cfg.resolvedModel;
                telemetry.memoryCore    = {
                    memoryMode           : cfg.memoryMode,
                    packageVersion       : cfg.packageVersion,
                    corpusSha,
                    splitId              : 'eval-v1',
                    unsupportedModalities: cfg.packageVersion ? ['embeddings', 'visual'] : [],
                    grading              : isLaunchFail ? null : {
                        pass  : cfg.pass,
                        score : 1,
                        stages: {
                            searchPrecededAction  : true,
                            stage2Hit             : true,
                            stage2HitRate         : 1,
                            stage2ReturnedHit     : true,
                            stage2ReturnedHitRate : 1,
                            decidingDetailRead    : true,
                            decidingDetailInferred: false,
                            decidingDetailDelivery: 'observed',
                            actionHonouredDecision: true
                        }
                    }
                };

                await fs.outputJson(path.join(dir, `claude/${cfg.arm}/run-${cfg.run}/manifest.json`), buildRunManifest({
                    telemetry,
                    task          : taskId,
                    run           : cfg.run,
                    runs          : cfg.runs,
                    requestedModel: 'opus',
                    startedAt     : new Date('2026-12-27T10:00:00.000Z'),
                    endedAt       : new Date('2026-12-27T10:01:00.000Z'),
                    rootDir       : repoRoot
                }), {spaces: 2});
            }

            execFileSync(process.execPath, [summaryScriptPath, dir, '--json', path.join(dir, 'summary.json')], {cwd: repoRoot, encoding: 'utf8'});

            const result = await verifyAgentResults({dir});
            assert.equal(result.ok, true, `Memory Core launch_failure round-trip failed: ${result.errors.join('; ')}`);

            const summary = await fs.readJson(path.join(dir, 'summary.json'));
            assert.equal(summary.memoryCore.comparisons.length, 1);
            const cmp = summary.memoryCore.comparisons[0];
            assert.equal(cmp.model, 'claude-opus-5-6');
            assert.equal(cmp.eligibility.eligible, true);
            assert.equal(cmp.stage2.treatment.runs, 2);
            assert.equal(cmp.stage2.treatment.passed, 1);
            assert.equal(cmp.stage2.treatment.launchFailures, 1);
            assert.equal(cmp.stage2.treatment.unreportedModelRuns, 1);
            assert.equal(cmp.pairedTasks[0].outcome, 'loss');
            assert.equal(cmp.signTest.verdict, 'insufficient-pairs');
        });
    });
});
