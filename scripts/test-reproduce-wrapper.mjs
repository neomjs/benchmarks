import assert          from 'node:assert/strict';
import {execFileSync}  from 'node:child_process';
import {EventEmitter}  from 'node:events';
import fs              from 'fs-extra';
import os              from 'node:os';
import path            from 'node:path';
import {describe, it}  from 'node:test';
import {fileURLToPath} from 'node:url';
import {BUILD_TASK, OPERATE_TASK} from '../agent-benchmarks/runner/runAgentBenchmark.mjs';
import {
    DEFAULT_IMAGE,
    DOCKERFILE_REL_PATH,
    buildDockerArgs,
    buildDockerBuildArgs,
    parseReproduceArgs,
    runReproduce
} from './reproduce-agent-benchmark.mjs';

/**
 * @module scripts/test-reproduce-wrapper
 * @summary Zero-network unit tests for `scripts/reproduce-agent-benchmark.mjs`,
 * `scripts/reproduce-agent-benchmark.sh`, and static security audits of `agent-benchmarks/docker/Dockerfile`.
 */

const __filename     = fileURLToPath(import.meta.url);
const repoRoot       = path.resolve(path.dirname(__filename), '..');
const dockerfilePath = path.join(repoRoot, DOCKERFILE_REL_PATH);
const shWrapperPath  = path.join(repoRoot, 'scripts/reproduce-agent-benchmark.sh');
const mjsWrapperPath = path.join(repoRoot, 'scripts/reproduce-agent-benchmark.mjs');

/**
 * @summary Creates a mock `spawn` recording invocations and resolving each from `outcomes`.
 * @param {Array<{code?: Number|null, signal?: String|null}>} [outcomes=[{code: 0}]]
 * @returns {{spawn: Function, calls: Array<{bin: String, args: String[], options: Object}>}}
 */
function createMockSpawn(outcomes = [{code: 0}]) {
    const calls = [];
    let index   = 0;
    const spawn = (bin, args, options) => {
        calls.push({bin, args: [...args], options});
        const child   = new EventEmitter(),
              outcome = outcomes[Math.min(index++, outcomes.length - 1)];
        queueMicrotask(() => child.emit('close', outcome.code ?? null, outcome.signal ?? null));
        return child;
    };
    return {spawn, calls};
}

/**
 * @summary Creates an in-memory stdout sink capturing written chunks.
 * @returns {{stream: {write: Function}, output: () => String}}
 */
function createMemoryStdout() {
    let buffer = '';
    return {stream: {write: chunk => { buffer += String(chunk); }}, output: () => buffer};
}

