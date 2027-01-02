import {spawn as nodeSpawn} from 'node:child_process';
import fs                     from 'fs-extra';
import os                     from 'node:os';
import path                   from 'node:path';
import {fileURLToPath}        from 'node:url';
import {parseArgs}            from 'node:util';
import {
    ARM_DECLARATIONS,
    BUILD_TASK,
    OPERATE_TASK,
    TASK_DECLARATIONS
} from '../agent-benchmarks/runner/runAgentBenchmark.mjs';

/**
 * @module scripts/reproduce-agent-benchmark
 * @summary Cross-platform one-command Docker wrapper for external coding-agent benchmark reproduction.
 * Launches an isolated non-root container (`agent-benchmarks/docker/Dockerfile`), forwards ONLY the
 * selected provider's API key env var by name (`-e <KEY>`), mounts ONLY `<resolved-out-dir>:/out`,
 * runs `runAgentBenchmark.mjs` + `generate-agent-benchmark-summary.mjs`, and propagates the exit code.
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

/** @summary Shorthand `--task` aliases mapped to canonical task IDs in `TASK_DECLARATIONS`. */
export const TASK_ALIASES = Object.freeze({build: BUILD_TASK, operate: OPERATE_TASK});

const HARNESS_ALIAS_MAP = new Map(
    Object.entries(HARNESS_CONFIG).flatMap(([canonical, cfg]) => cfg.aliases.map(alias => [alias, canonical]))
);
const PROVIDER_SECRET_ENV_VARS = Object.freeze(['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'CODEX_API_KEY']);
const POSITIVE_INT_RE          = /^[1-9]\d*$/;

/** @summary CLI usage help text printed on `--help` / `-h`. */
export const USAGE = [
    'Usage: node scripts/reproduce-agent-benchmark.mjs --harness <claude|codex|gemini> --task <build|operate|<task-id>> [options]',
    '',
    'Options:',
    '  --harness <name>      Required. claude (alias: claude-code), codex, or gemini',
    `  --task <id>           Required. build, operate, or canonical task ID (${Object.keys(TASK_DECLARATIONS).join(', ')})`,
    '  --arm <name|all>      Arm name or "all" for every arm of the task (default: all)',
    '  --model <id>          Optional model identifier forwarded to the harness CLI',
    '  --runs <n>            Positive integer repeated runs per arm (default: 1)',
    '  --out-dir <path>      Host output directory mounted to /out (default: ./agent-benchmarks/results)',
    `  --image <name>        Docker image tag (default: ${DEFAULT_IMAGE})`,
    '  --build / --no-build  Always rebuild or never build the Docker image (default: auto-build if missing)',
    '  --dry-run             Print exact docker command(s) without building, creating dirs, or running (--print-command)',
    '  --post-exit-verify    Enable uniform post-exit verification for build arms',
    '  --timeout-ms <ms>     Per-run agent timeout in milliseconds',
    '  -h, --help            Show this help message'
].join('\n');

/**
 * @summary Formats an executable and argv list into a copy-pasteable shell command line.
 * @param {String} bin
 * @param {String[]} args
 * @returns {String}
 */
export function formatShellCommand(bin, args) {
    return [bin, ...args]
        .map(arg => (/^[A-Za-z0-9_./:@=+-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`))
        .join(' ');
}

/**
 * @summary Parses and validates CLI arguments for containerized benchmark reproduction.
 * @param {String[]} [argv=process.argv.slice(2)]
 * @param {Object} [options={}]
 * @returns {Object}
 */
export function parseReproduceArgs(
    argv = process.argv.slice(2),
    {cwd = process.cwd(), homeDir = os.homedir(), taskDeclarations = TASK_DECLARATIONS, armDeclarations = ARM_DECLARATIONS} = {}
) {
    const {values, positionals} = parseArgs({
        args   : argv,
        strict : true,
        options: {
            harness           : {type: 'string'},
            task              : {type: 'string'},
            arm               : {type: 'string'},
            model             : {type: 'string'},
            runs              : {type: 'string'},
            'out-dir'         : {type: 'string'},
            image             : {type: 'string'},
            build             : {type: 'boolean', default: false},
            'no-build'        : {type: 'boolean', default: false},
            'dry-run'         : {type: 'boolean', default: false},
            'print-command'   : {type: 'boolean', default: false},
            'post-exit-verify': {type: 'boolean', default: false},
            'timeout-ms'      : {type: 'string'},
            help              : {type: 'boolean', short: 'h', default: false}
        },
        allowPositionals: true
    });

    if (values.help) return {help: true};
    if (positionals.length > 0) throw new Error(`Unexpected positional argument: ${positionals[0]}`);
    if (values.build && values['no-build']) throw new Error('Cannot specify both --build and --no-build');

    const rawHarness = values.harness?.trim().toLowerCase() ?? '';
    if (!rawHarness) throw new Error(`Missing required option: --harness (expected one of: ${[...HARNESS_ALIAS_MAP.keys()].join(', ')})`);
    const harness = HARNESS_ALIAS_MAP.get(rawHarness);
    if (!harness) throw new Error(`Invalid --harness "${values.harness}": expected one of ${[...HARNESS_ALIAS_MAP.keys()].join(', ')}`);

    const rawTask    = values.task?.trim() ?? '',
          knownTasks = Object.keys(taskDeclarations);
    if (!rawTask) throw new Error(`Missing required option: --task (expected build, operate, or canonical task ID: ${knownTasks.join(', ')})`);
    const task = Object.hasOwn(TASK_ALIASES, rawTask.toLowerCase()) ? TASK_ALIASES[rawTask.toLowerCase()] : rawTask;
    if (!Object.hasOwn(taskDeclarations, task)) throw new Error(`Invalid --task "${values.task}": expected build, operate, or one of ${knownTasks.join(', ')}`);

    const rawArm = values.arm === undefined ? 'all' : values.arm.trim();
    if (!rawArm) throw new Error('Invalid --arm: value cannot be empty');
    let arm = 'all';
    if (rawArm.toLowerCase() !== 'all') {
        const taskArms = Object.keys(armDeclarations).filter(name => armDeclarations[name].task === task);
        if (!Object.hasOwn(armDeclarations, rawArm) || armDeclarations[rawArm].task !== task) {
            throw new Error(`Invalid --arm "${rawArm}" for task "${task}": expected "all" or one of ${taskArms.join(', ')}`);
        }
        arm = rawArm;
    }

    const runs = values.runs === undefined ? 1 : (POSITIVE_INT_RE.test(values.runs.trim()) ? Number(values.runs.trim()) : null);
    if (runs === null) throw new Error(`Invalid --runs "${values.runs}": expected a positive integer`);

    const model = values.model === undefined ? null : values.model.trim();
    if (values.model !== undefined && !model) throw new Error('Invalid --model: value cannot be empty');

    const timeoutMs = values['timeout-ms'] === undefined
        ? null
        : (POSITIVE_INT_RE.test(values['timeout-ms'].trim()) ? Number(values['timeout-ms'].trim()) : NaN);
    if (Number.isNaN(timeoutMs)) throw new Error(`Invalid --timeout-ms "${values['timeout-ms']}": expected a positive integer`);

    const rawOutDir = values['out-dir'] === undefined ? 'agent-benchmarks/results' : values['out-dir'].trim();
    if (!rawOutDir) throw new Error('Invalid --out-dir: value cannot be empty');
    const outDir       = path.resolve(cwd, rawOutDir),
          resolvedHome = homeDir ? path.resolve(homeDir) : null;
    if (outDir === path.parse(outDir).root || (resolvedHome && outDir === resolvedHome)) {
        throw new Error(`Refusing to mount host root or home directory as --out-dir (${outDir}); pass a dedicated output subdirectory`);
    }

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
        buildMode     : values.build ? 'always' : (values['no-build'] ? 'never' : 'auto'),
        dryRun        : Boolean(values['dry-run'] || values['print-command']),
        postExitVerify: Boolean(values['post-exit-verify']),
        timeoutMs
    };
}

/**
 * @summary Builds the `docker build` argument list for the reproduction image.
 * @param {Object} [options={}]
 * @returns {String[]}
 */
export function buildDockerBuildArgs({image = DEFAULT_IMAGE, repoRoot = REPO_ROOT} = {}) {
    return ['build', '-f', path.join(repoRoot, DOCKERFILE_REL_PATH), '-t', image, repoRoot];
}

/**
 * @summary Builds the `docker run` argument list, forwarding ONLY `-e <KEY>` by name and `-v <outDir>:/out`.
 * @param {Object} config Parsed configuration from {@link parseReproduceArgs}
 * @returns {String[]}
 */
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
        '--runs', String(config.runs),
        '--out-dir', '/out',
        ...(config.model ? ['--model', config.model] : []),
        ...(config.postExitVerify ? ['--post-exit-verify'] : []),
        ...(config.timeoutMs ? ['--timeout-ms', String(config.timeoutMs)] : [])
    ];
}

/**
 * @summary Clones `hostEnv`, removes all provider secret env vars, and restores only `allowedKeyEnv` if given.
 * @param {Object} hostEnv
 * @param {String|null} [allowedKeyEnv=null]
 * @returns {Object}
 */
function buildSanitizedDockerEnv(hostEnv, allowedKeyEnv = null) {
    const sanitized = {...hostEnv};
    for (const key of PROVIDER_SECRET_ENV_VARS) delete sanitized[key];
    if (allowedKeyEnv && hostEnv[allowedKeyEnv] !== undefined) sanitized[allowedKeyEnv] = hostEnv[allowedKeyEnv];
    return sanitized;
}

/**
 * @summary Spawns `docker` via `spawnFn` and resolves with its POSIX integer exit code.
 * @param {Function} spawnFn
 * @param {String} dockerBin
 * @param {String[]} args
 * @param {Object} options
 * @returns {Promise<Number>}
 */
function execDocker(spawnFn, dockerBin, args, options) {
    return new Promise((resolve, reject) => {
        const child = spawnFn(dockerBin, args, options);
        child.once('error', reject);
        child.once('close', (code, signal) => resolve(signal ? 128 + (os.constants.signals[signal] || 1) : (code ?? 1)));
    });
}

/**
 * @summary Orchestrates argument validation, single-key isolation, image build handling, and container execution.
 * @param {String[]} [argv=process.argv.slice(2)]
 * @param {Object} [deps={}]
 * @returns {Promise<{exitCode: Number, help?: Boolean, dryRun?: Boolean, config?: Object, buildArgs?: String[]|null, dockerArgs?: String[]}>}
 */
export async function runReproduce(argv = process.argv.slice(2), deps = {}) {
    const {
        env = process.env, cwd = process.cwd(), homeDir = os.homedir(), repoRoot = REPO_ROOT,
        dockerBin = 'docker', spawn = nodeSpawn, ensureDir = fs.ensureDir, stdout = process.stdout
    } = deps;

    const config = parseReproduceArgs(argv, {cwd, homeDir});
    if (config.help) {
        stdout.write(`${USAGE}\n`);
        return {exitCode: 0, help: true};
    }

    const dockerBuildArgs = buildDockerBuildArgs({image: config.image, repoRoot}),
          dockerRunArgs   = buildDockerArgs(config);

    if (config.dryRun) {
        if (config.buildMode === 'always') stdout.write(`${formatShellCommand(dockerBin, dockerBuildArgs)}\n`);
        stdout.write(`${formatShellCommand(dockerBin, dockerRunArgs)}\n`);
        return {exitCode: 0, dryRun: true, config, buildArgs: config.buildMode === 'always' ? dockerBuildArgs : null, dockerArgs: dockerRunArgs};
    }

    const rawApiKey = env?.[config.apiKeyEnv];
    if (typeof rawApiKey !== 'string' || rawApiKey.trim().length === 0) {
        throw new Error(`Missing required environment variable ${config.apiKeyEnv} for harness "${config.harness}". Export ${config.apiKeyEnv} in your shell before running.`);
    }

    const buildEnv = buildSanitizedDockerEnv(env, null),
          runEnv   = buildSanitizedDockerEnv(env, config.apiKeyEnv);

    await ensureDir(config.outDir);

    let shouldBuild = config.buildMode === 'always';
    if (config.buildMode === 'auto') {
        shouldBuild = (await execDocker(spawn, dockerBin, ['image', 'inspect', config.image], {stdio: 'ignore', env: buildEnv})) !== 0;
    }

    if (shouldBuild) {
        const buildExit = await execDocker(spawn, dockerBin, dockerBuildArgs, {stdio: 'inherit', env: buildEnv});
        if (buildExit !== 0) return {exitCode: buildExit, dryRun: false, config, buildArgs: dockerBuildArgs, dockerArgs: dockerRunArgs};
    }

    const runExit = await execDocker(spawn, dockerBin, dockerRunArgs, {stdio: 'inherit', env: runEnv});
    return {exitCode: runExit, dryRun: false, config, buildArgs: shouldBuild ? dockerBuildArgs : null, dockerArgs: dockerRunArgs};
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
    runReproduce().then(result => process.exit(result.exitCode), err => {
        console.error(err instanceof Error ? err.message : String(err));
        process.exit(1);
    });
}
