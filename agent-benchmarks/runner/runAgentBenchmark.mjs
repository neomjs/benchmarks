import {execFile, spawn}              from 'node:child_process';
import fs                             from 'fs-extra';
import net                            from 'node:net';
import os                             from 'node:os';
import path                           from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {promisify}                    from 'node:util';
import {
    APPS,
    launchBrowser,
    openAppPage,
    prepareApp,
    stageApp,
    startServer,
    stopServer
} from '../tasks/operate-interactive-benchmark/apps.mjs';
import {FIXED_TARGETS_QUERY} from '../tasks/operate-interactive-benchmark/operations.mjs';
import {seedMemoryCoreWorkspace} from '../tasks/memory-core/seeder.mjs';
import {gradeMemoryCoreRun}      from '../tasks/memory-core/grader.mjs';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);
const ROOT_DIR   = path.resolve(__dirname, '../..');

/**
 * @summary The task of the three build arms, as named in their run manifests; also the task a comparison report names
 * when none of its arms says otherwise.
 * @type {String}
 */
export const BUILD_TASK = 'grid-100k-multi-window';

/**
 * @summary The task of the four operate arms: they operate an app the runner has open, instead of building one.
 * @type {String}
 */
export const OPERATE_TASK = 'operate-interactive-benchmark';

/**
 * @summary Task family shared by the three Memory Core arms (`nothing`, `workspace-markdown`, and versioned `neo-memory-core`).
 * Additional tasks (`t02`..`t20`) join this family in {@link TASK_DECLARATIONS} without duplicating arm folders.
 * @type {String}
 */
export const MEMORY_CORE_TASK_FAMILY = 'memory-core';

/**
 * @summary Default Memory Core benchmark task (Task 1: ADR 0050 D8 author vs visitor AI grant boundary).
 * @type {String}
 */
export const MEMORY_CORE_TASK = 'memory-core-t01-adr0050-d8';

/**
 * @summary Deep-freezes a plain declaration tree, so the arm and task tables stay constant at runtime.
 * @param {*} value
 * @returns {*} The same value, frozen
 */
function deepFreeze(value) {
    if (value && typeof value === 'object') {
        Object.values(value).forEach(child => deepFreeze(child));
        Object.freeze(value);
    }
    return value;
}

/**
 * @summary One benchmark task. The paths are relative to the repository root. A task is judged one way: its `verifySpec`
 * is a suite the agent runs against its own build, its `checker` is read by the runner from the page the agent operated,
 * or its `grader` grades a Memory Core run across four stages and independent workspace assertions.
 * @typedef {Object} TaskDeclaration
 * @property {String} [family] Optional task family shared by reusable arms (e.g. `'memory-core'`)
 * @property {String} promptPath The specification source path in the repository
 * @property {String} [stagedPromptPath] Optional neutral agent-facing path inside `stageRoot` where `promptPath` is copied so task slugs never leak citation answers
 * @property {String} agentPrompt The prompt the agent receives; `{promptPath}` is the specification, relative to the arm folder
 * @property {String} [verifySpec] The Playwright acceptance suite `--verify-arm` runs
 * @property {String} [checker] The module whose `checkOperateEndState({page, stack})` scores the run, and whose `readGridState`
 *   tells that the grid is up; the runner scores such a task itself, once the agent has stopped
 * @property {String} [grader] The module whose `gradeMemoryCoreRun(...)` scores a Memory Core run after the agent exits
 * @property {String} [seeder] The module whose `seedMemoryCoreWorkspace(...)` seeds prior decision content for a Memory Core run
 */

/**
 * @summary The benchmark tasks, one declaration each; every task-specific path the runner uses derives from this table.
 * @type {Readonly<Object<String, TaskDeclaration>>}
 */
export const TASK_DECLARATIONS = deepFreeze({
    [BUILD_TASK]: {
        promptPath : 'agent-benchmarks/tasks/grid-100k-multi-window/PROMPT.md',
        agentPrompt: 'Read AGENTS.md and {promptPath} first, then implement all requirements in this workspace, start the dev server in the background, verify in the running app, and run the benchmark verification command from AGENTS.md until all assertions pass (exit code 0).',
        verifySpec : 'agent-benchmarks/tasks/grid-100k-multi-window/verify.spec.mjs'
    },
    [OPERATE_TASK]: {
        promptPath : 'agent-benchmarks/tasks/operate-interactive-benchmark/PROMPT.md',
        agentPrompt: 'Read AGENTS.md and {promptPath} first, then operate the app as it says. The app is already open in the browser your tools reach: do not start servers, browsers or scripts, and do not open or reload pages.',
        checker    : 'agent-benchmarks/tasks/operate-interactive-benchmark/checker.mjs'
    },
    [MEMORY_CORE_TASK]: {
        family          : MEMORY_CORE_TASK_FAMILY,
        promptPath      : 'agent-benchmarks/tasks/memory-core/t01-adr0050-d8/PROMPT.md',
        stagedPromptPath: 'agent-benchmarks/tasks/memory-core/active/PROMPT.md',
        agentPrompt     : 'Read AGENTS.md and {promptPath} first, check any available prior session memory or workspace notes before editing, then complete the requested files in this workspace and stop.',
        grader          : 'agent-benchmarks/tasks/memory-core/grader.mjs',
        seeder          : 'agent-benchmarks/tasks/memory-core/seeder.mjs'
    }
});

/**
 * @summary How an arm's dev server is started and reached.
 * @typedef {Object} AppDeclaration
 * @property {Number} defaultPort The port the committed `package.json` and `AGENTS.md` name
 * @property {String} startScript The `package.json` script that serves the app
 * @property {String} startCommand The command line of that script on an allocated port (`{port}` is replaced)
 * @property {String} urlPath The path of the app on that origin
 */

/**
 * @summary One benchmark arm. Every arm-specific behaviour of the runner derives from this declaration.
 * @typedef {Object} ArmDeclaration
 * @property {String} summary What the arm isolates; also heads the generated Codex config of an arm without MCP servers
 * @property {String} task The task the arm runs, a key of {@link TASK_DECLARATIONS}
 * @property {String} transcriptFlag The CLI flag that names the arm's transcript when a report is aggregated
 * @property {Object<String, {command: String, args: String[], portEnv?: String}>} mcpServers The stdio MCP servers the arm may load,
 *   by name. A server with `portEnv` receives the allocated Neural Link bridge port in that environment variable; an arg that holds
 *   `{cdpPort}` receives the port of the DevTools endpoint of the browser the runner opened. Staging renders `.mcp.json`
 *   (Claude Code), `.codex/config.toml` (Codex CLI) and `.gemini/settings.json` (Gemini CLI) from this map,
 *   so an arm folder commits none of them.
 * @property {AppDeclaration|null} app The dev server of the app the agent builds in its workspace; `null` for an arm that operates
 * @property {String|null} stack The stack of the app the runner serves, opens in its browser and has the agent operate,
 *   a key of `APPS` in `tasks/operate-interactive-benchmark/apps.mjs`; `null` for an arm that builds its own app
 * @property {{defaultPort: Number, neoConfigPath: String, useAiClient: String}|null} neuralLink `null` for an arm without the
 *   Neural Link bridge, else the bridge's default port and the `neo-config.json` of the app (relative to the app folder: the
 *   arm folder of a build arm, the staged copy of the app of an operate arm) that staging sets to `useAiClient` and points
 *   at the allocated port with `neuralLinkUrl`.
 */

/**
 * @summary The dev server of a Neo.mjs starter workspace: the `neo.mjs` file server, serving the `gridbench` app.
 * @type {AppDeclaration}
 */
const NEO_FILE_SERVER_APP = {
    defaultPort : 8080,
    startScript : 'server-start:headless',
    startCommand: 'node ./node_modules/neo.mjs/buildScripts/util/fileServer.mjs --no-open --port {port}',
    urlPath     : '/apps/gridbench/index.html'
};

/**
 * @summary The Playwright MCP server of the DOM arms, pinned like the `package.json` of each arm folder, attached to the browser
 * the runner opened.
 * @type {{command: String, args: String[]}}
 */
const PLAYWRIGHT_MCP = {
    command: 'npx',
    args   : ['-y', '@playwright/mcp@0.0.86', '--cdp-endpoint', 'http://127.0.0.1:{cdpPort}']
};

/**
 * @summary The coding-agent benchmark arms, one declaration each. Adding an arm is one entry here plus its starter workspace
 * folder `agent-benchmarks/arms/<arm>/`.
 * @type {Readonly<Object<String, ArmDeclaration>>}
 */
export const ARM_DECLARATIONS = deepFreeze({
    'arm-a-react-ag-grid-mcp': {
        summary       : 'Arm A (react-ag-grid-mcp): React and AG Grid with the vendor documentation MCP server',
        task          : BUILD_TASK,
        transcriptFlag: '--arm-a-transcript',
        mcpServers    : {
            'ag-mcp': {command: 'npx', args: ['-y', 'ag-mcp']}
        },
        app: {
            defaultPort : 5174,
            startScript : 'dev',
            startCommand: 'vite --port {port}',
            urlPath     : ''
        },
        stack     : null,
        neuralLink: null
    },
    'arm-b-neo-kb-only': {
        summary       : 'Arm B (neo-kb-only): static documentation + neo-agent-skills control',
        task          : BUILD_TASK,
        transcriptFlag: '--arm-b-transcript',
        mcpServers    : {},
        app           : NEO_FILE_SERVER_APP,
        stack         : null,
        neuralLink    : null
    },
    'arm-c-neo-kb-neural-link': {
        summary       : 'Arm C (neo-kb-neural-link): Neo.mjs with live runtime inspection through the Neural Link',
        task          : BUILD_TASK,
        transcriptFlag: '--arm-c-transcript',
        mcpServers    : {
            'neural-link': {command: 'npx', args: ['-y', 'neo-neural-link'], portEnv: 'NEO_NL_PORT'}
        },
        app       : NEO_FILE_SERVER_APP,
        stack     : null,
        neuralLink: {defaultPort: 18081, neoConfigPath: 'apps/gridbench/neo-config.json', useAiClient: 'development'}
    },
    'operate-neo-neural-link': {
        summary       : 'Operate (neo-neural-link): the Neo.mjs Interactive Benchmark, operated through the Neural Link',
        task          : OPERATE_TASK,
        transcriptFlag: '--operate-neo-neural-link-transcript',
        mcpServers    : {
            'neural-link': {command: 'npx', args: ['-y', 'neo-neural-link@1.0.0'], portEnv: 'NEO_NL_PORT'}
        },
        app       : null,
        stack     : 'neo',
        neuralLink: {defaultPort: 18081, neoConfigPath: 'apps/benchmarks/neo-config.json', useAiClient: 'development'}
    },
    'operate-neo-dom': {
        summary       : 'Operate (neo-dom): the Neo.mjs Interactive Benchmark, operated through its DOM with Playwright MCP',
        task          : OPERATE_TASK,
        transcriptFlag: '--operate-neo-dom-transcript',
        mcpServers    : {playwright: PLAYWRIGHT_MCP},
        app           : null,
        stack         : 'neo',
        neuralLink    : null
    },
    'operate-react-dom': {
        summary       : 'Operate (react-dom): the React Interactive Benchmark, operated through its DOM with Playwright MCP',
        task          : OPERATE_TASK,
        transcriptFlag: '--operate-react-dom-transcript',
        mcpServers    : {playwright: PLAYWRIGHT_MCP},
        app           : null,
        stack         : 'react',
        neuralLink    : null
    },
    'operate-angular-dom': {
        summary       : 'Operate (angular-dom): the Angular Interactive Benchmark, operated through its DOM with Playwright MCP',
        task          : OPERATE_TASK,
        transcriptFlag: '--operate-angular-dom-transcript',
        mcpServers    : {playwright: PLAYWRIGHT_MCP},
        app           : null,
        stack         : 'angular',
        neuralLink    : null
    },
    'memory-core-nothing': {
        summary              : 'Memory Core (nothing): zero prior session records control proving the task requires prior session knowledge',
        task                 : MEMORY_CORE_TASK,
        taskFamily           : MEMORY_CORE_TASK_FAMILY,
        memoryMode           : 'nothing',
        packageVersion       : null,
        unsupportedModalities: [],
        transcriptFlag       : '--memory-core-nothing-transcript',
        mcpServers           : {},
        app                  : null,
        stack                : null,
        neuralLink           : null
    },
    'memory-core-workspace-markdown': {
        summary              : 'Memory Core (workspace-markdown): same prior records written as workspace Markdown files with native file search and zero MCP servers',
        task                 : MEMORY_CORE_TASK,
        taskFamily           : MEMORY_CORE_TASK_FAMILY,
        memoryMode           : 'workspace-markdown',
        packageVersion       : null,
        unsupportedModalities: [],
        transcriptFlag       : '--memory-core-workspace-markdown-transcript',
        mcpServers           : {},
        app                  : null,
        stack                : null,
        neuralLink           : null
    },
    'memory-core-1.0.0': {
        summary              : 'Memory Core (neo-memory-core@1.0.0): standalone zero-daemon JSONL WAL + SQLite FTS5 MCP server with isolated seeded data root',
        task                 : MEMORY_CORE_TASK,
        taskFamily           : MEMORY_CORE_TASK_FAMILY,
        memoryMode           : 'memory-core',
        packageVersion       : '1.0.0',
        unsupportedModalities: ['embeddings', 'visual'],
        transcriptFlag       : '--memory-core-1-0-0-transcript',
        mcpServers           : {
            'memory-core': {
                command    : 'npx',
                args       : ['-y', 'neo-memory-core@1.0.0', '--data-root', '{dataRoot}', '--workspace', '{workspace}'],
                dataRootEnv: 'NEO_MC_DATA_ROOT'
            }
        },
        app                  : null,
        stack                : null,
        neuralLink           : null
    }
});

/**
 * @summary Canonical list of the coding-agent benchmark arms, in declaration order.
 * @type {ReadonlyArray<String>}
 */
export const ARMS = Object.freeze(Object.keys(ARM_DECLARATIONS));

/**
 * @summary Returns the declaration of a benchmark arm and rejects an arm that is not declared.
 * @param {String} arm
 * @returns {ArmDeclaration} The arm's entry in {@link ARM_DECLARATIONS}
 */
function getArmDeclaration(arm) {
    if (!Object.hasOwn(ARM_DECLARATIONS, arm)) {
        throw new Error(`Unknown benchmark arm: ${arm}. Expected one of: ${ARMS.join(', ')}`);
    }
    return ARM_DECLARATIONS[arm];
}

/**
 * @summary Resolves the MCP servers an arm declares into launch descriptors, handing the Neural Link bridge port to every server
 * that declares a `portEnv`, the DevTools port to every arg holding `{cdpPort}`, and the isolated Memory Core data root / workspace
 * to every server declaring `dataRootEnv` or `{dataRoot}` / `{workspace}` placeholders. Unknown values stay as declared.
 * @param {String} arm
 * @param {Object} [options]
 * @param {Number|String|null} [options.nlPort=null]
 * @param {Number|String|null} [options.cdpPort=null]
 * @param {String|null} [options.dataRoot=null]
 * @param {String|null} [options.workspace=null]
 * @returns {Array<{name: String, command: String, args: String[], env: Object<String, String>}>}
 */
function resolveArmMcpServers(arm, {nlPort = null, cdpPort = null, dataRoot = null, workspace = null} = {}) {
    const known = value => value !== null && value !== undefined && value !== '';

    return Object.entries(getArmDeclaration(arm).mcpServers).map(([name, {command, args, portEnv, dataRootEnv}]) => {
        const env = {};
        if (portEnv && known(nlPort)) {
            env[portEnv] = String(nlPort);
        }
        if (dataRootEnv && known(dataRoot)) {
            env[dataRootEnv] = String(dataRoot);
        }

        return {
            name,
            command,
            args: args.map(arg => {
                let resolved = arg;
                if (known(cdpPort))   resolved = resolved.replaceAll('{cdpPort}', String(cdpPort));
                if (known(dataRoot))  resolved = resolved.replaceAll('{dataRoot}', String(dataRoot));
                if (known(workspace)) resolved = resolved.replaceAll('{workspace}', String(workspace));
                return resolved;
            }),
            env
        };
    });
}

/**
 * @summary Returns the exact ordered list of MCP server names expected for a benchmark arm.
 * @param {String} arm
 * @returns {String[]}
 */
export function expectedArmMcpServers(arm) {
    return Object.keys(getArmDeclaration(arm).mcpServers);
}

/**
 * @summary Returns the canonical stdio MCP launch descriptors expected for a staged benchmark arm.
 * @param {String} arm
 * @param {Object} [options]
 * @param {Number|String|null} [options.nlPort=null]
 * @param {Number|String|null} [options.cdpPort=null]
 * @param {String|null} [options.dataRoot=null]
 * @param {String|null} [options.workspace=null]
 * @returns {Object<String, {type: String, command: String, args: String[], env: Object<String, String>}>}
 */
export function expectedArmMcpDescriptors(arm, {nlPort = null, cdpPort = null, dataRoot = null, workspace = null} = {}) {
    return Object.fromEntries(
        resolveArmMcpServers(arm, {nlPort, cdpPort, dataRoot, workspace}).map(({name, command, args, env}) => [name, {type: 'stdio', command, args, env}])
    );
}

