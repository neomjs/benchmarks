import {spawn as nodeSpawn} from 'node:child_process';
import fs                     from 'node:fs';
import os                     from 'node:os';
import path                   from 'node:path';
import {fileURLToPath}        from 'node:url';
import {parseArgs}            from 'node:util';

/**
 * @module scripts/reproduce-agent-benchmark
 * @summary Zero-dependency one-command Docker wrapper for external coding-agent benchmark reproduction.
 * Uses only Node built-in modules so it runs on a fresh clone without `npm ci`, builds the repo's
 * non-root Docker image (`agent-benchmarks/docker/Dockerfile`), forwards ONLY the selected provider's
 * API key env var by name (`-e <KEY>`), and mounts ONLY a new or empty host output directory to `/out`.
 */

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT  = path.resolve(path.dirname(__filename), '..');

/** @summary Default Docker image tag when `--image` is omitted. */
export const DEFAULT_IMAGE = 'neo-agent-benchmarks:local';

/** @summary Relative path from repository root to the reproduction Dockerfile. */
export const DOCKERFILE_REL_PATH = 'agent-benchmarks/docker/Dockerfile';

/** @summary Supported coding-agent harnesses, accepted CLI aliases, and their provider API key env var. */
export const HARNESS_CONFIG = Object.freeze({
    'claude-code': Object.freeze({apiKeyEnv: 'ANTHROPIC_API_KEY', aliases: Object.freeze(['claude', 'claude-code'])}),
    codex        : Object.freeze({apiKeyEnv: 'OPENAI_API_KEY',    aliases: Object.freeze(['codex'])}),
    gemini       : Object.freeze({apiKeyEnv: 'GEMINI_API_KEY',    aliases: Object.freeze(['gemini'])})
});

/** @summary Shorthand `--task` aliases expanded before forwarding to `runAgentBenchmark.mjs`. */
export const TASK_ALIASES = Object.freeze({
    build  : 'grid-100k-multi-window',
    operate: 'operate-interactive-benchmark'
});