describe('parseReproduceArgs', () => {
    const ctx = {cwd: '/tmp/bench-cwd', homeDir: '/Users/reviewer'};

    it('normalizes harness aliases, task aliases, canonical task IDs, and defaults', () => {
        const claude = parseReproduceArgs(['--harness', 'claude', '--task', 'build'], ctx);
        assert.deepEqual(
            {h: claude.harness, k: claude.apiKeyEnv, t: claude.task, a: claude.arm, r: claude.runs, m: claude.model, i: claude.image, b: claude.buildMode, d: claude.dryRun},
            {h: 'claude-code', k: 'ANTHROPIC_API_KEY', t: BUILD_TASK, a: 'all', r: 1, m: null, i: DEFAULT_IMAGE, b: 'auto', d: false}
        );
        assert.equal(claude.outDir, path.resolve(ctx.cwd, 'agent-benchmarks/results'));

        const full = parseReproduceArgs(
            ['--harness', 'claude-code', '--task', BUILD_TASK, '--arm', 'arm-c-neo-kb-neural-link', '--model', 'claude-sonnet-4-6', '--runs', '3', '--out-dir', './custom', '--image', 'custom:tag', '--build', '--post-exit-verify'],
            ctx
        );
        assert.equal(full.arm, 'arm-c-neo-kb-neural-link');
        assert.equal(full.model, 'claude-sonnet-4-6');
        assert.equal(full.runs, 3);
        assert.equal(full.outDir, path.resolve(ctx.cwd, 'custom'));
        assert.equal(full.image, 'custom:tag');
        assert.equal(full.buildMode, 'always');
        assert.equal(full.postExitVerify, true);

        const codex = parseReproduceArgs(['--harness', 'codex', '--task', 'operate', '--arm', 'operate-neo-dom', '--no-build', '--print-command'], ctx);
        assert.equal(codex.apiKeyEnv, 'OPENAI_API_KEY');
        assert.equal(codex.task, OPERATE_TASK);
        assert.equal(codex.buildMode, 'never');
        assert.equal(codex.dryRun, true);

        const gemini = parseReproduceArgs(['--harness', 'gemini', '--task', OPERATE_TASK, '--dry-run'], ctx);
        assert.equal(gemini.apiKeyEnv, 'GEMINI_API_KEY');
        assert.equal(gemini.dryRun, true);
    });

    it('passes through any canonical task ID declared in TASK_DECLARATIONS (e.g. future Memory Core tasks)', () => {
        const parsed = parseReproduceArgs(
            ['--harness', 'gemini', '--task', 'memory-core-recall', '--arm', 'memory-core-baseline'],
            {...ctx, taskDeclarations: {'memory-core-recall': {promptPath: 'p', agentPrompt: 'a'}}, armDeclarations: {'memory-core-baseline': {task: 'memory-core-recall'}}}
        );
        assert.equal(parsed.task, 'memory-core-recall');
        assert.equal(parsed.arm, 'memory-core-baseline');
    });

    it('returns help=true for --help and -h without requiring other options', () => {
        assert.deepEqual(parseReproduceArgs(['--help'], ctx), {help: true});
        assert.deepEqual(parseReproduceArgs(['-h'], ctx), {help: true});
    });

    it('rejects missing or invalid --harness, --task, --arm, --runs, conflicting build flags, and unsafe --out-dir', () => {
        const badCases = [
            [['--task', 'build'],                                                 /Missing required option: --harness/],
            [['--harness', 'cursor', '--task', 'build'],                          /Invalid --harness/],
            [['--harness', 'claude'],                                             /Missing required option: --task/],
            [['--harness', 'claude', '--task', 'bogus-task'],                     /Invalid --task/],
            [['--harness', 'claude', '--task', 'build', '--arm', ''],             /Invalid --arm/],
            [['--harness', 'claude', '--task', 'build', '--arm', 'unknown-arm'],  /Invalid --arm/],
            [['--harness', 'claude', '--task', 'build', '--arm', 'operate-neo-dom'], /Invalid --arm/],
            [['--harness', 'claude', '--task', 'build', '--runs', '0'],           /Invalid --runs/],
            [['--harness', 'claude', '--task', 'build', '--runs=-2'],             /Invalid --runs/],
            [['--harness', 'claude', '--task', 'build', '--runs', '-2'],          /Option '--runs' argument is ambiguous/],
            [['--harness', 'claude', '--task', 'build', '--runs', '1.5'],         /Invalid --runs/],
            [['--harness', 'claude', '--task', 'build', '--runs', 'two'],         /Invalid --runs/],
            [['--harness', 'claude', '--task', 'build', '--model', ''],           /Invalid --model/],
            [['--harness', 'claude', '--task', 'build', '--timeout-ms', '0'],     /Invalid --timeout-ms/],
            [['--harness', 'claude', '--task', 'build', '--image', 'bad image'],  /Invalid --image/],
            [['--harness', 'claude', '--task', 'build', '--build', '--no-build'], /Cannot specify both --build and --no-build/],
            [['--harness', 'claude', '--task', 'build', '--out-dir', ''],         /Invalid --out-dir/],
            [['--harness', 'claude', '--task', 'build', '--out-dir', '/'],        /Refusing to mount host root or home directory/],
            [['--harness', 'claude', '--task', 'build', '--out-dir', ctx.homeDir], /Refusing to mount host root or home directory/],
            [['--harness', 'claude', '--task', 'build', 'extra-pos'],             /Unexpected positional argument/],
            [['--harness', 'claude', '--task', 'build', '--unknown-flag'],        /Unknown option/]
        ];
        for (const [args, pattern] of badCases) {
            assert.throws(() => parseReproduceArgs(args, ctx), pattern, `expected ${pattern} for ${JSON.stringify(args)}`);
        }
    });
});