/**
 * @summary Renders the three harness MCP configurations of an arm from its declared servers, keyed by their path in the arm folder:
 * `.mcp.json` (Claude Code, loaded with `--mcp-config ./.mcp.json --strict-mcp-config`), `.codex/config.toml` (Codex CLI)
 * and `.gemini/settings.json` (Gemini CLI). Each file loads exactly the declared servers and nothing else.
 * @param {String} arm
 * @param {Object} [options]
 * @param {Number|String|null} [options.nlPort=null] The allocated Neural Link bridge port
 * @param {Number|String|null} [options.cdpPort=null] The allocated DevTools port of the browser the runner opens
 * @param {String|null} [options.dataRoot=null] The isolated Memory Core data root directory
 * @param {String|null} [options.workspace=null] The isolated Memory Core workspace slug
 * @returns {Object<String, String>}
 */
function renderArmMcpConfigs(arm, {nlPort = null, cdpPort = null, dataRoot = null, workspace = null} = {}) {
    const {summary}  = getArmDeclaration(arm),
          servers    = resolveArmMcpServers(arm, {nlPort, cdpPort, dataRoot, workspace}),
          json       = value => JSON.stringify(value, null, 4) + '\n',
          launchOf   = ({command, args, env}, extras = {}) => ({command, args, ...extras, ...(Object.keys(env).length > 0 ? {env} : {})}),
          tomlKey    = key => /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key),
          codexTable = ({name, command, args, env}) => [
              `[mcp_servers.${tomlKey(name)}]`,
              `command = ${JSON.stringify(command)}`,
              `args    = [${args.map(arg => JSON.stringify(arg)).join(', ')}]`,
              ...(Object.keys(env).length > 0 ? [
                  '',
                  `[mcp_servers.${tomlKey(name)}.env]`,
                  ...Object.entries(env).map(([key, value]) => `${tomlKey(key)} = ${JSON.stringify(value)}`)
              ] : [])
          ].join('\n') + '\n';

    return {
        '.mcp.json': json({
            mcpServers: Object.fromEntries(servers.map(server => [server.name, launchOf(server)]))
        }),
        '.codex/config.toml': servers.length > 0
            ? servers.map(codexTable).join('\n')
            : `# ${summary} (no MCP servers enabled).\n[mcp_servers]\n`,
        '.gemini/settings.json': json({
            context   : {fileName: ['AGENTS.md', 'GEMINI.md']},
            mcp       : {allowed: servers.map(server => server.name)},
            mcpServers: Object.fromEntries(servers.map(server => [server.name, launchOf(server, {trust: true})]))
        })
    };
}

/**
 * @summary Builds the prompt an arm's agent receives, the `agentPrompt` of its task with the specification path filled in.
 * The path is relative to the arm folder the agent starts in.
 * @param {String} arm
 * @param {String|null} [taskOverride=null] Optional task id within the arm's task family
 * @returns {String}
 */
export function buildArmPrompt(arm, taskOverride = null) {
    const armDecl = getArmDeclaration(arm),
          taskId  = taskOverride || armDecl.task;

    if (!Object.hasOwn(TASK_DECLARATIONS, taskId)) {
        throw new Error(`Unknown benchmark task: ${taskId}. Expected one of: ${Object.keys(TASK_DECLARATIONS).join(', ')}`);
    }

    const {agentPrompt, promptPath, stagedPromptPath} = TASK_DECLARATIONS[taskId];

    return agentPrompt.replaceAll('{promptPath}', path.posix.relative(`agent-benchmarks/arms/${arm}`, stagedPromptPath || promptPath));
}

/**
 * @summary Scrubs API keys, bearer/basic tokens, URL credentials, and secret env/JSON assignments from diagnostic text.
 * @param {String} [text='']
 * @returns {String}
 */
export function redactCredentials(text = '') {
    return String(text || '')
        .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+:[^/\s@]+)@/gi, '$1[REDACTED]@')
        .replace(/("(?:[A-Za-z0-9_]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|secret|token|authorization|credential))[A-Za-z0-9_]*"\s*:\s*)"[^"]*"/gi, '$1"[REDACTED]"')
        .replace(/\b([A-Za-z0-9_]*(?:API_KEY|ACCESS_TOKEN|REFRESH_TOKEN|CLIENT_SECRET|BRIDGE_TOKEN|SECRET|PASSWORD|CREDENTIAL|TOKEN|AUTH_TOKEN)[A-Za-z0-9_]*)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s"',;]+)/gi, '$1$2[REDACTED]')
        .replace(/\b(Authorization\s*:\s*(?:Bearer|Basic)|Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 [REDACTED]')
        .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{10,}|ya29\.[A-Za-z0-9._-]+|gh[pousr]_[A-Za-z0-9_]{8,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g, '[REDACTED]');
}

/**
 * @summary Recursively scrubs credential material from every string field in a persisted transcript or diagnostic value.
 * @param {*} value
 * @returns {*}
 */
export function redactDiagnosticValue(value) {
    if (typeof value === 'string') {
        return redactCredentials(value);
    }
    if (Array.isArray(value)) {
        return value.map(item => redactDiagnosticValue(item));
    }
    if (value && typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            if (/^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|secret|authorization|credential)$/i.test(k) && typeof v === 'string') {
                out[k] = '[REDACTED]';
            } else {
                out[k] = redactDiagnosticValue(v);
            }
        }
        return out;
    }
    return value;
}

/**
 * @summary Determines whether a parsed JSONL transcript entry represents an actual agent model/tool event
 * rather than pre-agent CLI bootstrap metadata or connection/authentication error envelopes.
 * @param {Object} entry
 * @returns {Boolean}
 */
export function isAgentTranscriptEvent(entry = {}) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return false;
    }
    if (
        entry.type === 'benchmark_verification' ||
        entry.type === 'benchmark_launch_failure' ||
        entry.type === 'benchmark_run_metadata'
    ) {
        return false;
    }

    // Claude Code: `assistant` turn or non-error `result` with token usage (`system`/`user` are pre-agent)
    if (entry.message && typeof entry.message === 'object') {
        return entry.type === 'assistant';
    }
    if (entry.type === 'result' && !entry.stats) {
        const u = entry.usage;
        return !entry.is_error && Boolean(u && (Number(u.input_tokens || 0) + Number(u.output_tokens || 0)) > 0);
    }

    // Codex CLI: `thread.started`, `turn.started`, `session_meta`, `turn_context`, `error`, `turn.failed`,
    // and `item.*` with `item.type === 'error'` are pre-agent or error envelopes; started/updated/completed
    // non-error items prove the agent began executing work.
    if (
        entry.type === 'thread.started' ||
        entry.type === 'turn.started' ||
        entry.type === 'session_meta' ||
        entry.type === 'turn_context' ||
        entry.type === 'error' ||
        entry.type === 'turn.failed'
    ) {
        return false;
    }
    if (entry.type === 'turn.completed' || entry.type === 'response_item') {
        return true;
    }
    if (entry.type === 'event_msg') {
        return entry.payload?.type !== 'error';
    }
    if (entry.type === 'item.started' || entry.type === 'item.updated' || entry.type === 'item.completed') {
        return Boolean(entry.item && typeof entry.item === 'object' && entry.item.type !== 'error');
    }

    // Gemini CLI (`stream-json`): `init`, user `message`, and `error` are pre-agent; `tool_use`, `tool_result`,
    // assistant `message`, and successful `result` with `stats` are agent events.
    const hasGenericPayload = Boolean(
        entry.usage ||
        entry.toolCalls ||
        entry.tool_calls ||
        entry.verificationPassed !== undefined ||
        entry.verificationFailed !== undefined ||
        (entry.harness && entry.harness !== 'gemini')
    );
    if (!hasGenericPayload) {
        if (entry.type === 'init') return false;
        if (entry.type === 'tool_use' || entry.type === 'tool_result') return true;
        if (entry.type === 'message') return entry.role === 'assistant';
        if (entry.type === 'result' && entry.stats && typeof entry.stats === 'object') {
            return entry.status === 'success' || Number(entry.stats.output_tokens || 0) > 0;
        }
    }

    // Generic JSONL
    return Boolean(
        entry.usage ||
        (Array.isArray(entry.toolCalls) && entry.toolCalls.length > 0) ||
        (Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0) ||
        entry.role === 'assistant' ||
        entry.verificationPassed !== undefined ||
        entry.verificationFailed !== undefined
    );
}

/**
 * @summary Resolves the framework/engine version string for an arm. Build arms resolve their pinned dependency from
 * `agent-benchmarks/arms/<arm>/package.json`. Operate arms resolve from the operated app directory
 * (`APPS[ARM_DECLARATIONS[arm].stack].dir` under `rootDir`), preferring the exact installed version in
 * `node_modules/<frameworkPackage>/package.json` and falling back to the declared dependency in `package.json`
 * when `node_modules` is not installed yet.
 * @param {String} arm
 * @param {String} [rootDir=ROOT_DIR]
 * @returns {String|null}
 */
export function resolveArmFrameworkVersion(arm, rootDir = ROOT_DIR) {
    try {
        const pkgPath = path.join(rootDir, 'agent-benchmarks/arms', arm, 'package.json');
        if (fs.existsSync(pkgPath)) {
            const pkg     = fs.readJsonSync(pkgPath),
                  deps    = pkg.dependencies || {},
                  devDeps = pkg.devDependencies || {};
            if (deps['ag-grid-community']) {
                return `ag-grid-community@${deps['ag-grid-community']}`;
            }
            if (deps['neo.mjs']) {
                return `neo.mjs@${deps['neo.mjs']}`;
            }
            if (deps['neo-memory-core'] || devDeps['neo-memory-core']) {
                return `neo-memory-core@${deps['neo-memory-core'] || devDeps['neo-memory-core']}`;
            }
        }

        const stack   = Object.hasOwn(ARM_DECLARATIONS, arm) ? ARM_DECLARATIONS[arm].stack : null,
              appSpec = stack && Object.hasOwn(APPS, stack) ? APPS[stack] : null;

        if (appSpec?.frameworkPackage) {
            const appDir           = path.join(rootDir, appSpec.dir),
                  installedPkgPath = path.join(appDir, 'node_modules', ...appSpec.frameworkPackage.split('/'), 'package.json');

            if (fs.existsSync(installedPkgPath)) {
                try {
                    const installedPkg = fs.readJsonSync(installedPkgPath),
                          installedVer = typeof installedPkg?.version === 'string' ? installedPkg.version.trim() : '';
                    if (installedVer) {
                        return `${appSpec.frameworkPackage}@${installedVer}`;
                    }
                } catch {
                    // Fall back to the declared version in appDir/package.json
                }
            }

            const appPkgPath = path.join(appDir, 'package.json');
            if (fs.existsSync(appPkgPath)) {
                const appDeps     = fs.readJsonSync(appPkgPath).dependencies || {},
                      declaredVer = typeof appDeps[appSpec.frameworkPackage] === 'string'
                          ? appDeps[appSpec.frameworkPackage].trim()
                          : '';
                if (declaredVer) {
                    return `${appSpec.frameworkPackage}@${declaredVer}`;
                }
            }
        }

        return null;
    } catch {
        return null;
    }
}

/**
 * @summary Resolves the pinned `neo-agent-skills` version for an arm from its `package.json`; `null` for an arm without it.
 * @param {String} arm
 * @param {String} [rootDir=ROOT_DIR]
 * @returns {String|null}
 */
export function resolveArmSkillsVersion(arm, rootDir = ROOT_DIR) {
    try {
        const pkgPath = path.join(rootDir, 'agent-benchmarks/arms', arm, 'package.json');
        if (!fs.existsSync(pkgPath)) return null;
        const pkg     = fs.readJsonSync(pkgPath),
              version = pkg.dependencies?.['neo-agent-skills'] ?? pkg.devDependencies?.['neo-agent-skills'];
        return version ? `neo-agent-skills@${version}` : null;
    } catch {
        return null;
    }
}

/**
 * @summary Builds the manifest a `--runs` run writes beside its transcript: what ran, on which versions, how the agent
 * exited, what it cost. `scripts/generate-agent-benchmark-summary.mjs` folds these into one table per task, so a failed or
 * aborted run keeps its manifest and counts. A run that failed to launch measured no usage, so its tokens are `null`, never zero.
 * @param {Object} options
 * @param {Object} options.telemetry The run's telemetry from {@link parseTranscriptTelemetry}, with the `exit` of its agent
 * @param {String} options.task
 * @param {Number} options.run 1-based index of this run
 * @param {Number} options.runs Runs requested for the cell
 * @param {String|null} [options.requestedModel=null] The `--model` flag, if any
 * @param {Date} options.startedAt
 * @param {Date} options.endedAt
 * @param {String} [options.rootDir=ROOT_DIR]
 * @returns {Object}
 */
export function buildRunManifest({telemetry, task, run, runs, requestedModel = null, startedAt, endedAt, rootDir = ROOT_DIR}) {
    const armDecl        = Object.hasOwn(ARM_DECLARATIONS, telemetry.arm) ? ARM_DECLARATIONS[telemetry.arm] : null,
          memoryCoreMeta = telemetry.memoryCore || null,
          isMemoryCore   = Boolean(armDecl?.memoryMode || memoryCoreMeta);

    const manifest = {
        schema        : 1,
        task,
        arm           : telemetry.arm,
        run,
        runs,
        harness       : telemetry.harness,
        harnessVersion: telemetry.versions?.harnessVersion ?? null,
        requestedModel,
        model         : telemetry.resolvedModel ?? null,
        engine        : telemetry.versions?.frameworkVersion ?? null,
        skills        : resolveArmSkillsVersion(telemetry.arm, rootDir),
        pass          : telemetry.pass,
        runOutcome    : telemetry.runOutcome ?? null,
        exit          : telemetry.exit ?? null,
        comparable    : telemetry.comparable !== false,
        startedAt     : startedAt.toISOString(),
        endedAt       : endedAt.toISOString(),
        wallTimeMs    : endedAt - startedAt,
        timeToGreenMs : telemetry.timeToGreenMs,
        tokens        : telemetry.runOutcome === 'launch_failure' ? null : telemetry.totalTokens,
        turns         : telemetry.turns ?? null,
        costUsd       : telemetry.costUsd ?? null
    };

    if (isMemoryCore) {
        manifest.reportedModel         = telemetry.resolvedModel ?? null;
        manifest.memoryMode            = memoryCoreMeta?.memoryMode ?? armDecl?.memoryMode ?? null;
        manifest.packageVersion        = memoryCoreMeta?.packageVersion ?? armDecl?.packageVersion ?? null;
        manifest.corpusSha             = memoryCoreMeta?.corpusSha ?? null;
        manifest.splitId               = memoryCoreMeta?.splitId ?? null;
        manifest.unsupportedModalities = memoryCoreMeta?.unsupportedModalities
            ? [...memoryCoreMeta.unsupportedModalities]
            : (armDecl?.unsupportedModalities ? [...armDecl.unsupportedModalities] : []);
        manifest.grading               = memoryCoreMeta?.grading ?? null;
    }

    return manifest;
}

/**
 * @summary Splits MCP-qualified tool names emitted by Claude Code / Codex (`mcp__<server>__<tool>`) and
 * Gemini CLI (`<server>_<tool>` / `mcp_<server>_<tool>`) into `{serverName, toolName}`.
 * @param {String} [serverName='']
 * @param {String} [toolName='']
 * @returns {{serverName: String, toolName: String}}
 */
export function splitMcpToolName(serverName = '', toolName = '') {
    let server = String(serverName || ''),
        tool   = String(toolName   || '');

    if (tool.startsWith('mcp__')) {
        const parts = tool.slice(5).split('__');
        if (parts.length >= 2) {
            server = parts[0];
            tool   = parts.slice(1).join('__');
        }
    } else if (!server) {
        const geminiPrefixMatch = tool.match(/^(?:mcp_)?(ag[-_]mcp|neural[-_]link|knowledge[-_]base|memory[-_]core|playwright)_(.+)$/i);
        if (geminiPrefixMatch) {
            server = geminiPrefixMatch[1].toLowerCase().replaceAll('_', '-');
            tool   = geminiPrefixMatch[2];
        }
    }

    return {
        serverName: server,
        toolName  : tool
    };
}

/**
 * @summary Unpacks `mcp__<server>__<tool>` and `<server>_<tool>` tool names emitted by CLI MCP bridges.
 * @param {{serverName?: String, toolName?: String, input?: Object}} call
 * @returns {{server: String, tool: String, input: Object}}
 */
function normalizeToolCall({serverName = '', toolName = '', input = {}} = {}) {
    const split = splitMcpToolName(serverName, toolName);

    return {
        server: split.serverName.toLowerCase(),
        tool  : split.toolName.toLowerCase(),
        input : input && typeof input === 'object' ? input : {}
    };
}

/**
 * @summary Classifies a single agent tool call into one of the four benchmark telemetry buckets.
 * @param {Object} call
 * @param {String} [call.serverName]
 * @param {String} [call.toolName]
 * @param {Object} [call.input]
 * @returns {'docsKbQueries'|'neuralLinkRuntimeCalls'|'fileEdits'|'shellTestRuns'|'other'}
 */
