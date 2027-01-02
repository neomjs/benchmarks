import assert          from 'node:assert/strict';
import {execFileSync}  from 'node:child_process';
import {EventEmitter}  from 'node:events';
import fs              from 'node:fs';
import os              from 'node:os';
import path            from 'node:path';
import {describe, it}  from 'node:test';
import {fileURLToPath} from 'node:url';
import {runInContainer} from '../agent-benchmarks/docker/container-run.mjs';
import {
    DEFAULT_IMAGE,
    DOCKERFILE_REL_PATH,
    buildDefaultOutDir,
    buildDockerArgs,
    buildDockerBuildArgs,
    parseReproduceArgs,
    runReproduce
} from './reproduce-agent-benchmark.mjs';

/**
 * @module scripts/test-reproduce-wrapper
 * @summary Zero-network unit tests for `scripts/reproduce-agent-benchmark.mjs`,
 * `scripts/reproduce-agent-benchmark.sh`, `agent-benchmarks/docker/container-run.mjs`,
 * and static security audits of `agent-benchmarks/docker/Dockerfile`.
 */

const __filename     = fileURLToPath(import.meta.url);
const repoRoot       = path.resolve(path.dirname(__filename), '..');
const dockerfilePath = path.join(repoRoot, DOCKERFILE_REL_PATH);
const shWrapperPath  = path.join(repoRoot, 'scripts/reproduce-agent-benchmark.sh');
const mjsWrapperPath = path.join(repoRoot, 'scripts/reproduce-agent-benchmark.mjs');
const runnerPath     = path.join(repoRoot, 'agent-benchmarks/runner/runAgentBenchmark.mjs');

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

function createMemoryStdout() {
    let buffer = '';
    return {stream: {write: chunk => { buffer += String(chunk); }}, output: () => buffer};
}

