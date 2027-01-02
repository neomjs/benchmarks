import {spawn as nodeSpawn} from 'node:child_process';
import fs                     from 'fs-extra';
import os                     from 'node:os';
import path                   from 'node:path';
import {fileURLToPath}        from 'node:url';

/**
 * @module agent-benchmarks/docker/container-run
 * @summary In-container coordinator invoked by `scripts/reproduce-agent-benchmark.mjs`.
 * Verifies `/out` is writable before any paid agent call, bootstraps ephemeral Codex API-key auth
 * in container-local `$HOME/.codex` when needed, runs `runAgentBenchmark.mjs`, writes
 * `<out-dir>/summary.json`, cleans up auth, and propagates the exit code.
 */

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT  = path.resolve(path.dirname(__filename), '../..');
const RUNNER     = path.join(REPO_ROOT, 'agent-benchmarks/runner/runAgentBenchmark.mjs');
const SUMMARIZER = path.join(REPO_ROOT, 'scripts/generate-agent-benchmark-summary.mjs');

const toExitCode = (code, signal) => signal ? 128 + (os.constants.signals[signal] || 1) : (code ?? 1);

function spawnInherited(spawnFn, bin, args) {
    return new Promise((resolve, reject) => {
        const child = spawnFn(bin, args, {cwd: REPO_ROOT, stdio: 'inherit'});
        child.once('error', reject);
        child.once('close', (code, signal) => resolve(toExitCode(code, signal)));
    });
}

function readFlagValue(args, flag) {
    for (let i = 0; i < args.length; i++) {
        if (args[i] === flag && i + 1 < args.length) return args[i + 1];
        if (args[i].startsWith(`${flag}=`)) return args[i].slice(flag.length + 1);
    }
    return null;
}

/**
 * @summary Probes `outDir` writability before any agent runs so permission mismatches fail before spending tokens.
 * @param {String} outDir
 * @returns {Promise<void>}
 */
export async function assertOutDirWritable(outDir) {
    const probe = path.join(outDir, `.write-probe-${process.pid}-${Date.now()}`);
    try {
        await fs.writeFile(probe, '', 'utf8');
        await fs.unlink(probe);
    } catch (error) {
        const uid = typeof process.getuid === 'function' ? process.getuid() : 'unknown';
        throw new Error(
            `Output directory ${outDir} is not writable by container user uid=${uid} (${error.code || error.message}). ` +
            'Make the host --out-dir writable by UID 1000 before starting a run (for example: chmod a+rwx <out-dir> or chown 1000:1000 <out-dir>).'
        );
    }
}

async function initEphemeralCodexAuth(spawnFn, apiKey) {
    const authPath = path.join(os.homedir(), '.codex', 'auth.json');
    await new Promise((resolve, reject) => {
        const child = spawnFn('codex', ['login', '--with-api-key'], {cwd: REPO_ROOT, stdio: ['pipe', 'ignore', 'pipe']});
        let stderr  = '';
        child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString('utf8')).slice(-4096); });
        child.once('error', reject);
        child.once('close', (code, signal) => (code === 0 && !signal)
            ? resolve()
            : reject(new Error(`codex login --with-api-key failed (code=${code}, signal=${signal})${stderr ? `: ${stderr.trim()}` : ''}`)));
        child.stdin.end(`${apiKey}\n`);
    });
    return authPath;
}

/**
 * @summary Verifies output writability, runs the benchmark runner, writes `<out-dir>/summary.json`, and returns its exit code.
 * @param {String[]} [argv=process.argv.slice(2)]
 * @param {Object}   [deps={}]
 * @returns {Promise<Number>}
 */
export async function runInContainer(argv = process.argv.slice(2), deps = {}) {
    if (argv.includes('--help') || argv.includes('-h')) {
        console.log('Usage: node agent-benchmarks/docker/container-run.mjs <runAgentBenchmark.mjs args>');
        return 0;
    }

    const {spawn = nodeSpawn, env = process.env} = deps,
          harness = readFlagValue(argv, '--harness'),
          outDir  = path.resolve(REPO_ROOT, readFlagValue(argv, '--out-dir') || '/out');

    await assertOutDirWritable(outDir);

    let authPath = null;

    try {
        if (harness === 'codex' && env.OPENAI_API_KEY) {
            authPath = await initEphemeralCodexAuth(spawn, env.OPENAI_API_KEY);
        }

        const runnerExit = await spawnInherited(spawn, process.execPath, [RUNNER, ...argv]);
        if (await fs.pathExists(outDir)) {
            const summaryExit = await spawnInherited(spawn, process.execPath, [SUMMARIZER, outDir, '--json', path.join(outDir, 'summary.json')]);
            if (runnerExit === 0 && summaryExit !== 0) return summaryExit;
        }
        return runnerExit;
    } finally {
        if (authPath) await fs.remove(authPath).catch(() => {});
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
    runInContainer().then(code => process.exit(code), err => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
    });
}