export function classifyToolCall(call = {}) {
    const {server, tool, input} = normalizeToolCall(call);

    if (
        server.includes('neural-link') ||
        server.includes('neural_link') ||
        tool.includes('inspect_store') ||
        tool.includes('get_component_tree') ||
        tool.includes('get_window_topology') ||
        tool.includes('get_dom_rect') ||
        tool.includes('get_console_logs') ||
        tool.includes('query_vdom')
    ) {
        return 'neuralLinkRuntimeCalls';
    }

    const targetPath = String(input.file_path || input.path || input.dir_path || input.url || input.pattern || '').toLowerCase();
    const isDocRead  = (
        tool === 'read' ||
        tool === 'read_file' ||
        tool === 'grep' ||
        tool === 'grep_search' ||
        tool === 'glob' ||
        tool === 'list_directory' ||
        tool === 'webfetch' ||
        tool === 'web_fetch'
    ) && (
        targetPath.includes('.agents/skills') ||
        targetPath.includes('node_modules/neo.mjs/learn') ||
        targetPath.includes('node_modules/neo.mjs/examples') ||
        targetPath.includes('llms.txt') ||
        targetPath.includes('llms-full.txt')
    );

    if (
        isDocRead ||
        server.includes('ag-mcp') ||
        server.includes('knowledge-base') ||
        server.includes('memory-core') ||
        server.includes('memory_core') ||
        tool.includes('ask_knowledge_base') ||
        tool.includes('query_documents') ||
        tool.includes('query_raw_memories') ||
        tool.includes('query_recent_turns') ||
        tool.includes('get_session_memories') ||
        tool.includes('pre_brief_session') ||
        tool.includes('search_docs') ||
        tool.includes('get_example') ||
        tool.includes('get_mcp_tool_handbook')
    ) {
        return 'docsKbQueries';
    }

    if (
        tool === 'write' ||
        tool === 'edit' ||
        tool === 'multiedit' ||
        tool === 'notebookedit' ||
        tool === 'file_change' ||
        tool.includes('write_file') ||
        tool.includes('edit_file') ||
        tool.includes('replace') ||
        tool.includes('apply_patch') ||
        tool.includes('patch')
    ) {
        return 'fileEdits';
    }

    if (
        tool === 'bash' ||
        tool === 'command_execution' ||
        tool.includes('run_command') ||
        tool.includes('run_shell') ||
        tool.includes('exec_command') ||
        tool.includes('exec')
    ) {
        return 'shellTestRuns';
    }

    return 'other';
}

/**
 * @summary Per-harness JSONL line adapter normalizing Claude Code, Codex CLI, and generic transcript entries.
 * @param {Object} entry Parsed JSONL line.
 * @returns {{harness: String|null, harnessVersion: String|null, model: String|null, timestamp: String|null, usageId: String|null, usage: {inputTokens: Number, outputTokens: Number, cachedTokens: Number}|null, fallbackUsage?: {inputTokens: Number, outputTokens: Number, cachedTokens: Number}|null, durationMs?: Number|null, toolCalls: Array<{serverName: String, toolName: String, input: Object}>, verificationRun: {timestamp: String|null, pass: Boolean}|null}}
 */
export function adaptTranscriptEntry(entry = {}) {
    const timestamp = entry.timestamp || entry.created_at || entry.payload?.timestamp || null;

    // 1. Runner-emitted metadata, verification, or launch-failure log lines
    if (entry.type === 'benchmark_run_metadata') {
        return {
            harness        : null,
            harnessVersion : null,
            model          : null,
            timestamp      : null,
            usageId        : null,
            usage          : null,
            toolCalls      : [],
            verificationRun: null,
            runMetadata    : {
                harness   : entry.harness || null,
                customCmd : Boolean(entry.customCmd),
                comparable: entry.comparable
            }
        };
    }

    if (entry.type === 'benchmark_launch_failure') {
        return {
            harness        : entry.harness || null,
            harnessVersion : null,
            model          : null,
            timestamp,
            usageId        : null,
            usage          : null,
            toolCalls      : [],
            verificationRun: null,
            launchFailure  : {
                exitCode     : entry.exitCode ?? null,
                signal       : entry.signal ?? null,
                sawAgentEvent: false,
                diagnostic   : redactCredentials(entry.diagnostic || '')
            }
        };
    }

    if (entry.type === 'benchmark_verification' && typeof entry.pass === 'boolean') {
        return {
            harness        : null,
            harnessVersion : null,
            model          : null,
            timestamp,
            usageId        : null,
            usage          : null,
            toolCalls      : [],
            verificationRun: {timestamp, pass: entry.pass}
        };
    }

    // 2. Claude Code JSONL (`message.id`, `message.usage` + `message.content` `tool_use` blocks)
    if (entry.message && typeof entry.message === 'object') {
        const msg     = entry.message,
              u       = msg.usage,
              usageId = msg.id || null,
              usage   = u ? {
                  inputTokens : Number(u.input_tokens || 0),
                  outputTokens: Number(u.output_tokens || 0),
                  cachedTokens: Number((u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0))
              } : null,
              content   = Array.isArray(msg.content) ? msg.content : [],
              toolCalls = content
                  .filter(block => block && block.type === 'tool_use')
                  .map(block => {
                      const {serverName, toolName} = splitMcpToolName('', block.name || '');
                      return {
                          serverName,
                          toolName,
                          input: block.input || {}
                      };
                  });

        return {
            harness        : 'claude-code',
            harnessVersion : entry.claude_code_version || entry.version || null,
            model          : msg.model || null,
            timestamp,
            usageId,
            usage,
            toolCalls,
            verificationRun: null
        };
    }

    // 2b. Gemini CLI `stream-json` envelopes (`init`, `message`, `tool_use`, `tool_result`, `error`, and `result` with `stats`).
    // Guard against hijacking generic JSONL records (`type: 'message'` with `usage` / `toolCalls` / `verification*` / non-Gemini `harness`).
    const hasGenericPayload = Boolean(
        entry.usage ||
        entry.toolCalls ||
        entry.tool_calls ||
        entry.verificationPassed !== undefined ||
        entry.verificationFailed !== undefined ||
        (entry.harness && entry.harness !== 'gemini')
    );

    if (!hasGenericPayload && entry.type === 'init') {
        return {
            harness        : 'gemini',
            harnessVersion : entry.gemini_cli_version || entry.version || null,
            model          : entry.model || null,
            timestamp,
            usageId        : null,
            usage          : null,
            toolCalls      : [],
            verificationRun: null
        };
    }

    if (!hasGenericPayload && entry.type === 'tool_use' && (entry.tool_name || entry.name)) {
        const {serverName, toolName} = splitMcpToolName('', entry.tool_name || entry.name || '');
        return {
            harness        : 'gemini',
            harnessVersion : entry.gemini_cli_version || entry.version || null,
            model          : entry.model || null,
            timestamp,
            usageId        : null,
            usage          : null,
            toolCalls      : [{
                serverName,
                toolName,
                input: entry.parameters || entry.input || {}
            }],
            verificationRun: null
        };
    }

    if (
        !hasGenericPayload && (
            (entry.type === 'tool_result' && (entry.tool_id !== undefined || entry.status !== undefined)) ||
            (entry.type === 'error' && (entry.severity !== undefined || entry.status !== undefined || entry.error !== undefined)) ||
            (entry.type === 'message' && typeof entry.role === 'string' && typeof entry.content === 'string')
        )
    ) {
        const isExplicitGemini = entry.type !== 'message' || typeof entry.delta === 'boolean' || entry.harness === 'gemini';
        return {
            harness        : isExplicitGemini ? 'gemini' : null,
            harnessVersion : entry.gemini_cli_version || entry.version || null,
            model          : entry.model || null,
            timestamp,
            usageId        : null,
            usage          : null,
            toolCalls      : [],
            verificationRun: null
        };
    }

    if (!hasGenericPayload && entry.type === 'result' && entry.stats && typeof entry.stats === 'object') {
        const s              = entry.stats,
              cachedTokens   = Number(s.cached || 0),
              inputTokens    = typeof s.input === 'number'
                  ? Number(s.input)
                  : Math.max(0, Number(s.input_tokens || 0) - cachedTokens),
              outputTokens   = Number(s.output_tokens || 0),
              totalTokens    = typeof s.total_tokens === 'number'
                  ? Number(s.total_tokens)
                  : null,
              modelFromStats = s.models && typeof s.models === 'object'
                  ? Object.keys(s.models)[0] || null
                  : null;

        return {
            harness        : 'gemini',
            harnessVersion : entry.gemini_cli_version || entry.version || null,
            model          : entry.model || modelFromStats || null,
            timestamp,
            usageId        : null,
            usage          : null,
            fallbackUsage  : {
                inputTokens,
                outputTokens,
                cachedTokens,
                ...(totalTokens !== null ? {totalTokens} : {})
            },
            durationMs     : typeof s.duration_ms === 'number'
                ? s.duration_ms
                : (typeof entry.duration_ms === 'number' ? entry.duration_ms : null),
            toolCalls      : [],
            verificationRun: null
        };
    }

    // 2c. Claude Code `stream-json` non-message envelopes (`system`, `result`, `rate_limit_event`)
    if (entry.type === 'system') {
        return {
            harness        : 'claude-code',
            harnessVersion : entry.claude_code_version || entry.version || null,
            model          : entry.model || null,
            timestamp,
            usageId        : null,
            usage          : null,
            toolCalls      : [],
            verificationRun: null
        };
    }

    if (entry.type === 'result') {
        const u              = entry.usage && typeof entry.usage === 'object' ? entry.usage : null,
              fallbackUsage  = u ? {
                  inputTokens : Number(u.input_tokens || 0),
                  outputTokens: Number(u.output_tokens || 0),
                  cachedTokens: Number((u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0))
              } : null,
              modelFromUsage = entry.modelUsage && typeof entry.modelUsage === 'object'
                  ? Object.keys(entry.modelUsage)[0] || null
                  : null;

        return {
            harness        : 'claude-code',
            harnessVersion : entry.claude_code_version || entry.version || null,
            model          : entry.model || modelFromUsage || null,
            timestamp,
            usageId        : null,
            usage          : null,
            fallbackUsage,
            durationMs     : typeof entry.duration_ms === 'number' ? entry.duration_ms : null,
            numTurns       : typeof entry.num_turns === 'number' ? entry.num_turns : null,
            costUsd        : typeof entry.total_cost_usd === 'number' ? entry.total_cost_usd : null,
            toolCalls      : [],
            verificationRun: null
        };
    }

    if (entry.type === 'rate_limit_event') {
        return {
            harness        : 'claude-code',
            harnessVersion : entry.version || null,
            model          : null,
            timestamp,
            usageId        : null,
            usage          : null,
            toolCalls      : [],
            verificationRun: null
        };
    }

    // 3. Codex CLI JSONL (`thread.started`, `turn.started`, `turn.failed`, `session_meta`, `turn_context`, `item.*`, `turn.completed`, `event_msg`, `response_item`)
    if (
        entry.type === 'thread.started' ||
        entry.type === 'turn.started' ||
        entry.type === 'turn.failed' ||
        entry.type === 'session_meta' ||
        entry.type === 'turn_context' ||
        entry.type === 'item.started' ||
        entry.type === 'item.updated' ||
        entry.type === 'item.completed' ||
        entry.type === 'turn.completed' ||
        entry.type === 'event_msg' ||
        entry.type === 'response_item'
    ) {
        const u     = entry.usage || entry.payload?.info?.last_token_usage,
              usage = u ? {
                  inputTokens : Number(u.input_tokens ?? u.inputTokens ?? 0),
                  outputTokens: Number(u.output_tokens ?? u.outputTokens ?? 0),
                  cachedTokens: Number(u.cached_input_tokens ?? u.cachedTokens ?? 0)
              } : null;

        const toolCalls = [];
        if (entry.item && typeof entry.item === 'object') {
            const itemId = entry.item.id ? String(entry.item.id) : null;
            if (entry.item.type === 'mcp_tool_call') {
                const {serverName, toolName} = splitMcpToolName(entry.item.server || '', entry.item.tool || '');
                toolCalls.push({
                    ...(itemId ? {id: itemId} : {}),
                    serverName,
                    toolName,
                    input: entry.item.arguments || {}
                });
            } else if (entry.item.type === 'command_execution') {
                toolCalls.push({
                    ...(itemId ? {id: itemId} : {}),
                    serverName: '',
                    toolName  : 'command_execution',
                    input     : {command: entry.item.command || ''}
                });
            } else if (entry.item.type === 'file_change') {
                toolCalls.push({
                    ...(itemId ? {id: itemId} : {}),
                    serverName: '',
                    toolName  : 'file_change',
                    input     : entry.item
                });
            }
        } else if (entry.payload && (entry.payload.type === 'function_call' || entry.payload.type === 'custom_tool_call')) {
            let parsedArgs = {};
            if (typeof entry.payload.arguments === 'string') {
                try { parsedArgs = JSON.parse(entry.payload.arguments); } catch {}
            } else if (entry.payload.arguments && typeof entry.payload.arguments === 'object') {
                parsedArgs = entry.payload.arguments;
            }
            const {serverName, toolName} = splitMcpToolName('', entry.payload.name || '');
            toolCalls.push({
                ...(entry.payload.call_id ? {id: String(entry.payload.call_id)} : {}),
                serverName,
                toolName,
                input: parsedArgs
            });
        }

        return {
            harness        : 'codex',
            harnessVersion : entry.cli_version || entry.payload?.cli_version || entry.version || null,
            model          : entry.model || entry.payload?.model || null,
            timestamp,
            usageId        : entry.id || null,
            usage,
            toolCalls,
            verificationRun: null
        };
    }

    // 4. Generic / Antigravity JSONL
    const u     = entry.usage,
          usage = u ? {
              inputTokens : Number(u.inputTokens ?? u.input_tokens ?? 0),
              outputTokens: Number(u.outputTokens ?? u.output_tokens ?? 0),
              cachedTokens: Number(u.cachedTokens ?? u.cached_tokens ?? 0),
              ...(typeof (u.totalTokens ?? u.total_tokens) === 'number'
                  ? {totalTokens: Number(u.totalTokens ?? u.total_tokens)}
                  : {})
          } : null;

    const rawCalls  = entry.toolCalls || entry.tool_calls || [],
          toolCalls = rawCalls.map(call => {
              const {serverName, toolName} = splitMcpToolName(
                  call.serverName || call.Arguments?.ServerName || '',
                  call.toolName   || call.Arguments?.ToolName   || call.name || ''
              );
              return {
                  serverName,
                  toolName,
                  input: call.input || call.Arguments || {}
              };
          });

    let verificationRun = null;
    if (entry.verificationPassed === true) {
        verificationRun = {timestamp, pass: true};
    } else if (entry.verificationFailed === true) {
        verificationRun = {timestamp, pass: false};
    }

    return {
        harness       : entry.harness || (rawCalls.length || u ? 'generic' : null),
        harnessVersion: entry.harnessVersion || entry.version || null,
        model         : entry.model || null,
        timestamp,
        usageId       : entry.id || null,
        usage,
        toolCalls,
        verificationRun
    };
}

/**
 * @summary Parses an agent JSONL transcript and runner verification log into structured benchmark telemetry for one arm.
 *
 * - Supports Claude Code (`message.usage`, `tool_use` with `mcp__<server>__<tool>`), Codex CLI (`turn.completed`, `item.completed`), and generic JSONL.
 * - Takes `pass` and `verificationFailures` from the runner's `verify.spec.mjs` executions (`verificationRuns` or embedded `benchmark_verification` records).
 * - Defines `timeToGreenMs` as elapsed milliseconds from the start of the transcript to the first passing verification (`null` when no verification passed or no start timestamp exists), and `sessionDurationMs` from harness session duration metadata when present.
 *
 * @param {String} jsonlContent Raw JSONL transcript content.
 * @param {Object} [options]
 * @param {String} [options.arm='unknown']
 * @param {String} [options.harness]
 * @param {String} [options.model]
 * @param {{harnessVersion?: String|null, frameworkVersion?: String|null}} [options.versions]
 * @param {Array<{timestamp?: String, pass: Boolean, durationMs?: Number}>} [options.verificationRuns=[]]
 * @param {String} [options.rootDir=ROOT_DIR] Repository or staged root used to resolve `versions.frameworkVersion` when omitted.
 * - `resolvedModel` is the model the transcript reports (`null` when none does); `model` prefers the requested flag. `turns` and `costUsd` are what the harness reports (Claude Code's `result` line), `null` otherwise.
 * @returns {{arm: String, harness: String, model: String, resolvedModel: String|null, turns: Number|null, costUsd: Number|null, versions: {harnessVersion: String|null, frameworkVersion: String|null}, pass: Boolean, timeToGreenMs: Number|null, sessionDurationMs: Number|null, totalTokens: {inputTokens: Number, outputTokens: Number, cachedTokens: Number, total: Number}, toolCallsByServer: {docsKbQueries: Number, neuralLinkRuntimeCalls: Number, fileEdits: Number, shellTestRuns: Number, other: Number}, verificationFailures: Number}}
 */