describe('buildDockerArgs', () => {
    it('forwards ONLY the single selected provider key by name and mounts ONLY resolved outDir:/out', () => {
        for (const [harness, runnerHarness, expectedKey] of [
            ['claude', 'claude-code', 'ANTHROPIC_API_KEY'],
            ['codex',  'codex',       'OPENAI_API_KEY'],
            ['gemini', 'gemini',      'GEMINI_API_KEY']
        ]) {
            const config     = parseReproduceArgs(['--harness', harness, '--task', 'build', '--arm', 'all', '--runs', '2', '--out-dir', '/tmp/repro-out'], {cwd: '/tmp', homeDir: '/Users/reviewer'}),
                  args       = buildDockerArgs(config),
                  envFlags   = args.reduce((acc, arg, i) => (arg === '-e' || arg === '--env' ? [...acc, args[i + 1]] : acc), []),
                  mountFlags = args.reduce((acc, arg, i) => (arg === '-v' || arg === '--volume' || arg === '--mount' ? [...acc, args[i + 1]] : acc), []);

            assert.equal(args[0], 'run');
            assert.ok(args.includes('--rm'));
            assert.deepEqual(envFlags, [expectedKey]);
            assert.equal(args.some(arg => arg.startsWith('-e=') || arg.startsWith('--env=')), false);
            assert.deepEqual(mountFlags, [`${path.resolve('/tmp', '/tmp/repro-out')}:/out`]);
            for (const forbidden of ['/Users/reviewer', '.claude', '.codex', '.gemini', 'HOME']) {
                assert.equal(args.some(arg => arg.includes(forbidden)), false, `unexpected ${forbidden}`);
            }
            assert.deepEqual(args.slice(args.indexOf(DEFAULT_IMAGE) + 1), [
                'node', 'agent-benchmarks/docker/container-run.mjs',
                '--harness', runnerHarness, '--task', BUILD_TASK, '--run-all', '--runs', '2', '--out-dir', '/out'
            ]);
        }
    });

    it('emits --run-arm, --model, and --timeout-ms for targeted runs', () => {
        const config = parseReproduceArgs(
            ['--harness', 'claude', '--task', 'operate', '--arm', 'operate-neo-neural-link', '--model', 'claude-opus-4-6', '--timeout-ms', '600000', '--out-dir', '/tmp/op-out'],
            {cwd: '/tmp', homeDir: '/Users/reviewer'}
        );
        const args = buildDockerArgs(config);
        assert.ok(args.includes('--run-arm') && args.includes('operate-neo-neural-link') && !args.includes('--run-all'));
        assert.ok(args.includes('--model') && args.includes('claude-opus-4-6'));
        assert.ok(args.includes('--timeout-ms') && args.includes('600000'));
    });
});