const HARNESS_ALIAS_MAP = new Map(
    Object.entries(HARNESS_CONFIG).flatMap(([canonical, cfg]) => cfg.aliases.map(alias => [alias, canonical]))
);
const PROVIDER_SECRET_ENV_VARS = Object.freeze(['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'CODEX_API_KEY']);
const POSITIVE_INT_RE          = /^[1-9]\d*$/;

/** @summary CLI usage help text printed on `--help` / `-h`. */
export const USAGE = [
    'Usage: node scripts/reproduce-agent-benchmark.mjs --harness <claude|codex|gemini> --task <build|operate|<task-id>> --model <id> [options]',
    '',
    'Options:',
    '  --harness <name>      Required. claude (alias: claude-code), codex, or gemini',
    '  --task <id>           Required. build, operate, or canonical task ID',
    '  --model <id>          Required. Model identifier forwarded to the harness CLI',
    '  --arm <name|all>      Arm name or "all" for every arm of the task (default: all)',
    '  --runs <n>            Positive integer repeated runs per arm (default: 1)',
    '  --out-dir <path>      New or empty host output directory mounted to /out (default: ./repro-results/<task>-<timestamp>)',
    `  --image <name>        Docker image tag (default: ${DEFAULT_IMAGE})`,
    '  --dry-run             Print exact docker build + run commands without running (--print-command)',
    '  --post-exit-verify    Enable uniform post-exit verification for build arms',
    '  --timeout-ms <ms>     Per-run agent timeout in milliseconds',
    '  -h, --help            Show this help message'
].join('\n');

/** @summary Formats an executable and argv list into a copy-pasteable shell command line. */
export function formatShellCommand(bin, args) {
    return [bin, ...args]
        .map(arg => (/^[A-Za-z0-9_./:@=+-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`))
        .join(' ');
}

/** @summary Builds a fresh timestamped default output path under `repro-results/`. */
export function buildDefaultOutDir(task, now = new Date()) {
    const slug  = String(task).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'benchmark',
          stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    return path.join('repro-results', `${slug}-${stamp}`);
}

/** @summary Verifies that `outDir` is neither root/`$HOME` nor an existing file or non-empty directory. */
function assertSafeEmptyOutDir(outDir, homeDir) {
    const resolvedHome = homeDir ? path.resolve(homeDir) : null;
    if (outDir === path.parse(outDir).root || (resolvedHome && outDir === resolvedHome)) {
        throw new Error(`Refusing to mount host root or home directory as --out-dir (${outDir}); pass a new or empty output directory`);
    }
    if (fs.existsSync(outDir)) {
        if (!fs.statSync(outDir).isDirectory()) {
            throw new Error(`Invalid --out-dir (${outDir}): path exists and is not a directory`);
        }
        if (fs.readdirSync(outDir).length > 0) {
            throw new Error(`Refusing non-empty --out-dir (${outDir}); pass a new or empty directory so existing or host files are never mounted or overwritten`);
        }
    }
}

/** @summary Parses and validates CLI arguments for containerized benchmark reproduction. */
export function parseReproduceArgs(
    argv = process.argv.slice(2),
    {cwd = process.cwd(), homeDir = os.homedir(), now = new Date()} = {}
) {
    const {values, positionals} = parseArgs({
        args            : argv,
        strict          : true,
        allowPositionals: true,
        options         : {
            harness           : {type: 'string'},
            task              : {type: 'string'},
            model             : {type: 'string'},
            arm               : {type: 'string'},
            runs              : {type: 'string'},
            'out-dir'         : {type: 'string'},
            image             : {type: 'string'},
            'dry-run'         : {type: 'boolean', default: false},
            'print-command'   : {type: 'boolean', default: false},
            'post-exit-verify': {type: 'boolean', default: false},
            'timeout-ms'      : {type: 'string'},
            help              : {type: 'boolean', short: 'h', default: false}
        }
    });

    if (values.help) return {help: true};
    if (positionals.length > 0) throw new Error(`Unexpected positional argument: ${positionals[0]}`);

    const rawHarness = values.harness?.trim().toLowerCase() ?? '';
    if (!rawHarness) throw new Error(`Missing required option: --harness (expected one of: ${[...HARNESS_ALIAS_MAP.keys()].join(', ')})`);
    const harness = HARNESS_ALIAS_MAP.get(rawHarness);
    if (!harness) throw new Error(`Invalid --harness "${values.harness}": expected one of ${[...HARNESS_ALIAS_MAP.keys()].join(', ')}`);

    const rawTask = values.task?.trim() ?? '';
    if (!rawTask) throw new Error('Missing required option: --task (expected build, operate, or canonical task ID)');
    const task = Object.hasOwn(TASK_ALIASES, rawTask.toLowerCase()) ? TASK_ALIASES[rawTask.toLowerCase()] : rawTask;

    const model = values.model?.trim() ?? '';
    if (!model) throw new Error('Missing required option: --model (pass an explicit model ID, e.g. --model claude-opus-5-5)');

    const rawArm = values.arm === undefined ? 'all' : values.arm.trim();
    if (!rawArm) throw new Error('Invalid --arm: value cannot be empty');
    const arm = rawArm.toLowerCase() === 'all' ? 'all' : rawArm;

    const runs = values.runs === undefined ? 1 : (POSITIVE_INT_RE.test(values.runs.trim()) ? Number(values.runs.trim()) : null);
    if (runs === null) throw new Error(`Invalid --runs "${values.runs}": expected a positive integer`);

    const timeoutMs = values['timeout-ms'] === undefined
        ? null
        : (POSITIVE_INT_RE.test(values['timeout-ms'].trim()) ? Number(values['timeout-ms'].trim()) : NaN);
    if (Number.isNaN(timeoutMs)) throw new Error(`Invalid --timeout-ms "${values['timeout-ms']}": expected a positive integer`);

    const rawOutDir = values['out-dir'] === undefined ? buildDefaultOutDir(task, now) : values['out-dir'].trim();
    if (!rawOutDir) throw new Error('Invalid --out-dir: value cannot be empty');
    const outDir = path.resolve(cwd, rawOutDir);
    assertSafeEmptyOutDir(outDir, homeDir);

    const image = values.image === undefined ? DEFAULT_IMAGE : values.image.trim();
    if (!image || /\s/.test(image)) throw new Error(`Invalid --image "${values.image ?? ''}": expected a non-empty tag without whitespace`);

    return {
        help          : false,
        harness,
        apiKeyEnv     : HARNESS_CONFIG[harness].apiKeyEnv,
        task,
        arm,
        model,
        runs,
        outDir,
        image,
        dryRun        : Boolean(values['dry-run'] || values['print-command']),
        postExitVerify: Boolean(values['post-exit-verify']),
        timeoutMs
    };
}

/** @summary Builds the `docker build` argument list for the reproduction image. */
export function buildDockerBuildArgs({image = DEFAULT_IMAGE, repoRoot = REPO_ROOT} = {}) {
    return ['build', '-f', path.join(repoRoot, DOCKERFILE_REL_PATH), '-t', image, repoRoot];
}

/** @summary Builds the `docker run` argument list, forwarding ONLY `-e <KEY>` by name and `-v <outDir>:/out`. */
export function buildDockerArgs(config) {
    return [
        'run', '--rm', '--init', '--shm-size=1g',
        '-e', config.apiKeyEnv,
        '-v', `${config.outDir}:/out`,
        config.image,
        'node', 'agent-benchmarks/docker/container-run.mjs',
        '--harness', config.harness,
        '--task', config.task,
        ...(config.arm === 'all' ? ['--run-all'] : ['--run-arm', config.arm]),
        '--model', config.model,
        '--runs', String(config.runs),
        '--out-dir', '/out',
        ...(config.postExitVerify ? ['--post-exit-verify'] : []),
        ...(config.timeoutMs ? ['--timeout-ms', String(config.timeoutMs)] : [])
    ];
}

function buildSanitizedDockerEnv(hostEnv, allowedKeyEnv = null) {
    const sanitized = {...hostEnv};
    for (const key of PROVIDER_SECRET_ENV_VARS) delete sanitized[key];
    if (allowedKeyEnv && hostEnv[allowedKeyEnv] !== undefined) sanitized[allowedKeyEnv] = hostEnv[allowedKeyEnv];
    return sanitized;
}

function execDocker(spawnFn, dockerBin, args, options) {
    return new Promise((resolve, reject) => {
        const child = spawnFn(dockerBin, args, options);
        child.once('error', reject);
        child.once('close', (code, signal) => resolve(signal ? 128 + (os.constants.signals[signal] || 1) : (code ?? 1)));
    });
}

/** @summary Orchestrates argument validation, single-key isolation, Docker image build, and container execution. */
export async function runReproduce(argv = process.argv.slice(2), deps = {}) {
    const {
        env = process.env, cwd = process.cwd(), homeDir = os.homedir(), repoRoot = REPO_ROOT, now = new Date(),
        dockerBin = 'docker', spawn = nodeSpawn, ensureDir = dir => fs.mkdirSync(dir, {recursive: true}), stdout = process.stdout
    } = deps;

    const config = parseReproduceArgs(argv, {cwd, homeDir, now});
    if (config.help) {
        stdout.write(`${USAGE}\n`);
        return {exitCode: 0, help: true};
    }

    const dockerBuildArgs = buildDockerBuildArgs({image: config.image, repoRoot}),
          dockerRunArgs   = buildDockerArgs(config);

    if (config.dryRun) {
        stdout.write(`${formatShellCommand(dockerBin, dockerBuildArgs)}\n`);
        stdout.write(`${formatShellCommand(dockerBin, dockerRunArgs)}\n`);
        return {exitCode: 0, dryRun: true, config, buildArgs: dockerBuildArgs, dockerArgs: dockerRunArgs};
    }

    const rawApiKey = env?.[config.apiKeyEnv];
    if (typeof rawApiKey !== 'string' || rawApiKey.trim().length === 0) {
        throw new Error(`Missing required environment variable ${config.apiKeyEnv} for harness "${config.harness}". Export ${config.apiKeyEnv} in your shell before running.`);
    }

    await ensureDir(config.outDir);

    const buildExit = await execDocker(spawn, dockerBin, dockerBuildArgs, {stdio: 'inherit', env: buildSanitizedDockerEnv(env, null)});
    if (buildExit !== 0) return {exitCode: buildExit, dryRun: false, config, buildArgs: dockerBuildArgs, dockerArgs: dockerRunArgs};

    const runExit = await execDocker(spawn, dockerBin, dockerRunArgs, {stdio: 'inherit', env: buildSanitizedDockerEnv(env, config.apiKeyEnv)});
    return {exitCode: runExit, dryRun: false, config, buildArgs: dockerBuildArgs, dockerArgs: dockerRunArgs};
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename)) {
    runReproduce().then(result => process.exit(result.exitCode), err => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
    });
}