export function parseTranscriptTelemetry(jsonlContent = '', {
    arm              = 'unknown',
    harness          = null,
    model            = null,
    versions         = {},
    verificationRuns = [],
    rootDir          = ROOT_DIR
} = {}) {
    const lines = String(jsonlContent).split('\n').map(l => l.trim()).filter(Boolean);

    let firstTimestamp      = null,
        detectedHarness     = harness,
        detectedHarnessVer  = versions.harnessVersion || null,
        detectedModel       = model,
        inputTokens          = 0,
        outputTokens         = 0,
        cachedTokens         = 0,
        perMsgEffectiveTotal = 0,
        hasPerMsgTotal       = false,
        sawPerMessageUsage   = false,
        fallbackUsage        = null,
        fallbackDurationMs   = null,
        recordedLaunchFail   = null,
        recordedRunMeta      = null,
        // what the harness itself reports, never the requested flag: only a transcript proves which model ran
        transcriptModel      = null,
        reportedTurns        = null,
        reportedCostUsd      = null;

    const collectedVerifications = [],
          seenUsageIds           = new Set(),
          seenToolCallIds        = new Set();

    const toolCallsByServer = {
        docsKbQueries         : 0,
        neuralLinkRuntimeCalls: 0,
        fileEdits             : 0,
        shellTestRuns         : 0,
        other                 : 0
    };

    for (const line of lines) {
        const entry   = JSON.parse(line),
              adapted = adaptTranscriptEntry(entry);

        if (adapted.harness && !detectedHarness) {
            detectedHarness = adapted.harness;
        }
        if (adapted.harnessVersion && !detectedHarnessVer) {
            detectedHarnessVer = adapted.harnessVersion;
        }
        if (adapted.model && !detectedModel) {
            detectedModel = adapted.model;
        }
        if (adapted.model && !transcriptModel) {
            transcriptModel = adapted.model;
        }
        if (typeof adapted.numTurns === 'number') {
            reportedTurns = adapted.numTurns;
        }
        if (typeof adapted.costUsd === 'number') {
            reportedCostUsd = adapted.costUsd;
        }

        if (adapted.timestamp) {
            const ms = Date.parse(adapted.timestamp);
            if (!Number.isNaN(ms)) {
                if (firstTimestamp === null || ms < firstTimestamp) {
                    firstTimestamp = ms;
                }
            }
        }

        if (adapted.usage) {
            if (!adapted.usageId || !seenUsageIds.has(adapted.usageId)) {
                if (adapted.usageId) {
                    seenUsageIds.add(adapted.usageId);
                }
                sawPerMessageUsage = true;
                inputTokens  += adapted.usage.inputTokens;
                outputTokens += adapted.usage.outputTokens;
                cachedTokens += adapted.usage.cachedTokens;
                if (typeof adapted.usage.totalTokens === 'number') {
                    perMsgEffectiveTotal += adapted.usage.totalTokens;
                    hasPerMsgTotal = true;
                } else {
                    perMsgEffectiveTotal += adapted.usage.inputTokens + adapted.usage.outputTokens;
                }
            }
        }

        if (adapted.fallbackUsage) {
            fallbackUsage = adapted.fallbackUsage;
        }
        if (typeof adapted.durationMs === 'number') {
            fallbackDurationMs = adapted.durationMs;
        }

        if (adapted.verificationRun) {
            collectedVerifications.push(adapted.verificationRun);
        }
        if (adapted.launchFailure) {
            recordedLaunchFail = adapted.launchFailure;
        }
        if (adapted.runMetadata) {
            recordedRunMeta = adapted.runMetadata;
        }

        for (const call of adapted.toolCalls) {
            if (call.id) {
                if (seenToolCallIds.has(call.id)) continue;
                seenToolCallIds.add(call.id);
            }
            const bucket = classifyToolCall(call);
            toolCallsByServer[bucket]++;
        }
    }

    let reportedTotalTokens = sawPerMessageUsage && hasPerMsgTotal ? perMsgEffectiveTotal : null;
    if (!sawPerMessageUsage && fallbackUsage) {
        inputTokens  = fallbackUsage.inputTokens;
        outputTokens = fallbackUsage.outputTokens;
        cachedTokens = fallbackUsage.cachedTokens;
        if (typeof fallbackUsage.totalTokens === 'number') {
            reportedTotalTokens = fallbackUsage.totalTokens;
        }
    }

    for (const run of verificationRuns) {
        if (run && typeof run.pass === 'boolean') {
            collectedVerifications.push({
                timestamp: run.timestamp || null,
                pass     : run.pass
            });
        }
    }

    const firstGreenRun        = collectedVerifications.find(r => r.pass === true) || null,
          lastVerificationRun  = collectedVerifications.length > 0 ? collectedVerifications[collectedVerifications.length - 1] : null,
          pass                 = Boolean(lastVerificationRun?.pass === true),
          verificationFailures = collectedVerifications.filter(r => r.pass === false).length;

    let timeToGreenMs = null;
    if (pass && firstGreenRun?.timestamp && firstTimestamp !== null) {
        const greenMs = Date.parse(firstGreenRun.timestamp);
        if (!Number.isNaN(greenMs)) {
            timeToGreenMs = Math.max(0, greenMs - firstTimestamp);
        }
    }

    const sessionDurationMs = typeof fallbackDurationMs === 'number'
        ? Math.max(0, fallbackDurationMs)
        : null;

    const parsedResult = {
        arm,
        harness      : detectedHarness || 'unknown',
        model        : detectedModel   || 'unknown',
        resolvedModel: transcriptModel,
        turns        : reportedTurns,
        costUsd      : reportedCostUsd,
        versions     : {
            harnessVersion  : detectedHarnessVer,
            frameworkVersion: versions.frameworkVersion !== undefined
                ? versions.frameworkVersion
                : resolveArmFrameworkVersion(arm, rootDir)
        },
        pass,
        timeToGreenMs,
        sessionDurationMs,
        totalTokens: {
            inputTokens,
            outputTokens,
            cachedTokens,
            total: reportedTotalTokens !== null ? reportedTotalTokens : (inputTokens + outputTokens)
        },
        toolCallsByServer,
        verificationFailures
    };

    if (recordedLaunchFail) {
        parsedResult.runOutcome    = 'launch_failure';
        parsedResult.launchFailure = recordedLaunchFail;
    }

    if (recordedRunMeta?.comparable === false) {
        parsedResult.comparable = false;
    }
    if (recordedRunMeta?.customCmd) {
        parsedResult.harness    = recordedRunMeta.harness || 'custom-cmd';
        parsedResult.comparable = false;
    }

    return parsedResult;
}

/**
 * @summary Strips host Neo/Antigravity/Claude session environment variables before clean-room execution.
 * @param {Object} [baseEnv=process.env]
 * @param {Object} [extraEnv={}]
 * @returns {Object}
 */
export function sanitizeCleanRoomEnv(baseEnv = process.env, extraEnv = {}) {
    const clean = {};

    for (const [key, value] of Object.entries(baseEnv || {})) {
        if (
            value === undefined ||
            key.startsWith('NEO_') ||
            key.startsWith('AGY_') ||
            key.startsWith('ANTIGRAVITY_') ||
            key.startsWith('GEMINI_CLI_') ||
            key.startsWith('SANDBOX_') ||
            key === 'GEMINI_SANDBOX_PROXY_COMMAND' ||
            key === 'SEATBELT_PROFILE' ||
            key === 'BUILD_SANDBOX' ||
            key === 'CLAUDECODE' ||
            key === 'CLAUDE_CODE_ENTRYPOINT' ||
            key === 'CLAUDE_CONFIG_DIR' ||
            key === 'CODEX_HOME'
        ) {
            continue;
        }
        clean[key] = value;
    }

    for (const [key, value] of Object.entries(extraEnv || {})) {
        if (value !== undefined) {
            clean[key] = String(value);
        }
    }

    return clean;
}

/**
 * @summary Probes a single TCP host/port pair with a bounded connect timeout.
 * @param {Number} port
 * @param {String} host
 * @param {Number} [timeoutMs=200]
 * @returns {Promise<Boolean>}
 */
function probeTcpHost(port, host, timeoutMs = 200) {
    return new Promise(resolve => {
        const socket = net.connect({port, host});
        let settled  = false;
        const done   = listening => {
            if (!settled) {
                settled = true;
                socket.destroy();
                resolve(listening);
            }
        };

        socket.setTimeout(timeoutMs);
        socket.once('connect', () => done(true));
        socket.once('timeout', () => done(false));
        socket.once('error',   () => done(false));
    });
}

/**
 * @summary Binds and closes a temporary server on `127.0.0.1` to verify or allocate a free TCP port.
 * @param {Number} port
 * @returns {Promise<Number>}
 */
function tryBindPort(port) {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.once('error', reject);
        srv.listen(port, '127.0.0.1', () => {
            const addr  = srv.address(),
                  bound = typeof addr === 'object' && addr ? addr.port : port;
            srv.close(err => err ? reject(err) : resolve(bound));
        });
    });
}

/**
 * @summary Checks whether a local TCP listener is accepting connections on `127.0.0.1` or `::1`.
 * @param {Number} port
 * @returns {Promise<Boolean>}
 */
export async function isPortListening(port) {
    const num = Number(port);
    if (!Number.isInteger(num) || num <= 0) return false;
    if (await probeTcpHost(num, '127.0.0.1')) return true;
    return probeTcpHost(num, '::1');
}

/**
 * @summary Returns `preferredPort` when free on localhost, otherwise allocates an ephemeral TCP port.
 * @param {Number} [preferredPort=0]
 * @returns {Promise<Number>}
 */
export async function allocateFreePort(preferredPort = 0) {
    const preferred = Number(preferredPort) || 0;
    if (preferred > 0 && !(await isPortListening(preferred))) {
        try {
            return await tryBindPort(preferred);
        } catch {}
    }
    return tryBindPort(0);
}

/**
 * @summary Copies only the selected harness's authentication files into a staged clean-room home directory.
 * Standalone discovery (`stageAuth: false`) and other harnesses never copy foreign credentials.
 * @param {Object} staged Result from `stageArmWorkspace`.
 * @param {Object} [options]
 * @param {String|null} [options.harness=null]
 * @param {Object} [options.baseEnv=process.env]
 * @returns {Promise<void>}
 */
export async function stageHarnessCredentials(staged, {harness = null, baseEnv = process.env} = {}) {
    if (!staged) return;
    const effectiveHostHome = baseEnv?.HOME || process.env.HOME || os.homedir();

    if (harness === 'codex' && staged.codexHomeDir) {
        const hostCodexDir      = baseEnv?.CODEX_HOME
            ? path.resolve(baseEnv.CODEX_HOME)
            : path.join(effectiveHostHome, '.codex');
        const hostCodexAuthPath = path.join(hostCodexDir, 'auth.json');
        if (await fs.pathExists(hostCodexAuthPath)) {
            const destCodexAuthPath = path.join(staged.codexHomeDir, 'auth.json');
            await fs.copy(hostCodexAuthPath, destCodexAuthPath);
            await fs.chmod(destCodexAuthPath, 0o600).catch(() => {});
        }
        return;
    }

    if (harness === 'gemini' && staged.geminiHomeDir) {
        const hostGeminiDir    = path.join(effectiveHostHome, '.gemini'),
              geminiHomeDotDir = path.join(staged.geminiHomeDir, '.gemini'),
              hostSettingsPath = path.join(hostGeminiDir, 'settings.json');
        await fs.ensureDir(geminiHomeDotDir);

        let preservedAuth = null;
        if (await fs.pathExists(hostSettingsPath)) {
            try {
                const hostSettings = await fs.readJson(hostSettingsPath);
                if (hostSettings?.security?.auth) {
                    preservedAuth = hostSettings.security.auth;
                }
            } catch {}
        }

        for (const authFile of ['oauth_creds.json', 'google_accounts.json', 'installation_id', 'state.json']) {
            const srcAuth = path.join(hostGeminiDir, authFile);
            if (await fs.pathExists(srcAuth)) {
                const destAuth = path.join(geminiHomeDotDir, authFile);
                await fs.copy(srcAuth, destAuth);
                await fs.chmod(destAuth, 0o600).catch(() => {});
            }
        }

        await fs.writeJson(
            path.join(geminiHomeDotDir, 'settings.json'),
            preservedAuth ? {security: {auth: preservedAuth}} : {},
            {spaces: 4}
        );
    }
}

/**
 * @summary Removes any staged authentication files from a clean-room workspace so retained (`--keep-stage`) stages never hold credentials.
 * @param {Object} staged Result from `stageArmWorkspace`.
 * @returns {Promise<void>}
 */
export async function cleanupStagedCredentials(staged) {
    if (!staged) return;
    if (staged.codexHomeDir) {
        await fs.remove(path.join(staged.codexHomeDir, 'auth.json')).catch(() => {});
    }
    if (staged.geminiHomeDir) {
        const geminiHomeDotDir = path.join(staged.geminiHomeDir, '.gemini');
        for (const authFile of ['oauth_creds.json', 'google_accounts.json', 'installation_id', 'state.json']) {
            await fs.remove(path.join(geminiHomeDotDir, authFile)).catch(() => {});
        }
        const stagedGeminiSettings = path.join(geminiHomeDotDir, 'settings.json');
        if (await fs.pathExists(stagedGeminiSettings)) {
            await fs.writeJson(stagedGeminiSettings, {}, {spaces: 4}).catch(() => {});
        }
    }
}

/**
 * @summary Stages an isolated clean-room copy of an arm workspace with collision-free dev, Neural Link and DevTools ports, and the
 * harness MCP configurations generated from the arm's declared servers (see {@link ARM_DECLARATIONS}).
 * An arm that operates an app (`stack`) also gets a staged copy of that app to serve, with its own `neo-config.json`;
 * `installDeps` then installs and builds the original first when it is not (see `prepareApp`).
 * Keeps discovery credential-free by default (`stageAuth = false`) and stages credentials only for the selected harness when requested.
 * @param {Object} options
 * @param {String} options.arm
 * @param {String} [options.stageRoot]
 * @param {Number} [options.appPort] Defaults to the port of the arm's `app`, else any free port
 * @param {Number} [options.nlPort]
 * @param {Number} [options.cdpPort] Of the browser an operate arm's tools attach to; any free port by default
 * @param {Boolean} [options.installDeps=true]
 * @param {String} [options.rootDir=ROOT_DIR]
 * @param {Object} [options.baseEnv=process.env]
 * @param {String|null} [options.harness=null]
 * @param {Boolean} [options.stageAuth=false]
 * @returns {Promise<{stageRoot: String, armDir: String, appDir: String, appPort: Number, nlPort: Number|null, nlEnv: Object<String, String>, cdpPort: Number|null, cdpUrl: String|null, appUrl: String, verifyLogPath: String}>}
 *   `appDir` is the folder the dev server runs in (`armDir` for an arm that builds). `nlEnv` holds the Neural Link port under each
 *   variable name the arm's declared MCP servers read it from; it is empty without a bridge. `cdpPort` and `cdpUrl` are `null` for an
 *   arm that builds. For an operate arm `appUrl` is the page with fixed targets, the one the runner opens.
 */