describe('runReproduce', () => {
    const allThreeKeys = {
        PATH: '/usr/bin:/bin', HOME: '/Users/reviewer',
        ANTHROPIC_API_KEY: 'sk-ant-secret-111111', OPENAI_API_KEY: 'sk-openai-secret-222222', GEMINI_API_KEY: 'AIza-gemini-secret-333333'
    };

    it('prints usage on --help without invoking docker or creating directories', async () => {
        const {spawn, calls} = createMockSpawn(), sink = createMemoryStdout();
        let ensured = false;
        const res   = await runReproduce(['--help'], {env: {}, spawn, ensureDir: async () => { ensured = true; }, stdout: sink.stream});
        assert.equal(res.exitCode, 0);
        assert.equal(res.help, true);
        assert.equal(calls.length, 0);
        assert.equal(ensured, false);
        assert.match(sink.output(), /Usage: node scripts\/reproduce-agent-benchmark\.mjs/);
    });

    it('handles --dry-run and --print-command without API keys, dir creation, docker calls, or secret leakage', async () => {
        for (const flag of ['--dry-run', '--print-command']) {
            const {spawn, calls} = createMockSpawn(), sink = createMemoryStdout();
            let ensured = false;
            const res   = await runReproduce(
                [flag, '--harness', 'claude', '--task', 'build', '--arm', 'all', '--runs', '1', '--out-dir', '/tmp/dry-out'],
                {env: allThreeKeys, cwd: '/tmp', homeDir: '/Users/reviewer', spawn, ensureDir: async () => { ensured = true; }, stdout: sink.stream}
            );
            assert.equal(res.exitCode, 0);
            assert.equal(res.dryRun, true);
            assert.equal(calls.length, 0);
            assert.equal(ensured, false);
            assert.match(sink.output(), /^docker run --rm .* -e ANTHROPIC_API_KEY -v .*\/tmp\/dry-out:\/out /);
            for (const secret of [allThreeKeys.ANTHROPIC_API_KEY, allThreeKeys.OPENAI_API_KEY, allThreeKeys.GEMINI_API_KEY]) {
                assert.equal(sink.output().includes(secret), false);
            }
        }

        const sink = createMemoryStdout();
        const res  = await runReproduce(['--dry-run', '--build', '--harness', 'codex', '--task', 'operate', '--out-dir', '/tmp/dry-b'], {env: {}, cwd: '/tmp', homeDir: '/Users/reviewer', stdout: sink.stream});
        assert.equal(res.exitCode, 0);
        const lines = sink.output().trim().split('\n');
        assert.equal(lines.length, 2);
        assert.match(lines[0], /^docker build -f /);
        assert.match(lines[1], /^docker run --rm .* -e OPENAI_API_KEY /);
    });

    it('rejects missing API key when not --dry-run, even when foreign provider keys exist', async () => {
        for (const [harness, missing, env] of [
            ['claude', 'ANTHROPIC_API_KEY', {OPENAI_API_KEY: 'x', GEMINI_API_KEY: 'y'}],
            ['codex',  'OPENAI_API_KEY',    {ANTHROPIC_API_KEY: 'x', GEMINI_API_KEY: 'y'}],
            ['gemini', 'GEMINI_API_KEY',    {ANTHROPIC_API_KEY: 'x', OPENAI_API_KEY: 'y'}]
        ]) {
            const {spawn, calls} = createMockSpawn();
            await assert.rejects(
                () => runReproduce(['--harness', harness, '--task', 'build', '--out-dir', '/tmp/out'], {env, cwd: '/tmp', homeDir: '/Users/reviewer', spawn, ensureDir: async () => {}}),
                new RegExp(`Missing required environment variable ${missing}`)
            );
            assert.equal(calls.length, 0);
        }
    });

    it('forwards ONLY the selected provider key in spawn env & zero secret values in argv when all 3 keys exist', async () => {
        for (const [harness, keep, drop] of [
            ['claude', 'ANTHROPIC_API_KEY', ['OPENAI_API_KEY', 'GEMINI_API_KEY']],
            ['codex',  'OPENAI_API_KEY',    ['ANTHROPIC_API_KEY', 'GEMINI_API_KEY']],
            ['gemini', 'GEMINI_API_KEY',    ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']]
        ]) {
            const {spawn, calls} = createMockSpawn([{code: 0}]), ensuredDirs = [];
            const res = await runReproduce(
                ['--no-build', '--harness', harness, '--task', 'build', '--out-dir', '/tmp/iso-out'],
                {env: allThreeKeys, cwd: '/tmp', homeDir: '/Users/reviewer', spawn, ensureDir: async d => { ensuredDirs.push(d); }}
            );
            assert.equal(res.exitCode, 0);
            assert.deepEqual(ensuredDirs, [path.resolve('/tmp', '/tmp/iso-out')]);
            assert.equal(calls.length, 1);
            assert.equal(calls[0].options.env[keep], allThreeKeys[keep]);
            for (const other of drop) assert.equal(calls[0].options.env[other], undefined);
            for (const secret of [allThreeKeys.ANTHROPIC_API_KEY, allThreeKeys.OPENAI_API_KEY, allThreeKeys.GEMINI_API_KEY]) {
                assert.equal(calls[0].args.some(arg => arg.includes(secret)), false);
            }
        }
    });

    it('auto-builds when image is missing, strips secrets from docker build, and propagates non-zero exit codes', async () => {
        const autoMock = createMockSpawn([{code: 1}, {code: 0}, {code: 42}]);
        const autoRes  = await runReproduce(['--harness', 'claude', '--task', 'build', '--out-dir', '/tmp/auto'], {env: allThreeKeys, cwd: '/tmp', homeDir: '/Users/reviewer', spawn: autoMock.spawn, ensureDir: async () => {}});
        assert.equal(autoRes.exitCode, 42);
        assert.deepEqual(autoMock.calls[0].args, ['image', 'inspect', DEFAULT_IMAGE]);
        assert.deepEqual(autoMock.calls[1].args, buildDockerBuildArgs({image: DEFAULT_IMAGE, repoRoot}));
        assert.equal(autoMock.calls[1].options.env.ANTHROPIC_API_KEY, undefined);
        assert.equal(autoMock.calls[1].options.env.OPENAI_API_KEY, undefined);
        assert.equal(autoMock.calls[1].options.env.GEMINI_API_KEY, undefined);

        const buildFail = createMockSpawn([{code: 2}]);
        const failRes   = await runReproduce(['--build', '--harness', 'codex', '--task', 'operate', '--out-dir', '/tmp/f'], {env: allThreeKeys, cwd: '/tmp', homeDir: '/Users/reviewer', spawn: buildFail.spawn, ensureDir: async () => {}});
        assert.equal(failRes.exitCode, 2);
        assert.equal(buildFail.calls.length, 1);

        const sigMock = createMockSpawn([{code: null, signal: 'SIGTERM'}]);
        const sigRes  = await runReproduce(['--no-build', '--harness', 'gemini', '--task', 'build', '--out-dir', '/tmp/s'], {env: allThreeKeys, cwd: '/tmp', homeDir: '/Users/reviewer', spawn: sigMock.spawn, ensureDir: async () => {}});
        assert.equal(sigRes.exitCode, 128 + (os.constants.signals.SIGTERM || 1));
    });
});

describe('Dockerfile & POSIX wrapper static audit', () => {
    it('pins Playwright base image to package-lock.json, runs as non-root USER, and embeds zero secrets', async () => {
        const [dockerfile, lockfile] = await Promise.all([fs.readFile(dockerfilePath, 'utf8'), fs.readJson(path.join(repoRoot, 'package-lock.json'))]);
        const lockedPw  = lockfile.packages?.['node_modules/@playwright/test']?.version;
        const fromLines = dockerfile.split('\n').map(l => l.trim()).filter(l => /^FROM\s+/i.test(l));
        const userLines = dockerfile.split('\n').map(l => l.trim()).filter(l => /^USER\s+/i.test(l));

        assert.ok(lockedPw);
        assert.equal(fromLines.length, 1);
        assert.match(fromLines[0], new RegExp(`^FROM\\s+mcr\\.microsoft\\.com/playwright:v${lockedPw.replaceAll('.', '\\.')}-[a-z0-9.-]+$`));
        assert.equal(/:latest\b/i.test(fromLines[0]), false);
        assert.match(dockerfile, /@anthropic-ai\/claude-code/);
        assert.match(dockerfile, /@openai\/codex/);
        assert.match(dockerfile, /@google\/gemini-cli/);
        assert.match(dockerfile, /mkdir\s+-p\s+.*\/out\b/);

        assert.ok(userLines.length >= 1);
        const finalUser = userLines.at(-1).replace(/^USER\s+/i, '').trim();
        assert.notEqual(finalUser, 'root');
        assert.equal(/^0(:|$)/.test(finalUser), false);

        for (const forbidden of [/ANTHROPIC_API_KEY/, /OPENAI_API_KEY/, /GEMINI_API_KEY/, /sk-[A-Za-z0-9_-]{8,}/, /AIza[A-Za-z0-9_-]{10,}/, /COPY\s+.*\.(?:env|claude|codex|gemini)\b/i]) {
            assert.equal(forbidden.test(dockerfile), false, `Dockerfile matched forbidden pattern: ${forbidden}`);
        }
    });

    it('ships an executable POSIX wrapper delegating cleanly to scripts/reproduce-agent-benchmark.mjs', async () => {
        const [shContent, shStat] = await Promise.all([fs.readFile(shWrapperPath, 'utf8'), fs.stat(shWrapperPath)]);
        assert.ok((shStat.mode & 0o111) !== 0);
        assert.match(shContent, /reproduce-agent-benchmark\.mjs/);
        const dryOut = execFileSync(process.execPath, [mjsWrapperPath, '--dry-run', '--harness', 'claude', '--task', 'build', '--arm', 'all', '--runs', '1', '--out-dir', '/tmp/bench-smoke'], {cwd: repoRoot, encoding: 'utf8'});
        assert.match(dryOut, /^docker run --rm .* -e ANTHROPIC_API_KEY -v .*\/tmp\/bench-smoke:\/out /);
    });
});