describe('parseReproduceArgs', () => {
    const fixedNow = new Date('2027-01-02T07:00:00.000Z');
    const ctx      = {cwd: '/tmp/bench-cwd-nonexistent', homeDir: '/Users/reviewer', now: fixedNow};

    it('normalizes harness aliases, task aliases, required --model, and fresh timestamped default --out-dir', () => {
        const claude = parseReproduceArgs(['--harness', 'claude', '--task', 'build', '--model', 'claude-opus-5-5'], ctx);
        assert.deepEqual(
            {h: claude.harness, k: claude.apiKeyEnv, t: claude.task, a: claude.arm, r: claude.runs, m: claude.model, i: claude.image, d: claude.dryRun},
            {h: 'claude-code', k: 'ANTHROPIC_API_KEY', t: 'grid-100k-multi-window', a: 'all', r: 1, m: 'claude-opus-5-5', i: DEFAULT_IMAGE, d: false}
        );
        assert.equal(claude.outDir, path.resolve(ctx.cwd, buildDefaultOutDir('grid-100k-multi-window', fixedNow)));
        assert.equal(claude.outDir.includes('agent-benchmarks/results'), false);

        const full = parseReproduceArgs(
            ['--harness', 'claude-code', '--task', 'grid-100k-multi-window', '--arm', 'arm-c-neo-kb-neural-link', '--model', 'claude-opus-5-5', '--runs', '3', '--out-dir', './custom', '--image', 'custom:tag', '--post-exit-verify'],
            ctx
        );
        assert.equal(full.arm, 'arm-c-neo-kb-neural-link');
        assert.equal(full.model, 'claude-opus-5-5');
        assert.equal(full.runs, 3);
        assert.equal(full.outDir, path.resolve(ctx.cwd, 'custom'));
        assert.equal(full.image, 'custom:tag');
        assert.equal(full.postExitVerify, true);

        const codex = parseReproduceArgs(['--harness', 'codex', '--task', 'operate', '--model', 'gpt-5.4', '--arm', 'operate-neo-dom', '--print-command'], ctx);
        assert.equal(codex.apiKeyEnv, 'OPENAI_API_KEY');
        assert.equal(codex.task, 'operate-interactive-benchmark');
        assert.equal(codex.dryRun, true);

        const gemini = parseReproduceArgs(['--harness', 'gemini', '--task', 'memory-core-recall', '--model', 'gemini-3.1-pro-preview', '--dry-run'], ctx);
        assert.equal(gemini.apiKeyEnv, 'GEMINI_API_KEY');
        assert.equal(gemini.task, 'memory-core-recall');
        assert.equal(gemini.dryRun, true);
    });

    it('returns help=true for --help and -h without requiring other options', () => {
        assert.deepEqual(parseReproduceArgs(['--help'], ctx), {help: true});
        assert.deepEqual(parseReproduceArgs(['-h'], ctx), {help: true});
    });

    it('rejects missing/invalid flags, missing --model, removed --build/--no-build, and root/home --out-dir', () => {
        const badCases = [
            [['--task', 'build', '--model', 'm'],                                     /Missing required option: --harness/],
            [['--harness', 'cursor', '--task', 'build', '--model', 'm'],              /Invalid --harness/],
            [['--harness', 'claude', '--model', 'm'],                                 /Missing required option: --task/],
            [['--harness', 'claude', '--task', 'build'],                              /Missing required option: --model/],
            [['--harness', 'claude', '--task', 'build', '--model', ''],               /Missing required option: --model/],
            [['--harness', 'claude', '--task', 'build', '--model', 'm', '--arm', ''], /Invalid --arm/],
            [['--harness', 'claude', '--task', 'build', '--model', 'm', '--runs', '0'], /Invalid --runs/],
            [['--harness', 'claude', '--task', 'build', '--model', 'm', '--runs=-2'], /Invalid --runs/],
            [['--harness', 'claude', '--task', 'build', '--model', 'm', '--runs', '1.5'], /Invalid --runs/],
            [['--harness', 'claude', '--task', 'build', '--model', 'm', '--timeout-ms', '0'], /Invalid --timeout-ms/],
            [['--harness', 'claude', '--task', 'build', '--model', 'm', '--image', 'bad image'], /Invalid --image/],
            [['--harness', 'claude', '--task', 'build', '--model', 'm', '--build'],   /Unknown option/],
            [['--harness', 'claude', '--task', 'build', '--model', 'm', '--no-build'], /Unknown option/],
            [['--harness', 'claude', '--task', 'build', '--model', 'm', '--out-dir', ''], /Invalid --out-dir/],
            [['--harness', 'claude', '--task', 'build', '--model', 'm', '--out-dir', '/'], /Refusing to mount host root or home directory/],
            [['--harness', 'claude', '--task', 'build', '--model', 'm', '--out-dir', ctx.homeDir], /Refusing to mount host root or home directory/],
            [['--harness', 'claude', '--task', 'build', '--model', 'm', 'extra-pos'], /Unexpected positional argument/]
        ];
        for (const [args, pattern] of badCases) {
            assert.throws(() => parseReproduceArgs(args, ctx), pattern, `expected ${pattern} for ${JSON.stringify(args)}`);
        }
    });

    it('RA-2 regression: rejects existing non-empty --out-dir (published results, prior runs, or ~/.claude-like dirs) and accepts an empty dir', () => {
        const tmpRoot  = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-ra2-')),
              nonEmpty = path.join(tmpRoot, 'existing-results'),
              emptyDir = path.join(tmpRoot, 'empty-dir'),
              fakeFile = path.join(tmpRoot, 'not-a-dir');
        try {
            fs.mkdirSync(nonEmpty);
            fs.writeFileSync(path.join(nonEmpty, 'summary.json'), '{}');
            fs.mkdirSync(emptyDir);
            fs.writeFileSync(fakeFile, 'x');

            assert.throws(
                () => parseReproduceArgs(['--harness', 'claude', '--task', 'build', '--model', 'claude-opus-5-5', '--out-dir', nonEmpty], ctx),
                /Refusing non-empty --out-dir/
            );
            assert.throws(
                () => parseReproduceArgs(['--harness', 'claude', '--task', 'build', '--model', 'claude-opus-5-5', '--out-dir', fakeFile], ctx),
                /not a directory/
            );
            const ok = parseReproduceArgs(['--harness', 'claude', '--task', 'build', '--model', 'claude-opus-5-5', '--out-dir', emptyDir], ctx);
            assert.equal(ok.outDir, emptyDir);
        } finally {
            fs.rmSync(tmpRoot, {recursive: true, force: true});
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
            const config     = parseReproduceArgs(['--harness', harness, '--task', 'build', '--model', 'test-model', '--arm', 'all', '--runs', '3', '--out-dir', '/tmp/repro-out-fresh'], {cwd: '/tmp', homeDir: '/Users/reviewer'}),
                  args       = buildDockerArgs(config),
                  envFlags   = args.reduce((acc, arg, i) => (arg === '-e' || arg === '--env' ? [...acc, args[i + 1]] : acc), []),
                  mountFlags = args.reduce((acc, arg, i) => (arg === '-v' || arg === '--volume' || arg === '--mount' ? [...acc, args[i + 1]] : acc), []);

            assert.equal(args[0], 'run');
            assert.ok(args.includes('--rm'));
            assert.deepEqual(envFlags, [expectedKey]);
            assert.equal(args.some(arg => arg.startsWith('-e=') || arg.startsWith('--env=')), false);
            assert.deepEqual(mountFlags, [`${path.resolve('/tmp', '/tmp/repro-out-fresh')}:/out`]);
            for (const forbidden of ['/Users/reviewer', '.claude', '.codex', '.gemini', 'HOME']) {
                assert.equal(args.some(arg => arg.includes(forbidden)), false, `unexpected ${forbidden}`);
            }
            assert.deepEqual(args.slice(args.indexOf(DEFAULT_IMAGE) + 1), [
                'node', 'agent-benchmarks/docker/container-run.mjs',
                '--harness', runnerHarness, '--task', 'grid-100k-multi-window', '--run-all', '--model', 'test-model', '--runs', '3', '--out-dir', '/out'
            ]);
        }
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

    it('handles --dry-run and --print-command by printing both docker build and run with zero side effects or secret leakage', async () => {
        for (const flag of ['--dry-run', '--print-command']) {
            const {spawn, calls} = createMockSpawn(), sink = createMemoryStdout();
            let ensured = false;
            const res   = await runReproduce(
                [flag, '--harness', 'claude', '--task', 'build', '--model', 'claude-opus-5-5', '--runs', '3', '--out-dir', '/tmp/dry-fresh'],
                {env: allThreeKeys, cwd: '/tmp', homeDir: '/Users/reviewer', spawn, ensureDir: async () => { ensured = true; }, stdout: sink.stream}
            );
            assert.equal(res.exitCode, 0);
            assert.equal(res.dryRun, true);
            assert.equal(calls.length, 0);
            assert.equal(ensured, false);
            const lines = sink.output().trim().split('\n');
            assert.equal(lines.length, 2);
            assert.match(lines[0], /^docker build -f /);
            assert.match(lines[1], /^docker run --rm .* -e ANTHROPIC_API_KEY -v .*\/tmp\/dry-fresh:\/out /);
            for (const secret of [allThreeKeys.ANTHROPIC_API_KEY, allThreeKeys.OPENAI_API_KEY, allThreeKeys.GEMINI_API_KEY]) {
                assert.equal(sink.output().includes(secret), false);
            }
        }
    });

    it('always runs docker build (with zero secrets) then docker run (with only selected provider key) and propagates exit codes', async () => {
        for (const [harness, keep, drop] of [
            ['claude', 'ANTHROPIC_API_KEY', ['OPENAI_API_KEY', 'GEMINI_API_KEY']],
            ['codex',  'OPENAI_API_KEY',    ['ANTHROPIC_API_KEY', 'GEMINI_API_KEY']],
            ['gemini', 'GEMINI_API_KEY',    ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY']]
        ]) {
            const {spawn, calls} = createMockSpawn([{code: 0}, {code: 42}]), ensuredDirs = [];
            const res = await runReproduce(
                ['--harness', harness, '--task', 'build', '--model', 'test-model', '--out-dir', '/tmp/iso-fresh'],
                {env: allThreeKeys, cwd: '/tmp', homeDir: '/Users/reviewer', spawn, ensureDir: async d => { ensuredDirs.push(d); }}
            );
            assert.equal(res.exitCode, 42);
            assert.deepEqual(ensuredDirs, [path.resolve('/tmp', '/tmp/iso-fresh')]);
            assert.equal(calls.length, 2);
            assert.deepEqual(calls[0].args, buildDockerBuildArgs({image: DEFAULT_IMAGE, repoRoot}));
            assert.equal(calls[0].options.env.ANTHROPIC_API_KEY, undefined);
            assert.equal(calls[0].options.env.OPENAI_API_KEY, undefined);
            assert.equal(calls[0].options.env.GEMINI_API_KEY, undefined);
            assert.equal(calls[1].options.env[keep], allThreeKeys[keep]);
            for (const other of drop) assert.equal(calls[1].options.env[other], undefined);
            for (const secret of [allThreeKeys.ANTHROPIC_API_KEY, allThreeKeys.OPENAI_API_KEY, allThreeKeys.GEMINI_API_KEY]) {
                assert.equal(calls[1].args.some(arg => arg.includes(secret)), false);
            }
        }

        const buildFail = createMockSpawn([{code: 2}]);
        const failRes   = await runReproduce(['--harness', 'codex', '--task', 'operate', '--model', 'gpt-5.4', '--out-dir', '/tmp/f-fresh'], {env: allThreeKeys, cwd: '/tmp', homeDir: '/Users/reviewer', spawn: buildFail.spawn, ensureDir: async () => {}});
        assert.equal(failRes.exitCode, 2);
        assert.equal(buildFail.calls.length, 1);

        const sigMock = createMockSpawn([{code: 0}, {code: null, signal: 'SIGTERM'}]);
        const sigRes  = await runReproduce(['--harness', 'gemini', '--task', 'build', '--model', 'gemini-3.1-pro-preview', '--out-dir', '/tmp/s-fresh'], {env: allThreeKeys, cwd: '/tmp', homeDir: '/Users/reviewer', spawn: sigMock.spawn, ensureDir: async () => {}});
        assert.equal(sigRes.exitCode, 128 + (os.constants.signals.SIGTERM || 1));
    });
});

describe('RA-1 & RA-3 regressions + runner validation + Dockerfile audit', () => {
    it('RA-1 regression: runs from a fresh folder with zero node_modules anywhere in its ancestor chain', () => {
        const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-ra1-no-nm-')),
              scripts  = path.join(isolated, 'scripts'),
              shCopy   = path.join(scripts, 'reproduce-agent-benchmark.sh'),
              mjsCopy  = path.join(scripts, 'reproduce-agent-benchmark.mjs');
        try {
            fs.mkdirSync(scripts);
            fs.copyFileSync(shWrapperPath, shCopy);
            fs.copyFileSync(mjsWrapperPath, mjsCopy);
            fs.chmodSync(shCopy, 0o755);

            const helpOut = execFileSync(shCopy, ['--help'], {cwd: isolated, encoding: 'utf8'});
            assert.match(helpOut, /Usage: node scripts\/reproduce-agent-benchmark\.mjs/);
            const dryOut = execFileSync(shCopy, ['--dry-run', '--harness', 'claude', '--task', 'build', '--model', 'claude-opus-5-5', '--runs', '3'], {cwd: isolated, encoding: 'utf8'});
            assert.match(dryOut, /docker build -f /);
            assert.match(dryOut, /--model claude-opus-5-5 --runs 3/);
        } finally {
            fs.rmSync(isolated, {recursive: true, force: true});
        }
    });

    it('RA-1 runner check: runAgentBenchmark.mjs refuses an unknown --task or mismatched --task/--run-arm immediately', () => {
        assert.throws(
            () => execFileSync(process.execPath, [runnerPath, '--task', 'no-such-task', '--run-all'], {cwd: repoRoot, encoding: 'utf8', stdio: 'pipe'}),
            err => err.status !== 0 && /--task takes one of/.test(err.stderr)
        );
        assert.throws(
            () => execFileSync(process.execPath, [runnerPath, '--task', 'operate-interactive-benchmark', '--run-arm', 'arm-a-react-ag-grid-mcp'], {cwd: repoRoot, encoding: 'utf8', stdio: 'pipe'}),
            err => err.status !== 0 && /belongs to task 'grid-100k-multi-window'/.test(err.stderr)
        );
    });

    it('RA-3 regression: container-run.mjs fails fast with actionable instructions on a non-writable /out before spawning any agent', async () => {
        const tmpRoot  = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-ra3-ro-')),
              roOutDir = path.join(tmpRoot, 'readonly-out');
        fs.mkdirSync(roOutDir, {mode: 0o555});
        const {spawn, calls} = createMockSpawn([{code: 0}]);

        try {
            await assert.rejects(
                () => runInContainer(['--harness', 'codex', '--task', 'grid-100k-multi-window', '--run-all', '--out-dir', roOutDir], {
                    spawn, env: {OPENAI_API_KEY: 'sk-test'}
                }),
                /not writable by container user uid=/
            );
            assert.equal(calls.length, 0, 'no codex login or runner process started before writability check');
        } finally {
            fs.chmodSync(roOutDir, 0o755);
            fs.rmSync(tmpRoot, {recursive: true, force: true});
        }
    });

    it('pins Playwright base image to package-lock.json, runs as non-root USER, and embeds zero secrets', () => {
        const dockerfile = fs.readFileSync(dockerfilePath, 'utf8'),
              lockfile   = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8')),
              lockedPw   = lockfile.packages?.['node_modules/@playwright/test']?.version,
              fromLines  = dockerfile.split('\n').map(l => l.trim()).filter(l => /^FROM\s+/i.test(l)),
              userLines  = dockerfile.split('\n').map(l => l.trim()).filter(l => /^USER\s+/i.test(l));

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
});