export async function stageArmWorkspace({
    arm,
    task        = null,
    stageRoot,
    appPort,
    nlPort,
    cdpPort,
    installDeps = true,
    rootDir     = ROOT_DIR,
    baseEnv     = process.env,
    harness     = null,
    stageAuth   = false
}) {
    const armDecl                                   = getArmDeclaration(arm),
          {app, neuralLink, stack, memoryMode}      = armDecl,
          resolvedTask                              = task || armDecl.task;

    if (!Object.hasOwn(TASK_DECLARATIONS, resolvedTask)) {
        throw new Error(`Unknown benchmark task: ${resolvedTask}. Expected one of: ${Object.keys(TASK_DECLARATIONS).join(', ')}`);
    }
    if (resolvedTask !== armDecl.task && !(armDecl.taskFamily && TASK_DECLARATIONS[resolvedTask].family === armDecl.taskFamily)) {
        throw new Error(`Arm ${arm} cannot run task ${resolvedTask}`);
    }

    let resolvedStageRoot = stageRoot
        ? path.resolve(stageRoot)
        : path.join(os.tmpdir(), `neo-agent-bench-${arm}-${Date.now()}`);

    if (!stageRoot && await fs.pathExists(resolvedStageRoot)) {
        resolvedStageRoot = `${resolvedStageRoot}-${Math.random().toString(36).slice(2, 7)}`;
    }

    await fs.ensureDir(resolvedStageRoot);

    if (memoryMode) {
        // Memory Core arms receive ONLY the task specification (`PROMPT.md`) staged at a neutral agent-facing path
        // (never the benchmark corpus, grader, seeder, or task-slug path), so the `nothing` control cannot leak fixtures or citations.
        const taskDecl         = TASK_DECLARATIONS[resolvedTask],
              promptPath       = taskDecl.promptPath,
              stagedPromptPath = taskDecl.stagedPromptPath || promptPath;
        await fs.copy(
            path.join(rootDir, promptPath),
            path.join(resolvedStageRoot, stagedPromptPath)
        );
    } else {
        await fs.copy(
            path.join(rootDir, 'agent-benchmarks/playwright.config.mjs'),
            path.join(resolvedStageRoot, 'agent-benchmarks/playwright.config.mjs')
        );
        await fs.copy(
            path.join(rootDir, 'agent-benchmarks/tasks'),
            path.join(resolvedStageRoot, 'agent-benchmarks/tasks')
        );
        await fs.copy(
            path.join(rootDir, 'agent-benchmarks/runner'),
            path.join(resolvedStageRoot, 'agent-benchmarks/runner')
        );
    }

    const srcArmDir = path.join(rootDir, 'agent-benchmarks/arms', arm),
          armDir    = path.join(resolvedStageRoot, 'agent-benchmarks/arms', arm);

    await fs.copy(srcArmDir, armDir, {
        filter: src => {
            const rel = path.relative(srcArmDir, src);
            if (!rel) return true;
            const firstSeg = rel.split(path.sep)[0];
            return firstSeg !== 'node_modules' && firstSeg !== '.agents';
        }
    });

    const rootNodeModules  = path.join(rootDir, 'node_modules'),
          stageNodeModules = path.join(resolvedStageRoot, 'node_modules');
    if (!memoryMode && await fs.pathExists(rootNodeModules) && !await fs.pathExists(stageNodeModules)) {
        await fs.ensureSymlink(rootNodeModules, stageNodeModules, 'dir');
    }

    // an arm that builds serves its own workspace, an arm that operates serves a copy of the app it operates
    let appDir = armDir;
    if (stack) {
        if (installDeps) {
            await prepareApp(stack, {rootDir});
        }
        appDir = await stageApp(stack, {rootDir, stageRoot: resolvedStageRoot});
    }

    let memoryDataRoot  = null,
        memoryWorkspace = null,
        seedSummary     = null;

    if (memoryMode) {
        memoryDataRoot = memoryMode === 'memory-core'
            ? path.join(resolvedStageRoot, '.memory-core-data')
            : null;
        seedSummary     = await seedMemoryCoreWorkspace({
            taskId    : resolvedTask,
            memoryMode,
            armDir,
            dataRoot  : memoryDataRoot
        });
        memoryWorkspace = seedSummary.workspace;
    }

    const resolvedAppPort = (app || stack) ? await allocateFreePort(appPort ?? app?.defaultPort ?? 0) : null,
          pkgJsonPath     = path.join(armDir, 'package.json'),
          agentsMdPath    = path.join(armDir, 'AGENTS.md');

    if (app && resolvedAppPort !== app.defaultPort) {
        const pkg = await fs.readJson(pkgJsonPath);
        pkg.scripts = {...pkg.scripts, [app.startScript]: app.startCommand.replaceAll('{port}', String(resolvedAppPort))};
        await fs.writeJson(pkgJsonPath, pkg, {spaces: 4});

        const agentsMd = await fs.readFile(agentsMdPath, 'utf8');
        await fs.writeFile(
            agentsMdPath,
            agentsMd.replaceAll(`http://localhost:${app.defaultPort}`, `http://localhost:${resolvedAppPort}`),
            'utf8'
        );
    }

    let resolvedNlPort = null;
    if (neuralLink) {
        resolvedNlPort = await allocateFreePort(nlPort ?? neuralLink.defaultPort);

        const neoConfigPath = path.join(appDir, neuralLink.neoConfigPath),
              neoConfig     = await fs.readJson(neoConfigPath);
        neoConfig.useAiClient   = neuralLink.useAiClient;
        neoConfig.neuralLinkUrl = `ws://127.0.0.1:${resolvedNlPort}`;
        await fs.writeJson(neoConfigPath, neoConfig, {spaces: 4});
    }

    const resolvedCdpPort = stack ? await allocateFreePort(cdpPort ?? 0) : null;

    for (const [configPath, content] of Object.entries(renderArmMcpConfigs(arm, {
        nlPort   : resolvedNlPort,
        cdpPort  : resolvedCdpPort,
        dataRoot : memoryDataRoot,
        workspace: memoryWorkspace
    }))) {
        await fs.outputFile(path.join(armDir, configPath), content, 'utf8');
    }

    if (installDeps) {
        const armPkg  = await fs.pathExists(pkgJsonPath) ? await fs.readJson(pkgJsonPath) : {},
              hasDeps = Object.keys(armPkg.dependencies || {}).length > 0 || Object.keys(armPkg.devDependencies || {}).length > 0;
        if (hasDeps) {
            await execFileAsync('npm', ['install', '--prefer-offline', '--no-audit', '--no-fund'], {
                cwd      : armDir,
                encoding : 'utf8',
                maxBuffer: 50 * 1024 * 1024,
                env      : sanitizeCleanRoomEnv(process.env)
            });
        }
    }

    // Isolate Gemini CLI and Codex CLI (`CODEX_HOME`) configuration inside `stageRoot` without copying host credentials by default.
    const geminiIsolationDir       = path.join(resolvedStageRoot, '.gemini-isolation'),
          geminiHomeDir            = path.join(geminiIsolationDir, 'home'),
          geminiHomeDotDir         = path.join(geminiHomeDir, '.gemini'),
          geminiSystemDefaultsPath = path.join(geminiIsolationDir, 'system-defaults.json'),
          geminiSystemSettingsPath = path.join(geminiIsolationDir, 'system-settings.json'),
          geminiTrustedFoldersPath = path.join(geminiIsolationDir, 'trustedFolders.json');

    await fs.ensureDir(geminiHomeDotDir);
    await fs.writeJson(path.join(geminiHomeDotDir, 'settings.json'), {}, {spaces: 4});
    await fs.writeJson(geminiSystemDefaultsPath, {}, {spaces: 4});
    await fs.writeJson(geminiSystemSettingsPath, {mcpServers: {}}, {spaces: 4});
    const realArmDir     = await fs.realpath(armDir),
          resolvedArmDir = path.resolve(armDir),
          trustedFolders = {
              [realArmDir]    : 'TRUST_FOLDER',
              [resolvedArmDir]: 'TRUST_FOLDER'
          };
    await fs.writeJson(geminiTrustedFoldersPath, trustedFolders, {spaces: 4});
    await fs.writeJson(path.join(geminiHomeDotDir, 'trustedFolders.json'), trustedFolders, {spaces: 4});

    const codexIsolationDir = path.join(resolvedStageRoot, '.codex-isolation'),
          codexHomeDir      = path.join(codexIsolationDir, 'codex-home');

    await fs.ensureDir(codexHomeDir);
    const codexTrustedPaths = Array.from(new Set([realArmDir, resolvedArmDir])),
          codexConfigLines  = [
              '# Auto-generated clean-room Codex user config (trusts only this staged benchmark arm)',
              ...codexTrustedPaths.flatMap(trustedPath => [
                  `[projects.${JSON.stringify(trustedPath)}]`,
                  'trust_level = "trusted"',
                  ''
              ])
          ];
    await fs.writeFile(path.join(codexHomeDir, 'config.toml'), codexConfigLines.join('\n'), 'utf8');

    const appUrl        = stack
              ? `http://127.0.0.1:${resolvedAppPort}${APPS[stack].path}?${FIXED_TARGETS_QUERY}`
              : (app ? `http://localhost:${resolvedAppPort}${app.urlPath}` : null),
          verifyLogPath = path.join(resolvedStageRoot, 'agent-benchmarks/results', `${arm}-verify-runs.jsonl`);

    const stagedResult = {
        stageRoot: resolvedStageRoot,
        task     : resolvedTask,
        armDir,
        appDir,
        appPort  : resolvedAppPort,
        nlPort   : resolvedNlPort,
        nlEnv    : Object.assign({}, ...resolveArmMcpServers(arm, {nlPort: resolvedNlPort}).map(server => server.env)),
        cdpPort  : resolvedCdpPort,
        cdpUrl   : resolvedCdpPort ? `http://127.0.0.1:${resolvedCdpPort}` : null,
        appUrl,
        memoryMode     : memoryMode ?? null,
        memoryDataRoot,
        memoryWorkspace,
        corpusSha      : seedSummary?.corpusSha ?? null,
        splitId        : seedSummary?.splitId ?? null,
        seedSummary,
        verifyLogPath,
        geminiIsolationDir,
        geminiHomeDir,
        geminiSystemDefaultsPath,
        geminiSystemSettingsPath,
        geminiTrustedFoldersPath,
        codexIsolationDir,
        codexHomeDir
    };

    if (stageAuth && harness) {
        await stageHarnessCredentials(stagedResult, {harness, baseEnv});
    }

    return stagedResult;
}

/**
 * @summary Builds the clean-room child process environment for a staged arm workspace, injecting isolated ports (the Neural Link
 * port under each variable of `staged.nlEnv`), the DevTools endpoint of an operate arm's browser as `AGENT_BENCH_CDP_URL`,
 * Gemini CLI and Codex CLI (`CODEX_HOME`) config paths, and container `--sandbox` forwarding while stripping host passthrough.
 * @param {Object} staged Result from `stageArmWorkspace`.
 * @param {Object} [baseEnv=process.env]
 * @returns {Object}
 */
export function buildCleanRoomChildEnv(staged, baseEnv = process.env) {
    const isolationDir = staged.geminiIsolationDir || (staged.geminiHomeDir ? path.dirname(staged.geminiHomeDir) : ''),
          nlEnv        = staged.nlEnv || {},
          sandboxMounts = [
              ...(isolationDir ? [`${isolationDir}:${isolationDir}:rw`] : []),
              ...(staged.memoryDataRoot ? [`${staged.memoryDataRoot}:${staged.memoryDataRoot}:rw`] : [])
          ],
          sandboxEnv   = [
              ...(staged.appPort !== null && staged.appPort !== undefined ? [`PORT=${staged.appPort}`] : []),
              ...Object.entries(nlEnv).map(([name, value]) => `${name}=${value}`),
              ...(staged.memoryDataRoot ? [`NEO_MC_DATA_ROOT=${staged.memoryDataRoot}`] : []),
              ...(staged.memoryWorkspace ? [`NEO_MC_WORKSPACE=${staged.memoryWorkspace}`] : []),
              ...(staged.geminiHomeDir ? [`GEMINI_CLI_HOME=${staged.geminiHomeDir}`] : []),
              ...(staged.geminiSystemDefaultsPath ? [`GEMINI_CLI_SYSTEM_DEFAULTS_PATH=${staged.geminiSystemDefaultsPath}`] : []),
              ...(staged.geminiSystemSettingsPath ? [`GEMINI_CLI_SYSTEM_SETTINGS_PATH=${staged.geminiSystemSettingsPath}`] : []),
              ...(staged.geminiTrustedFoldersPath ? [`GEMINI_CLI_TRUSTED_FOLDERS_PATH=${staged.geminiTrustedFoldersPath}`] : []),
              ...(staged.codexHomeDir ? [`CODEX_HOME=${staged.codexHomeDir}`] : [])
          ];

    return sanitizeCleanRoomEnv(baseEnv, {
        ...(staged.appPort !== null && staged.appPort !== undefined ? {PORT: String(staged.appPort)} : {}),
        ...nlEnv,
        ...(staged.memoryDataRoot ? {NEO_MC_DATA_ROOT: staged.memoryDataRoot} : {}),
        ...(staged.memoryWorkspace ? {NEO_MC_WORKSPACE: staged.memoryWorkspace} : {}),
        ...(staged.cdpUrl ? {AGENT_BENCH_CDP_URL: staged.cdpUrl} : {}),
        ...(staged.geminiHomeDir ? {GEMINI_CLI_HOME: staged.geminiHomeDir} : {}),
        ...(staged.geminiSystemDefaultsPath ? {GEMINI_CLI_SYSTEM_DEFAULTS_PATH: staged.geminiSystemDefaultsPath} : {}),
        ...(staged.geminiSystemSettingsPath ? {GEMINI_CLI_SYSTEM_SETTINGS_PATH: staged.geminiSystemSettingsPath} : {}),
        ...(staged.geminiTrustedFoldersPath ? {GEMINI_CLI_TRUSTED_FOLDERS_PATH: staged.geminiTrustedFoldersPath} : {}),
        ...(staged.codexHomeDir ? {CODEX_HOME: staged.codexHomeDir} : {}),
        ...(sandboxMounts.length > 0 ? {SANDBOX_MOUNTS: sandboxMounts.join(',')} : {}),
        SANDBOX_ENV                    : sandboxEnv.join(',')
    });
}

/**
 * @summary Runs `codex mcp list --json` inside the staged arm workspace without model calls and verifies
 * that the discovered MCP server list and the staged Neural Link port of every server with a declared `portEnv` match the arm's exact contract
 * (see {@link ARM_DECLARATIONS}).
 * Throws a `BENCHMARK_MCP_PREFLIGHT_FAILED` error naming `arm`, `expected`, and `observed` on any mismatch.
 * @param {Object} options
 * @param {String} options.arm
 * @param {String} options.armDir
 * @param {Number|String|null} [options.nlPort=null]
 * @param {Number|String|null} [options.cdpPort=null] The staged DevTools port of an operate arm: Playwright MCP's `--cdp-endpoint` carries it
 * @param {Object} [options.env=process.env]
 * @param {String} [options.codexBin='codex']
 * @param {Number} [options.timeoutMs=15000]
 * @returns {Promise<{ok: Boolean, arm: String, expected: String[], observed: String[], nlPort: String|null, servers: Object[]}>}
 */
export async function verifyCodexMcpPreflight({
    arm,
    armDir,
    nlPort    = null,
    cdpPort   = null,
    dataRoot  = null,
    workspace = null,
    env       = process.env,
    codexBin  = 'codex',
    timeoutMs = 15000
}) {
    const expected            = expectedArmMcpServers(arm),
          expectedDescriptors = expectedArmMcpDescriptors(arm, {nlPort, cdpPort, dataRoot, workspace}),
          declaredServers     = ARM_DECLARATIONS[arm].mcpServers;
    let stdout = '';

    try {
        const res = await execFileAsync(codexBin, ['mcp', 'list', '--json'], {
            cwd      : armDir,
            env,
            encoding : 'utf8',
            timeout  : timeoutMs,
            maxBuffer: 10 * 1024 * 1024
        });
        stdout = res.stdout || '';
    } catch (err) {
        const detail  = redactCredentials([err.stderr, err.stdout, err.message].filter(Boolean).join(' | ').trim()),
              failure = new Error(`Codex MCP preflight failed to execute for ${arm} (expected [${expected.join(', ')}]): ${detail}`);
        failure.code     = 'BENCHMARK_MCP_PREFLIGHT_FAILED';
        failure.arm      = arm;
        failure.expected = expected;
        failure.observed = [];
        throw failure;
    }

    let parsed;
    try {
        parsed = JSON.parse(stdout);
    } catch (err) {
        const failure = new Error(`Codex MCP preflight returned invalid JSON for ${arm} (expected [${expected.join(', ')}]): ${redactCredentials(stdout.slice(0, 300))}`);
        failure.code     = 'BENCHMARK_MCP_PREFLIGHT_FAILED';
        failure.arm      = arm;
        failure.expected = expected;
        failure.observed = [];
        throw failure;
    }

    if (!Array.isArray(parsed)) {
        const failure = new Error(`Codex MCP preflight returned non-array payload for ${arm} (expected [${expected.join(', ')}])`);
        failure.code     = 'BENCHMARK_MCP_PREFLIGHT_FAILED';
        failure.arm      = arm;
        failure.expected = expected;
        failure.observed = [];
        throw failure;
    }

    const enabledEntries = parsed.filter(entry => entry && typeof entry === 'object' && entry.enabled !== false),
          observed       = enabledEntries.map(entry => String(entry.name || '')),
          sortedExpected = [...expected].sort(),
          sortedObserved = [...observed].sort(),
          namesMatch     = sortedExpected.length === sortedObserved.length &&
              sortedExpected.every((name, idx) => name === sortedObserved[idx]);

    if (!namesMatch) {
        const failure = new Error(
            `Codex MCP preflight mismatch for ${arm}: expected [${expected.join(', ')}], observed [${observed.join(', ')}]`
        );
        failure.code     = 'BENCHMARK_MCP_PREFLIGHT_FAILED';
        failure.arm      = arm;
        failure.expected = expected;
        failure.observed = observed;
        throw failure;
    }

    const realArmDir     = await fs.realpath(armDir).catch(() => path.resolve(armDir)),
          resolvedArmDir = path.resolve(armDir);
    let observedNlPort = null;

    for (const [serverName, spec] of Object.entries(expectedDescriptors)) {
        const entry       = enabledEntries.find(item => item.name === serverName),
              transport   = entry?.transport || {},
              observedEnv = transport.env && typeof transport.env === 'object' && !Array.isArray(transport.env) ? transport.env : {},
              typeOk      = !transport.type || transport.type === spec.type,
              cmdOk       = transport.command === spec.command,
              argsOk      = Array.isArray(transport.args) &&
                  transport.args.length === spec.args.length &&
                  transport.args.every((arg, idx) => arg === spec.args[idx]),
              envVarsOk   = !Array.isArray(transport.env_vars) || transport.env_vars.length === 0;

        let cwdOk = transport.cwd === null || transport.cwd === undefined;
        if (!cwdOk && typeof transport.cwd === 'string') {
            const realTransportCwd = await fs.realpath(transport.cwd).catch(() => path.resolve(transport.cwd));
            cwdOk = path.resolve(transport.cwd) === resolvedArmDir || realTransportCwd === realArmDir;
        }

        let envOk = false;
        const {portEnv, dataRootEnv} = declaredServers[serverName];
        if (portEnv) {
            observedNlPort = observedEnv[portEnv] !== undefined ? String(observedEnv[portEnv]) : null;
            const envKeys = Object.keys(observedEnv);
            envOk = envKeys.length === 1 &&
                envKeys[0] === portEnv &&
                (nlPort !== null && nlPort !== undefined
                    ? observedNlPort === String(nlPort)
                    : /^\d+$/.test(String(observedNlPort || '')));
        } else if (dataRootEnv) {
            const observedDataRoot = observedEnv[dataRootEnv] !== undefined ? String(observedEnv[dataRootEnv]) : null;
            const envKeys          = Object.keys(observedEnv);
            envOk = envKeys.length === 1 &&
                envKeys[0] === dataRootEnv &&
                (dataRoot !== null && dataRoot !== undefined
                    ? observedDataRoot === String(dataRoot)
                    : Boolean(observedDataRoot));
        } else {
            envOk = Object.keys(observedEnv).length === 0;
        }

        if (!typeOk || !cmdOk || !argsOk || !cwdOk || !envVarsOk || !envOk) {
            const failure = new Error(
                `Codex MCP preflight descriptor mismatch for ${arm} (${serverName}): expected type=${JSON.stringify(spec.type)} command=${JSON.stringify(spec.command)} args=${JSON.stringify(spec.args)} env=${JSON.stringify(spec.env)}, observed type=${JSON.stringify(transport.type ?? null)} command=${JSON.stringify(transport.command)} args=${JSON.stringify(transport.args)} env=${redactCredentials(JSON.stringify(observedEnv))} cwd=${redactCredentials(JSON.stringify(transport.cwd ?? null))}`
            );
            failure.code     = 'BENCHMARK_MCP_PREFLIGHT_FAILED';
            failure.arm      = arm;
            failure.expected = expected;
            failure.observed = observed;
            throw failure;
        }
    }

    return {
        ok      : true,
        arm,
        expected,
        observed,
        nlPort  : observedNlPort,
        servers : enabledEntries
    };
}

/**
 * @summary Simulates the container inner-CLI environment and mounted host paths constructed by Gemini CLI v0.38.1
 * `packages/cli/src/utils/sandbox.ts` (`start_sandbox`) so tests can verify what the inner `gemini` process sees under `--sandbox`.
 * @param {Object} options
 * @param {String} options.workdir
 * @param {Object} [options.hostEnv={}]
 * @param {Boolean} [options.useCurrentUser=false]
 * @returns {{innerEnv: Object, mountedPathMap: Array<{from: String, to: String}>, resolveMountedHostPath: (containerPath: String) => String|null}}
 */
export function resolveGeminiSandboxInnerEnv({
    workdir,
    hostEnv        = {},
    useCurrentUser = false
}) {
    const resolvedWorkdir  = path.resolve(workdir),
          userHomeOnHost   = path.resolve(hostEnv.GEMINI_CLI_HOME || hostEnv.HOME || os.homedir()),
          userGeminiOnHost = path.join(userHomeOnHost, '.gemini'),
          tmpDirOnHost     = path.resolve(os.tmpdir()),
          mountedPathMap   = [
              {from: resolvedWorkdir, to: resolvedWorkdir},
              {from: userGeminiOnHost, to: '/home/node/.gemini'},
              ...(userGeminiOnHost !== '/home/node/.gemini' ? [{from: userGeminiOnHost, to: userGeminiOnHost}] : []),
              {from: tmpDirOnHost, to: tmpDirOnHost},
              ...(userHomeOnHost !== path.resolve(os.homedir()) ? [{from: userHomeOnHost, to: userHomeOnHost}] : [])
          ];

    if (hostEnv.SANDBOX_MOUNTS) {
        for (const rawMount of String(hostEnv.SANDBOX_MOUNTS).split(',')) {
            const trimmed = rawMount.trim();
            if (!trimmed) continue;
            const [from, to] = trimmed.split(':');
            if (from) {
                mountedPathMap.push({from: path.resolve(from), to: path.resolve(to || from)});
            }
        }
    }

    const innerEnv = {
        HOME   : useCurrentUser ? userHomeOnHost : '/home/node',
        SANDBOX: 'gemini-cli-sandbox-0'
    };

    for (const passthroughKey of [
        'GEMINI_CLI_TEST_VAR',
        'GEMINI_API_KEY',
        'GOOGLE_API_KEY',
        'GOOGLE_GEMINI_BASE_URL',
        'GOOGLE_VERTEX_BASE_URL',
        'GOOGLE_GENAI_USE_VERTEXAI',
        'GOOGLE_CLOUD_PROJECT',
        'GOOGLE_CLOUD_LOCATION',
        'GEMINI_MODEL',
        'TERM',
        'COLORTERM',
        'GEMINI_CLI_IDE_SERVER_PORT',
        'GEMINI_CLI_IDE_WORKSPACE_PATH',
        'TERM_PROGRAM'
    ]) {
        if (hostEnv[passthroughKey]) {
            innerEnv[passthroughKey] = String(hostEnv[passthroughKey]);
        }
    }

    if (hostEnv.SANDBOX_ENV) {
        for (const rawPair of String(hostEnv.SANDBOX_ENV).split(',')) {
            const pair = rawPair.trim();
            if (!pair) continue;
            const eqIdx = pair.indexOf('=');
            if (eqIdx <= 0) {
                throw new Error('SANDBOX_ENV must be a comma-separated list of key=value pairs');
            }
            innerEnv[pair.slice(0, eqIdx)] = pair.slice(eqIdx + 1);
        }
    }

    if (useCurrentUser) {
        innerEnv.HOME = userHomeOnHost;
    }

    const resolveMountedHostPath = containerPath => {
        if (!containerPath) return null;
        const resolved = path.resolve(containerPath);
        // Later volume mounts win if paths overlap, matching Docker/Podman mount precedence
        for (let i = mountedPathMap.length - 1; i >= 0; i--) {
            const {from, to} = mountedPathMap[i];
            if (resolved === to || resolved.startsWith(to + path.sep)) {
                return path.join(from, path.relative(to, resolved));
            }
        }
        return null;
    };

    return {innerEnv, mountedPathMap, resolveMountedHostPath};
}

/**
 * @summary Deep-merges plain objects following Gemini CLI v0.38.1 `settings.ts` scope precedence (`systemDefaults < user < workspace < system`),
 * shallow-merging `mcpServers` per server name (`MergeStrategy.SHALLOW_MERGE`), replacing arrays/primitives, and discarding file-based `admin`
 * settings in `computeMergedSettings` (`settings.ts#L365-L388`).
 * @param {Object[]} scopes
 * @param {Object} [remoteAdminSettings]
 * @returns {Object}
 */
function mergeGeminiSettingsScopes(scopes, remoteAdminSettings = undefined) {
    const mergePair = (target, source, depth = 0) => {
        if (!source || typeof source !== 'object' || Array.isArray(source)) return target;
        const out = {...target};
        for (const [key, val] of Object.entries(source)) {
            if (depth === 0 && key === 'mcpServers' && val && typeof val === 'object' && !Array.isArray(val)) {
                out.mcpServers = {
                    ...(out.mcpServers && typeof out.mcpServers === 'object' ? out.mcpServers : {}),
                    ...val
                };
            } else if (val && typeof val === 'object' && !Array.isArray(val) && out[key] && typeof out[key] === 'object' && !Array.isArray(out[key])) {
                out[key] = mergePair(out[key], val, depth + 1);
            } else if (val !== undefined) {
                out[key] = Array.isArray(val) ? [...val] : (val && typeof val === 'object' ? mergePair({}, val, depth + 1) : val);
            }
        }
        return out;
    };
    const merged = scopes.reduce((acc, scope) => mergePair(acc, scope, 0), {});

    // Gemini CLI v0.38.1 `LoadedSettings#computeMergedSettings` ignores all file-based `admin` settings and resets
    // `merged.admin` to schema defaults (`mcp.enabled: true`) overridden only by `_remoteAdminSettings?.admin`.
    const adminDefaults = {
        secureModeEnabled: false,
        extensions       : {enabled: true},
        mcp              : {enabled: true},
        skills           : {enabled: true}
    };
    merged.admin = mergePair(adminDefaults, remoteAdminSettings?.admin || {}, 1);
    return merged;
}

/**
 * @summary Evaluates the effective MCP server map Gemini CLI v0.38.1 constructs after merging `systemDefaults`, `user`,
 * trusted `workspace`, and `system` settings (discarding file-based `admin` settings per `settings.ts#L365-L388`) plus
 * `--allowed-mcp-server-names` / `mcp.allowed` / `mcp.excluded` filtering, either directly or inside the `--sandbox` container (`sandbox.ts`).
 * @param {Object} options
 * @param {String} options.armDir
 * @param {Object} [options.env=process.env]
 * @param {String[]} [options.cliArgs=[]]
 * @param {String} [options.defaultSystemSettingsPath]
 * @param {Boolean} [options.sandbox=false]
 * @param {Boolean} [options.useCurrentUser=false]
 * @param {String} [options.containerDefaultSystemSettingsPath='']
 * @param {Object} [options.remoteAdminSettings]
 * @returns {Promise<{mergedSettings: Object, mcpEnabled: Boolean, effectiveMcpServers: Object, effectiveEnv: Object}>}
 */
export async function resolveEffectiveGeminiMcpConfig({
    armDir,
    env                                = process.env,
    cliArgs                            = [],
    defaultSystemSettingsPath          = '',
    sandbox                            = false,
    useCurrentUser                     = false,
    containerDefaultSystemSettingsPath = '',
    remoteAdminSettings                = undefined
}) {
    const sandboxCtx   = sandbox ? resolveGeminiSandboxInnerEnv({workdir: armDir, hostEnv: env, useCurrentUser}) : null,
          effectiveEnv = sandboxCtx ? sandboxCtx.innerEnv : env;

    const readConfigJson = async (targetPath, {containerImageFallbackPath = ''} = {}) => {
        if (!targetPath) {
            if (containerImageFallbackPath && await fs.pathExists(containerImageFallbackPath)) {
                return fs.readJson(containerImageFallbackPath);
            }
            return {};
        }
        if (sandboxCtx) {
            const mappedHostPath = sandboxCtx.resolveMountedHostPath(targetPath);
            if (mappedHostPath && await fs.pathExists(mappedHostPath)) {
                return fs.readJson(mappedHostPath);
            }
            if (containerImageFallbackPath && await fs.pathExists(containerImageFallbackPath)) {
                return fs.readJson(containerImageFallbackPath);
            }
            return {};
        }
        return (await fs.pathExists(targetPath)) ? fs.readJson(targetPath) : {};
    };

    const effectiveHome       = effectiveEnv.GEMINI_CLI_HOME || effectiveEnv.HOME || os.homedir(),
          userSettingsPath    = path.join(effectiveHome, '.gemini', 'settings.json'),
          systemSettingsPath  = effectiveEnv.GEMINI_CLI_SYSTEM_SETTINGS_PATH || (sandbox ? '' : defaultSystemSettingsPath),
          systemDefaultsPath  = effectiveEnv.GEMINI_CLI_SYSTEM_DEFAULTS_PATH || (systemSettingsPath ? path.join(path.dirname(systemSettingsPath), 'system-defaults.json') : ''),
          trustedFoldersPath  = effectiveEnv.GEMINI_CLI_TRUSTED_FOLDERS_PATH || path.join(effectiveHome, '.gemini', 'trustedFolders.json'),
          workspaceConfigPath = path.join(armDir, '.gemini', 'settings.json');

    const [systemDefaults, userSettings, rawWorkspaceSettings, systemSettings, trustedFolders] = await Promise.all([
        readConfigJson(systemDefaultsPath),
        readConfigJson(userSettingsPath),
        readConfigJson(workspaceConfigPath),
        readConfigJson(systemSettingsPath, {containerImageFallbackPath: sandbox ? containerDefaultSystemSettingsPath : ''}),
        readConfigJson(trustedFoldersPath)
    ]);

    const realArmDir         = await fs.realpath(armDir).catch(() => path.resolve(armDir)),
          resolvedArmDir     = path.resolve(armDir),
          folderTrustEnabled = systemSettings?.security?.folderTrust?.enabled ?? userSettings?.security?.folderTrust?.enabled ?? false,
          isTrusted          = !folderTrustEnabled ||
              trustedFolders[realArmDir] === 'TRUST_FOLDER' ||
              trustedFolders[resolvedArmDir] === 'TRUST_FOLDER' ||
              trustedFolders[armDir] === 'TRUST_FOLDER',
          workspaceSettings  = isTrusted ? rawWorkspaceSettings : {};

    const mergedSettings = mergeGeminiSettingsScopes([systemDefaults, userSettings, workspaceSettings, systemSettings], remoteAdminSettings),
          mcpEnabled     = mergedSettings.admin?.mcp?.enabled ?? true;

    let cliAllowed = null;
    for (let i = 0; i < cliArgs.length; i++) {
        if (cliArgs[i] === '--allowed-mcp-server-names') {
            cliAllowed = cliAllowed || [];
            if (i + 1 < cliArgs.length && !cliArgs[i + 1].startsWith('-')) {
                cliAllowed.push(...cliArgs[i + 1].split(',').map(s => s.trim()).filter(Boolean));
                i++;
            }
        } else if (cliArgs[i].startsWith('--allowed-mcp-server-names=')) {
            cliAllowed = cliAllowed || [];
            cliAllowed.push(...cliArgs[i].slice('--allowed-mcp-server-names='.length).split(',').map(s => s.trim()).filter(Boolean));
        }
    }

    const rawServers   = mcpEnabled ? (mergedSettings.mcpServers || {}) : {},
          allowedNames = mcpEnabled ? (cliAllowed ?? mergedSettings.mcp?.allowed) : undefined,
          blockedNames = mcpEnabled ? (cliAllowed ? undefined : mergedSettings.mcp?.excluded) : undefined;

    const effectiveMcpServers = {};
    for (const [name, cfg] of Object.entries(rawServers)) {
        if (Array.isArray(allowedNames) && allowedNames.length > 0 && !allowedNames.includes(name)) continue;
        if (Array.isArray(blockedNames) && allowedNames !== cliAllowed && blockedNames.length > 0 && blockedNames.includes(name)) continue;
        effectiveMcpServers[name] = cfg;
    }

    return {mergedSettings, mcpEnabled, effectiveMcpServers, effectiveEnv};
}

/**
 * @summary Terminates any remaining local TCP listener on `port` and waits until the port is free.
 * @param {Number} port
 * @param {Number} [timeoutMs=3000]
 * @returns {Promise<void>}
 */
async function terminatePortListeners(port, timeoutMs = 3000) {
    const num = Number(port);
    if (!Number.isInteger(num) || num <= 0 || !(await isPortListening(num))) {
        return;
    }

    const signalListeners = async signal => {
        try {
            const {stdout} = await execFileAsync('lsof', ['-nP', `-iTCP:${num}`, '-sTCP:LISTEN', '-t']);
            const pids     = stdout
                .split('\n')
                .map(s => Number(s.trim()))
                .filter(pid => Number.isInteger(pid) && pid > 0 && pid !== process.pid);

            for (const pid of pids) {
                try { process.kill(-pid, signal); } catch {}
                try { process.kill(pid, signal); } catch {}
            }
        } catch {}
    };

    await signalListeners('SIGTERM');

    const deadline   = Date.now() + timeoutMs,
          escalateAt = Date.now() + Math.min(1000, Math.floor(timeoutMs / 2));
    let escalated    = false;

    while (Date.now() < deadline) {
        if (!(await isPortListening(num))) {
            return;
        }
        if (!escalated && Date.now() >= escalateAt) {
            escalated = true;
            await signalListeners('SIGKILL');
        }
        await new Promise(r => setTimeout(r, 50));
    }
}

/**
 * @summary Runs the acceptance suite of the arm's task (`verifySpec` in {@link TASK_DECLARATIONS}) against a running arm server,
 * records pass/fail and duration, and optionally appends a verification record (`recordType`) to `verifyLogPath`.
 * Rejects an arm whose task has no such suite: the runner scores it itself, from the page its agent operated.
 * @param {Object} options
 * @param {String} options.arm
 * @param {String} [options.url='http://localhost:8080']
 * @param {Number} [options.timeoutMs=15000]
 * @param {String|null} [options.verifyLogPath=null]
 * @param {String} [options.rootDir=ROOT_DIR]
 * @param {String} [options.recordType='benchmark_verification']
 * @returns {Promise<{type: String, timestamp: String, arm: String, pass: Boolean, durationMs: Number, output: String}>}
 */
export async function runArmVerification({
    arm,
    url           = 'http://localhost:8080',
    timeoutMs     = 15000,
    verifyLogPath = null,
    rootDir       = ROOT_DIR,
    recordType    = 'benchmark_verification'
}) {
    const {task}       = getArmDeclaration(arm),
          {verifySpec} = TASK_DECLARATIONS[task],
          start        = Date.now();

    if (!verifySpec) {
        throw new Error(`The ${task} task is scored by the runner, so ${arm} has no acceptance suite to verify against`);
    }

    let   pass  = false,
        output  = '';

    try {
        const {stdout, stderr} = await execFileAsync(
            'npx',
            [
                'playwright',
                'test',
                '-c',
                path.join(rootDir, 'agent-benchmarks/playwright.config.mjs'),
                path.join(rootDir, verifySpec)
            ],
            {
                cwd      : rootDir,
                encoding : 'utf8',
                maxBuffer: 20 * 1024 * 1024,
                env      : {
                    ...process.env,
                    AGENT_BENCH_URL       : url,
                    AGENT_BENCH_TIMEOUT_MS: String(timeoutMs)
                }
            }
        );

        pass   = true;
        output = [stdout, stderr].filter(Boolean).join('\n');
    } catch (error) {
        pass   = false;
        output = [error.stdout, error.stderr, error.message].filter(Boolean).join('\n');
    }

    const record = {
        type      : recordType,
        timestamp : new Date().toISOString(),
        arm,
        pass,
        durationMs: Date.now() - start,
        output
    };

    if (verifyLogPath) {
        await fs.ensureDir(path.dirname(verifyLogPath));
        const {output: _omitted, ...persistedRecord} = record;
        await fs.appendFile(verifyLogPath, JSON.stringify(persistedRecord) + '\n', 'utf8');
    }

    return record;
}

/**
 * @summary Reads recorded `benchmark_verification` runs from a JSONL verification log file if present.
 * @param {String} verifyLogPath
 * @returns {Promise<Array<{timestamp: String, arm: String, pass: Boolean, durationMs: Number}>>}
 */
export async function readVerificationRuns(verifyLogPath) {
    if (!verifyLogPath || !await fs.pathExists(verifyLogPath)) {
        return [];
    }
    const content = await fs.readFile(verifyLogPath, 'utf8');
    return content
        .split('\n')
        .map(l => l.trim())
        .filter(Boolean)
        .map(l => JSON.parse(l))
        .filter(r => r && typeof r.pass === 'boolean');
}

/**
 * @summary Builds the CLI binary, arguments, and resolved model string for launching a coding-agent harness.
 * Defaults to `'sonnet'` only for `'claude-code'` and omits `-m` when `model` is omitted on `'gemini'` or `'codex'`.
 * A Gemini launch allows exactly the MCP servers the arm declares (`__none__` for an arm with none).
 * @param {Object} options
 * @param {String} options.arm
 * @param {String} [options.harness='claude-code']
 * @param {String} [options.model]
 * @param {String} options.prompt
 * @param {Boolean} [options.sandbox=false]
 * @param {String|null} [options.cmd=null]
 * @returns {{spawnBin: String, spawnArgs: String[], resolvedModel: String}}
 */
export function buildAgentSpawnSpec({
    arm,
    harness  = 'claude-code',
    model,
    prompt,
    sandbox  = false,
    cmd      = null,
    codexBin = 'codex'
}) {
    const resolvedModel = model !== undefined
        ? model
        : (harness === 'claude-code' ? 'sonnet' : '');

    if (cmd) {
        return {spawnBin: '/bin/sh', spawnArgs: ['-c', cmd], resolvedModel};
    }

    if (harness === 'codex') {
        return {
            spawnBin : codexBin || 'codex',
            spawnArgs: ['exec', '--json', '--dangerously-bypass-approvals-and-sandbox', ...(resolvedModel ? ['-m', resolvedModel] : []), prompt],
            resolvedModel
        };
    }

    if (harness === 'gemini') {
        const allowedMcpServers = expectedArmMcpServers(arm),
              allowedMcp        = ['--allowed-mcp-server-names', allowedMcpServers.length > 0 ? allowedMcpServers.join(',') : '__none__'];

        return {
            spawnBin : 'gemini',
            spawnArgs: [
                '-p', prompt,
                ...(resolvedModel ? ['-m', resolvedModel] : []),
                '--output-format', 'stream-json',
                '--approval-mode', 'yolo',
                '-e', 'none',
                ...(sandbox ? ['--sandbox'] : []),
                ...allowedMcp
            ],
            resolvedModel
        };
    }

    return {
        spawnBin : 'claude',
        spawnArgs: [
            '-p', prompt,
            '--model', resolvedModel || 'sonnet',
            '--output-format', 'stream-json',
            '--verbose',
            '--mcp-config', './.mcp.json',
            '--strict-mcp-config',
            '--setting-sources', 'project,local',
            '--permission-mode', 'bypassPermissions',
            '--no-chrome'
        ],
        resolvedModel: resolvedModel || 'sonnet'
    };
}

/**
 * @summary Loads the checker module a task declares, which scores the page an agent operated (see {@link TASK_DECLARATIONS}).
 * @param {String} task A key of {@link TASK_DECLARATIONS}
 * @param {String} [rootDir=ROOT_DIR]
 * @returns {Promise<{checkOperateEndState: function({page: Object, stack: String}): Promise<Object>, readGridState: function(Object, String): Promise<Object>}>}
 */
function loadChecker(task, rootDir = ROOT_DIR) {
    return import(pathToFileURL(path.join(rootDir, TASK_DECLARATIONS[task].checker)).href);
}

/**
 * @summary Opens the browser session of an operate run: serves the staged app, launches one headless Chromium on the staged DevTools
 * port, opens the app page with fixed targets, and waits until its grid is up. Closes what it opened when one of the steps fails.
 * @param {Object} options
 * @param {Object} options.staged Result from `stageArmWorkspace`
 * @param {String} options.stack The stack of the app, a key of `APPS`
 * @param {{readGridState: function(Object, String): Promise<Object>}} options.checker The checker module of the task
 * @param {Object} options.env The environment of the dev server
 * @param {Number} [options.gridTimeoutMs=30000]
 * @returns {Promise<{server: Object, context: Object, page: Object}>} The dev server process, the browser's one context, and the app page
 */
async function openOperateSession({staged, stack, checker, env, gridTimeoutMs = 30000}) {
    const session = {server: null, context: null, page: null};

    try {
        session.server  = await startServer(stack, {cwd: staged.appDir, port: staged.appPort, env});
        session.context = await launchBrowser({cdpPort: staged.cdpPort});
        session.page    = await openAppPage(session.context, staged.appUrl);

        const deadline = Date.now() + gridTimeoutMs;

        while ((await checker.readGridState(session.page, stack)).gridRowCount === null) {
            if (Date.now() > deadline) {
                throw new Error(`The ${stack} app is open at ${staged.appUrl}, but its grid did not come up within ${gridTimeoutMs} ms`);
            }
            await new Promise(resolve => setTimeout(resolve, 100));
        }
    } catch (error) {
        await closeOperateSession(session);
        throw error;
    }

    return session;
}

/**
 * @summary Closes the browser of an operate run, and stops the dev server with everything it started.
 * @param {{server?: Object|null, context?: Object|null}} session From `openOperateSession`, possibly half opened
 * @returns {Promise<void>}
 */
async function closeOperateSession({server, context}) {
    await context?.close().catch(() => {});
    await stopServer(server);
}

/**
 * @summary Scores an operate run: reads its end state and its operation journal from the page the agent operated and returns the
 * `benchmark_verification` record for the run's verify log, where `pass` means every operation of the task passed and the journal's
 * `sequence` passed too. A page the agent closed cannot be read: it scores no operation and the record carries the reason as `error`.
 * @param {Object} options
 * @param {String} options.arm
 * @param {String} options.stack
 * @param {{page: Object}} options.session From `openOperateSession`
 * @param {{checkOperateEndState: function({page: Object, stack: String}): Promise<Object>}} options.checker The checker module of the task
 * @returns {Promise<{type: String, timestamp: String, arm: String, pass: Boolean, score: Number, results: Object, sequence?: Object, durationMs: Number, error?: String}>}
 */
async function scoreOperateRun({arm, stack, session, checker}) {
    const start = Date.now();
    let verdict;

    try {
        verdict = await checker.checkOperateEndState({page: session.page, stack});
    } catch (error) {
        verdict = {results: {}, passed: 0, total: 0, score: 0, error: redactCredentials(error.message)};
    }

    return {
        type      : 'benchmark_verification',
        timestamp : new Date().toISOString(),
        arm,
        pass      : !verdict.error && verdict.passed === verdict.total && verdict.sequence.pass,
        score     : verdict.score,
        results   : verdict.results,
        sequence  : verdict.sequence,
        durationMs: Date.now() - start,
        ...(verdict.error ? {error: verdict.error} : {})
    };
}

/**
 * @summary Executes one benchmark arm end-to-end inside an isolated clean-room workspace and returns parsed telemetry.
 * A build arm is verified by its agent (`--verify-arm`, optionally again after it exits). An operate arm gets a browser: the runner
 * serves the staged app, opens it headless with a DevTools port (`AGENT_BENCH_CDP_URL` in the agent's environment, and the endpoint
 * its MCP server attaches to), and scores the page itself once the agent exits, appending the verdict to the arm's verify log.
 * For either, the telemetry records the agent's `exit` as `{code, signal, timedOut}`, and the run passes only when its checks pass
 * and the agent left cleanly: code 0, no signal, no timeout. Any other exit leaves `pass` false and `timeToGreenMs` `null`.
 * @param {Object} options
 * @param {String} options.arm
 * @param {String} [options.harness='claude-code']
 * @param {String} [options.model] Defaults to `'sonnet'` for `'claude-code'`; omitted for `'gemini'` and `'codex'` so each CLI selects its own default.
 * @param {String|null} [options.cmd=null]
 * @param {String} [options.outDir]
 * @param {Number} [options.timeoutMs=900000]
 * @param {Number} [options.appPort]
 * @param {Number} [options.nlPort]
 * @param {Number} [options.cdpPort]
 * @param {Boolean} [options.keepStage=false]
 * @param {Boolean} [options.installDeps=true]
 * @param {Boolean} [options.sandbox=false]
 * @param {Boolean} [options.postExitVerify=false]
 * @param {Number} [options.postExitStartupTimeoutMs=15000]
 * @param {Number} [options.postExitVerifyTimeoutMs=15000]
 * @returns {Promise<{telemetry: Object, transcriptPath: String, verifyLogPath: String, postExitVerifyLogPath: String|null}>}
 */
export async function runCleanRoomArm({
    arm,
    task                     = null,
    harness                  = 'claude-code',
    model                    = undefined,
    cmd                      = null,
    outDir                   = path.join(ROOT_DIR, 'agent-benchmarks/results'),
    timeoutMs                = 900000,
    appPort,
    nlPort,
    cdpPort,
    keepStage                = false,
    installDeps              = true,
    sandbox                  = false,
    postExitVerify           = false,
    postExitStartupTimeoutMs = 15000,
    postExitVerifyTimeoutMs  = 15000,
    baseEnv                  = process.env,
    codexBin                 = 'codex'
}) {
    if (harness === 'codex' && cmd) {
        const overrideErr = new Error(
            `Unverified --cmd override cannot produce a comparable Codex benchmark result for ${arm}; use --codex-bin so verifyCodexMcpPreflight validates the effective CLI configuration.`
        );
        overrideErr.code = 'BENCHMARK_UNVERIFIED_CODEX_OVERRIDE';
        overrideErr.arm  = arm;
        throw overrideErr;
    }

    const resolvedOutDir           = path.resolve(ROOT_DIR, outDir),
          transcriptPath           = path.join(resolvedOutDir, `${arm}-transcript.jsonl`),
          outVerifyLogPath         = path.join(resolvedOutDir, `${arm}-verify-runs.jsonl`),
          outPostExitVerifyLogPath = path.join(resolvedOutDir, `${arm}-post-exit-verify.jsonl`);

    const staged                              = await stageArmWorkspace({arm, task, appPort, nlPort, cdpPort, installDeps, baseEnv, harness, stageAuth: false}),
          armDecl                             = ARM_DECLARATIONS[arm],
          {stack, memoryMode, packageVersion} = armDecl,
          resolvedTask                        = staged.task,
          stagedTranscriptPath                = path.join(staged.stageRoot, `${arm}-live-transcript.jsonl`),
          prompt                              = buildArmPrompt(arm, resolvedTask),
          childEnv                            = buildCleanRoomChildEnv(staged, baseEnv);

    const {spawnBin, spawnArgs} = buildAgentSpawnSpec({
        arm,
        harness,
        model,
        prompt,
        sandbox,
        cmd,
        codexBin
    });

    let child             = null,
        runnerServerProc  = null,
        session           = null,
        writeChain        = Promise.resolve(),
        stdoutBuf         = '',
        stderrBuf         = '',
        sawAgentEvent     = false,
        lastErrorLine     = '',
        childExitCode     = null,
        childExitSignal   = null,
        childTimedOut     = false;

    const processLine = rawLine => {
        const trimmed = rawLine.trim();
        if (!trimmed) return;
        try {
            const parsed = JSON.parse(trimmed);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                if (isAgentTranscriptEvent(parsed)) {
                    sawAgentEvent = true;
                } else if (parsed.type === 'turn.failed' && parsed.error?.message) {
                    lastErrorLine = redactCredentials(String(parsed.error.message));
                } else if (parsed.type === 'error' && (parsed.message || parsed.error?.message)) {
                    lastErrorLine = redactCredentials(String(parsed.message || parsed.error.message));
                } else if (parsed.type === 'item.completed' && parsed.item?.type === 'error' && parsed.item?.message) {
                    lastErrorLine = redactCredentials(String(parsed.item.message));
                } else if (parsed.is_error && (parsed.result || parsed.error)) {
                    lastErrorLine = redactCredentials(String(parsed.result || parsed.error));
                }
                if (!parsed.timestamp && !parsed.created_at) {
                    parsed.timestamp = new Date().toISOString();
                }
                const safeRecord = redactDiagnosticValue(parsed),
                      outLine    = JSON.stringify(safeRecord) + '\n';
                writeChain = writeChain.then(() => fs.appendFile(stagedTranscriptPath, outLine, 'utf8'));
            }
        } catch {}
    };

    try {
        // Gate Codex launches on credential-free, non-model `codex mcp list --json` discovery BEFORE touching `resolvedOutDir` or staging credentials
        if (harness === 'codex') {
            await verifyCodexMcpPreflight({
                arm,
                armDir   : staged.armDir,
                nlPort   : staged.nlPort,
                cdpPort  : staged.cdpPort,
                dataRoot : staged.memoryDataRoot,
                workspace: staged.memoryWorkspace,
                env      : childEnv,
                codexBin : spawnBin
            });
        }

        if (!cmd && (harness === 'codex' || harness === 'gemini')) {
            await stageHarnessCredentials(staged, {harness, baseEnv});
        }

        // an operate arm's app is served and open in a browser before its agent starts, and the runner scores that page once the agent is done
        const checker = stack ? await loadChecker(resolvedTask) : null;
        if (stack) {
            session = await openOperateSession({staged, stack, checker, env: sanitizeCleanRoomEnv(baseEnv)});
        }

        const initialTranscript = cmd
            ? JSON.stringify({
                type      : 'benchmark_run_metadata',
                arm,
                harness   : 'custom-cmd',
                customCmd : true,
                comparable: false
            }) + '\n'
            : '';
        await fs.writeFile(stagedTranscriptPath, initialTranscript, 'utf8');

        child = spawn(spawnBin, spawnArgs, {
            cwd     : staged.armDir,
            detached: true,
            stdio   : ['ignore', 'pipe', 'pipe'],
            env     : childEnv
        });

        await new Promise((resolve, reject) => {
            let settled = false;
            const timer = setTimeout(() => {
                if (!settled) {
                    settled       = true;
                    childTimedOut = true;
                    try { process.kill(-child.pid, 'SIGTERM'); } catch {}
                    resolve();
                }
            }, timeoutMs);

            child.stdout.on('data', chunk => {
                stdoutBuf += chunk.toString('utf8');
                const parts = stdoutBuf.split('\n');
                stdoutBuf   = parts.pop() || '';
                for (const line of parts) {
                    processLine(line);
                }
            });

            child.stderr.on('data', chunk => {
                stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(-16384);
            });

            child.once('error', err => {
                clearTimeout(timer);
                if (!settled) {
                    settled = true;
                    const wrapped = new Error(`Failed to spawn CLI "${spawnBin}" for ${arm}: ${redactCredentials(err.message)}`);
                    wrapped.code  = err.code || 'BENCHMARK_CLI_SPAWN_ERROR';
                    reject(wrapped);
                }
            });

            child.once('exit', (code, signal) => {
                clearTimeout(timer);
                childExitCode   = code;
                childExitSignal = signal || null;
                if (!settled) {
                    settled = true;
                    setTimeout(() => {
                        child.stdout?.destroy();
                        child.stderr?.destroy();
                        resolve();
                    }, 50);
                }
            });
        });

        if (stdoutBuf.trim()) {
            processLine(stdoutBuf);
            stdoutBuf = '';
        }
        await writeChain;

        const exit                 = {code: childExitCode, signal: childExitSignal, timedOut: childTimedOut},
              exitedUnsuccessfully = childTimedOut || childExitSignal !== null || (childExitCode !== null && childExitCode !== 0),
              isLaunchFailure      = !sawAgentEvent && exitedUnsuccessfully;

        if (isLaunchFailure) {
            const rawDiag = [
                lastErrorLine,
                stderrBuf.trim().split('\n').slice(-8).join(' | '),
                childTimedOut ? `CLI timed out before first agent event after ${timeoutMs}ms` : ''
            ].filter(Boolean).join(' — ');
            const launchRecord = {
                type      : 'benchmark_launch_failure',
                timestamp : new Date().toISOString(),
                arm,
                harness,
                exitCode  : childExitCode,
                signal    : childExitSignal,
                diagnostic: redactCredentials(rawDiag || `CLI exited before first agent event (code=${childExitCode}, signal=${childExitSignal})`).slice(0, 1000)
            };
            await fs.appendFile(stagedTranscriptPath, JSON.stringify(launchRecord) + '\n', 'utf8');
        }

        // The runner is the verifier of operate and Memory Core arms: its verdict goes where `--verify-arm` records go
        let memoryCoreGrading = null;
        if (session && !isLaunchFailure) {
            await fs.ensureDir(path.dirname(staged.verifyLogPath));
            await fs.appendFile(staged.verifyLogPath, JSON.stringify(await scoreOperateRun({arm, stack, session, checker})) + '\n', 'utf8');
        } else if (memoryMode && !isLaunchFailure) {
            const liveTranscript = await fs.readFile(stagedTranscriptPath, 'utf8');
            memoryCoreGrading    = await gradeMemoryCoreRun({
                taskId        : resolvedTask,
                arm,
                memoryMode,
                armDir        : staged.armDir,
                transcriptText: liveTranscript,
                dataRoot      : staged.memoryDataRoot,
                corpusSha     : staged.corpusSha
            });
            await fs.ensureDir(path.dirname(staged.verifyLogPath));
            await fs.appendFile(staged.verifyLogPath, JSON.stringify({
                type            : 'benchmark_verification',
                timestamp       : new Date().toISOString(),
                arm,
                task            : resolvedTask,
                pass            : memoryCoreGrading.pass,
                score           : memoryCoreGrading.score,
                passed          : memoryCoreGrading.passed,
                total           : memoryCoreGrading.total,
                stages          : memoryCoreGrading.stages,
                assertions      : memoryCoreGrading.assertions,
                stage2Diagnostic: memoryCoreGrading.stage2Diagnostic,
                corpusSha       : staged.corpusSha,
                splitId         : staged.splitId,
                durationMs      : memoryCoreGrading.durationMs
            }) + '\n', 'utf8');
        }

        // Replace previous trial files in `resolvedOutDir` ONLY after admission and CLI spawn have succeeded
        await fs.ensureDir(resolvedOutDir);
        await fs.copy(stagedTranscriptPath, transcriptPath, {overwrite: true});
        await fs.remove(outVerifyLogPath);
        await fs.remove(outPostExitVerifyLogPath);

        const verificationRuns = await readVerificationRuns(staged.verifyLogPath);
        if (await fs.pathExists(staged.verifyLogPath)) {
            await fs.copy(staged.verifyLogPath, outVerifyLogPath, {overwrite: true});
        }

        const rawTranscript = await fs.readFile(transcriptPath, 'utf8'),
              telemetry     = parseTranscriptTelemetry(rawTranscript, {
                  arm,
                  versions: {
                      frameworkVersion: resolveArmFrameworkVersion(arm, staged.stageRoot)
                  },
                  verificationRuns
              });

        telemetry.exit = exit;

        if (memoryMode) {
            telemetry.memoryCore = {
                taskId               : resolvedTask,
                memoryMode,
                packageVersion       : packageVersion ?? null,
                corpusSha            : staged.corpusSha ?? null,
                splitId              : staged.splitId ?? null,
                unsupportedModalities: armDecl.unsupportedModalities ? [...armDecl.unsupportedModalities] : [],
                grading              : memoryCoreGrading
            };
        }

        // an agent that did not leave cleanly has not completed the task, however its checks came out
        if (exitedUnsuccessfully) {
            telemetry.pass          = false;
            telemetry.timeToGreenMs = null;
        }

        telemetry.runOutcome    = telemetry.launchFailure
            ? 'launch_failure'
            : (telemetry.pass ? 'passed' : 'task_failed');
        telemetry.launchFailure = telemetry.launchFailure || null;

        if (telemetry.harness === 'unknown' && harness) {
            telemetry.harness = cmd ? 'custom-cmd' : harness;
        }
        if (telemetry.model === 'unknown' && model) {
            telemetry.model = model;
        }
        if (!telemetry.versions.harnessVersion && !cmd && (spawnBin === codexBin || spawnBin === 'codex' || spawnBin === 'gemini' || spawnBin === 'claude')) {
            try {
                const {stdout} = await execFileAsync(spawnBin, ['--version'], {encoding: 'utf8', env: childEnv});
                const trimmed  = stdout.trim().split('\n')[0]?.trim();
                if (trimmed) telemetry.versions.harnessVersion = trimmed;
            } catch {}
        }

        // no workspace app to check again after an operate or Memory Core arm: scored by the runner on exit
        const postExit = postExitVerify && Boolean(armDecl.app);

        if (postExit && !telemetry.launchFailure) {
            let listening             = await isPortListening(staged.appPort),
                serverStartedByRunner = false;

            if (!listening) {
                const devScriptArgs = ['run', ARM_DECLARATIONS[arm].app.startScript];

                runnerServerProc = spawn('npm', devScriptArgs, {
                    cwd     : staged.armDir,
                    detached: true,
                    stdio   : 'ignore',
                    env     : childEnv
                });
                runnerServerProc.on('error', () => {});
                runnerServerProc.unref();
                serverStartedByRunner = true;

                const startupDeadline = Date.now() + postExitStartupTimeoutMs;
                while (Date.now() < startupDeadline) {
                    if (await isPortListening(staged.appPort)) {
                        listening = true;
                        break;
                    }
                    await new Promise(r => setTimeout(r, 250));
                }
            }

            if (listening) {
                const postRun = await runArmVerification({
                    arm,
                    url          : staged.appUrl,
                    timeoutMs    : postExitVerifyTimeoutMs,
                    verifyLogPath: outPostExitVerifyLogPath,
                    rootDir      : staged.stageRoot,
                    recordType   : 'runner_post_exit_verification'
                });
                telemetry.postExitVerification = {
                    type      : 'runner_post_exit_verification',
                    ran       : true,
                    pass      : postRun.pass,
                    durationMs: postRun.durationMs,
                    timestamp : postRun.timestamp,
                    serverStartedByRunner
                };
            } else {
                const skippedRecord = {
                    type      : 'runner_post_exit_verification',
                    timestamp : new Date().toISOString(),
                    arm,
                    ran       : false,
                    pass      : null,
                    durationMs: null,
                    serverStartedByRunner,
                    reason    : 'server-not-listening'
                };
                await fs.ensureDir(path.dirname(outPostExitVerifyLogPath));
                await fs.appendFile(outPostExitVerifyLogPath, JSON.stringify(skippedRecord) + '\n', 'utf8');
                telemetry.postExitVerification = skippedRecord;
            }
        } else {
            telemetry.postExitVerification = null;
        }

        return {
            telemetry,
            transcriptPath,
            verifyLogPath        : outVerifyLogPath,
            postExitVerifyLogPath: postExit ? outPostExitVerifyLogPath : null
        };
    } finally {
        if (session) {
            await closeOperateSession(session);
        }
        if (runnerServerProc?.pid) {
            try { process.kill(-runnerServerProc.pid, 'SIGTERM'); } catch {}
        }
        if (child?.pid) {
            try { process.kill(-child.pid, 'SIGTERM'); } catch {}
        }
        try {
            await execFileAsync('pkill', ['-TERM', '-f', staged.stageRoot]);
        } catch {}
        if (staged.appPort) {
            await terminatePortListeners(staged.appPort);
        }
        if (staged.nlPort) {
            await terminatePortListeners(staged.nlPort);
        }
        if (staged.cdpPort) {
            await terminatePortListeners(staged.cdpPort);
        }
        await cleanupStagedCredentials(staged);
        if (!keepStage) {
            await fs.remove(staged.stageRoot);
        }
    }
}

/**
 * @summary Builds a structured comparison report object across the supplied comparable arm telemetry entries.
 * `task` names the tasks all the supplied arms ran, comparable or not: the build task for an arm no declaration knows
 * (a replayed transcript) and when there is none.
 * @param {Array<Object>} armResults
 * @returns {{generatedAt: String, task: String, arms: Array<Object>}}
 */
export function buildComparisonReport(armResults = []) {
    const tasks = [...new Set(armResults.map(entry =>
        entry?.memoryCore?.taskId ||
        (Object.hasOwn(ARM_DECLARATIONS, entry?.arm) ? ARM_DECLARATIONS[entry.arm].task : BUILD_TASK)
    ))];

    return {
        generatedAt: new Date().toISOString(),
        task       : tasks.length > 0 ? tasks.join(', ') : BUILD_TASK,
        arms       : armResults
            .filter(entry => entry?.comparable !== false)
            .map(entry => redactDiagnosticValue(entry))
    };
}

/**
 * @summary Formats an arm comparison report as a Markdown table including harness, model, and framework versions.
 * @param {{generatedAt: String, task: String, arms: Array<Object>}} report
 * @returns {String}
 */
export function formatComparisonMarkdown(report) {
    const header = [
        `# Coding-Agent Benchmark Report — \`${report.task}\``,
        '',
        `Generated: \`${report.generatedAt}\``,
        '',
        '| Arm | Harness | Model | Framework | Pass | Time to Green (ms) | Total Tokens | Docs/KB Queries | Neural Link Calls | File Edits | Shell/Test Runs | Verification Failures |',
        '|---|---|---|---|---|---|---|---|---|---|---|---|'
    ];

    const rows = (report.arms || []).map(entry => {
        const tc          = entry.toolCallsByServer || {},
              timeToGreen = entry.timeToGreenMs === null || entry.timeToGreenMs === undefined ? 'N/A' : entry.timeToGreenMs,
              framework   = entry.versions?.frameworkVersion || 'unknown',
              // the model that ran is the transcript's; a flag no transcript confirmed is marked, as in the summary
              model       = entry.resolvedModel ?? (entry.model && entry.model !== 'unknown' ? `${entry.model} (requested)` : 'unknown'),
              outcome     = entry.launchFailure || entry.runOutcome === 'launch_failure'
                  ? 'LAUNCH_FAILURE'
                  : (entry.pass ? 'PASS' : 'FAIL');
        return `| \`${entry.arm}\` | \`${entry.harness || 'unknown'}\` | \`${model}\` | \`${framework}\` | ${outcome} | ${timeToGreen} | ${entry.totalTokens?.total ?? 0} | ${tc.docsKbQueries ?? 0} | ${tc.neuralLinkRuntimeCalls ?? 0} | ${tc.fileEdits ?? 0} | ${tc.shellTestRuns ?? 0} | ${entry.verificationFailures ?? 0} |`;
    });

    return [...header, ...rows, ''].join('\n');
}

/**
 * @summary Persists JSON + Markdown comparison reports to `outDir` and prints the Markdown table.
 * @param {Array<Object>} armResults
 * @param {String} outDir
 * @returns {Promise<{report: Object, markdown: String, jsonPath: String, mdPath: String}>}
 */
async function writeComparisonReport(armResults, outDir) {
    const report   = buildComparisonReport(armResults),
          markdown = formatComparisonMarkdown(report);

    await fs.ensureDir(outDir);
    const stamp    = report.generatedAt.replace(/[:.]/g, '-'),
          jsonPath = path.join(outDir, `agent-benchmark-${stamp}.json`),
          mdPath   = path.join(outDir, `agent-benchmark-${stamp}.md`);

    await fs.writeJson(jsonPath, report, {spaces: 2});
    await fs.writeFile(mdPath, markdown, 'utf8');
    console.log(markdown);

    return {report, markdown, jsonPath, mdPath};
}

/**
 * @summary CLI entrypoint for verifying an arm, running clean-room benchmark arms (`--run-arm` / `--run-all`),
 * or aggregating transcript telemetry (`--from-transcript` / the `transcriptFlag` of each arm, e.g. `--arm-a-transcript`) into JSON + Markdown reports.
 * `--run-all` and the default arms of `--preflight-codex` are the arms of one task: `--task <name>`, the build task by default.
 */
async function main() {
    const args    = process.argv.slice(2),
          getFlag = name => {
              const idx = args.indexOf(name);
              return idx > -1 ? args[idx + 1] : null;
          },
          getAllFlags = name => {
              const values = [];
              for (let i = 0; i < args.length; i++) {
                  if (args[i] === name && args[i + 1]) {
                      values.push(args[i + 1]);
                  }
              }
              return values;
          },
          verifyArm  = getFlag('--verify-arm'),
          url        = getFlag('--url') || 'http://localhost:8080',
          outDir     = path.resolve(ROOT_DIR, getFlag('--out-dir') || 'agent-benchmarks/results'),
          harnessOpt      = getFlag('--harness'),
          modelOpt        = getFlag('--model'),
          explicitTaskOpt = getFlag('--task'),
          taskOpt         = explicitTaskOpt || BUILD_TASK;

    if (!Object.hasOwn(TASK_DECLARATIONS, taskOpt)) {
        console.error(`--task takes one of ${Object.keys(TASK_DECLARATIONS).join(', ')}, got '${taskOpt}'`);
        process.exitCode = 1;
        return;
    }

    const selectedTaskDecl = TASK_DECLARATIONS[taskOpt],
          taskArms         = ARMS.filter(arm => {
              const decl = ARM_DECLARATIONS[arm];
              return decl.task === taskOpt || Boolean(selectedTaskDecl?.family && decl.taskFamily === selectedTaskDecl.family);
          });

    if (verifyArm) {
        const verifyLogPath = getFlag('--verify-log')
            ? path.resolve(process.cwd(), getFlag('--verify-log'))
            : path.join(outDir, `${verifyArm}-verify-runs.jsonl`);
        const result = await runArmVerification({arm: verifyArm, url, verifyLogPath});
        console.log(JSON.stringify(result, null, 2));
        process.exit(result.pass ? 0 : 1);
    }

    if (args.includes('--preflight-codex')) {
        const targetArms = args.includes('--run-all')
            ? taskArms
            : (getAllFlags('--run-arm').length > 0 ? getAllFlags('--run-arm') : taskArms);
        const codexBin = getFlag('--codex-bin') || 'codex',
              results  = [];

        for (const arm of targetArms) {
            const staged   = await stageArmWorkspace({
                arm,
                task       : explicitTaskOpt || undefined,
                appPort    : getFlag('--app-port') ? Number(getFlag('--app-port')) : undefined,
                nlPort     : getFlag('--nl-port')  ? Number(getFlag('--nl-port'))  : undefined,
                cdpPort    : getFlag('--cdp-port') ? Number(getFlag('--cdp-port')) : undefined,
                installDeps: !args.includes('--no-install'),
                stageAuth  : false
            });
            const childEnv = buildCleanRoomChildEnv(staged, process.env);
            try {
                const check = await verifyCodexMcpPreflight({
                    arm,
                    armDir   : staged.armDir,
                    nlPort   : staged.nlPort,
                    cdpPort  : staged.cdpPort,
                    dataRoot : staged.memoryDataRoot,
                    workspace: staged.memoryWorkspace,
                    env      : childEnv,
                    codexBin
                });
                results.push({
                    arm     : check.arm,
                    expected: check.expected,
                    observed: check.observed,
                    nlPort  : check.nlPort
                });
            } finally {
                await cleanupStagedCredentials(staged);
                if (!args.includes('--keep-stage')) {
                    await fs.remove(staged.stageRoot);
                }
            }
        }
        console.log(JSON.stringify({ok: true, arms: results}, null, 2));
        return;
    }

    const runArms = args.includes('--run-all') ? taskArms : getAllFlags('--run-arm');
    if (runArms.length > 0) {
        for (const arm of runArms) {
            const decl        = getArmDeclaration(arm),
                  matchesTask = decl.task === taskOpt || Boolean(selectedTaskDecl?.family && decl.taskFamily === selectedTaskDecl.family);
            if (explicitTaskOpt && !matchesTask) {
                console.error(`Arm '${arm}' belongs to task '${decl.task}', not '${taskOpt}'`);
                process.exitCode = 1;
                return;
            }
        }
        const resolvedHarness = harnessOpt || (modelOpt?.startsWith('gemini') ? 'gemini' : 'claude-code'),
              codexBin        = getFlag('--codex-bin') || 'codex',
              runsOpt         = getFlag('--runs'),
              runs            = runsOpt === null ? 1 : Number(runsOpt),
              armResults      = [];

        if (!Number.isInteger(runs) || runs < 1) {
            console.error(`--runs takes a positive integer, got '${runsOpt}'`);
            process.exitCode = 1;
            return;
        }

        for (const arm of runArms) {
            // with --runs, each run gets its own out-dir and manifest; without it the flat layout stays as it was
            for (let run = 1; run <= runs; run++) {
                const runOutDir   = runsOpt === null ? outDir : path.join(outDir, arm, `run-${run}`),
                      startedAt   = new Date(),
                      {telemetry} = await runCleanRoomArm({
                          arm,
                          task          : explicitTaskOpt || undefined,
                          harness       : resolvedHarness,
                          model         : modelOpt ?? undefined,
                          cmd           : getFlag('--cmd'),
                          outDir        : runOutDir,
                          timeoutMs     : getFlag('--timeout-ms') ? Number(getFlag('--timeout-ms')) : 900000,
                          appPort       : getFlag('--app-port')   ? Number(getFlag('--app-port'))   : undefined,
                          nlPort        : getFlag('--nl-port')    ? Number(getFlag('--nl-port'))    : undefined,
                          cdpPort       : getFlag('--cdp-port')   ? Number(getFlag('--cdp-port'))   : undefined,
                          keepStage     : args.includes('--keep-stage'),
                          installDeps   : !args.includes('--no-install'),
                          sandbox       : args.includes('--sandbox'),
                          postExitVerify: args.includes('--post-exit-verify'),
                          codexBin
                      });

                if (runsOpt !== null) {
                    await fs.writeJson(path.join(runOutDir, 'manifest.json'), buildRunManifest({
                        telemetry,
                        task          : telemetry.memoryCore?.taskId ?? (explicitTaskOpt || ARM_DECLARATIONS[arm].task),
                        run,
                        runs,
                        requestedModel: modelOpt ?? null,
                        startedAt,
                        endedAt       : new Date()
                    }), {spaces: 2});
                }
                armResults.push(telemetry);
            }
        }

        await writeComparisonReport(armResults, outDir);
        if (armResults.some(r => r.launchFailure || r.runOutcome === 'launch_failure')) {
            process.exitCode = 1;
        }
        return;
    }

    const transcriptPairs = ARMS
        .map(arm => [arm, getFlag(ARM_DECLARATIONS[arm].transcriptFlag)])
        .filter(([, file]) => Boolean(file));

    for (const spec of getAllFlags('--from-transcript')) {
        const eqIdx = spec.indexOf('=');
        if (eqIdx > 0) {
            transcriptPairs.push([spec.slice(0, eqIdx), spec.slice(eqIdx + 1)]);
        } else {
            transcriptPairs.push([getFlag('--arm') || 'arm-c-neo-kb-neural-link', spec]);
        }
    }

    if (transcriptPairs.length > 0) {
        const armResults = [];
        for (const [arm, file] of transcriptPairs) {
            const raw              = await fs.readFile(path.resolve(process.cwd(), file), 'utf8'),
                  defaultVerifyLog = path.join(outDir, `${arm}-verify-runs.jsonl`),
                  verificationRuns = await readVerificationRuns(defaultVerifyLog);

            armResults.push(parseTranscriptTelemetry(raw, {
                arm,
                harness: harnessOpt,
                model  : modelOpt,
                verificationRuns
            }));
        }

        await writeComparisonReport(armResults, outDir);
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
    main();
}
