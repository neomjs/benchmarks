import {test, expect}        from '@playwright/test';
import {execFile, spawn}     from 'node:child_process';
import fs                    from 'fs-extra';
import os                    from 'node:os';
import path                  from 'node:path';
import {promisify}           from 'node:util';
import {
    ARM_DECLARATIONS,
    ARMS,
    OPERATE_TASK,
    allocateFreePort,
    isAgentTranscriptEvent,
    readVerificationRuns,
    resolveArmFrameworkVersion,
    stageArmWorkspace
} from './runner/runAgentBenchmark.mjs';
import {APPS, isInstalledFrameworkStale, launchBrowser, openAppPage, prepareApp, stageApp, startServer, stopServer} from './tasks/operate-interactive-benchmark/apps.mjs';
import {checkOperateEndState, readGridState}                                            from './tasks/operate-interactive-benchmark/checker.mjs';
import {FIXED_TARGETS_QUERY, JOURNAL_ATTRIBUTE, OPERATIONS, STACKS}                     from './tasks/operate-interactive-benchmark/operations.mjs';

/**
 * The `operate-interactive-benchmark` task: the three interactive benchmark apps, their fixed-target mode and operation journal,
 * the checker, the scripted (no-model) operator, and the runner that serves, opens and scores the apps of the four operate arms.
 * Per stack the first part serves the app, opens it in a headless Chromium with a DevTools port and lets `scripted-run.mjs`
 * operate it over CDP, the way an arm's tools reach a page. The second part has the runner do all of that per run, from a staged
 * copy of the app, for each operate arm.
 *
 *     npx playwright test -c agent-benchmarks/playwright.config.mjs agent-benchmarks/operate-task.spec.mjs
 *
 * An app that is not installed is installed first (`npm ci`, `npm install` for the Neo app) and the Neo app is built
 * (`npm run build-all -- -l no`), as `npm run setup` does; React and Angular bind free ports on 127.0.0.1, while Neo's
 * `fileServer.mjs` binds a free port on all interfaces with `Host`-header allowlisting (`localhost`, `*.localhost`, or IP literals).
 */

const execFileAsync = promisify(execFile),
      ROOT_DIR      = path.resolve(import.meta.dirname, '..'),
      RUNNER        = path.join(ROOT_DIR, 'agent-benchmarks/runner/runAgentBenchmark.mjs'),
      SCRIPTED_RUN  = path.join(ROOT_DIR, 'agent-benchmarks/tasks/operate-interactive-benchmark/scripted-run.mjs'),
      OPERATE_ARMS  = ARMS.filter(arm => ARM_DECLARATIONS[arm].task === OPERATE_TASK),
      OPERATION_IDS = OPERATIONS.map(({id}) => id);

/**
 * @summary Presses that break the rules of the task and still leave the end state of a correct run: every per-operation result
 * passes, only the journal tells them from the real thing. Three Swaps swap once, Remove, Swap and Select touch different rows,
 * and Create 10k Rows after Clear Rows builds the rows a fresh page has. `reason` is the one the sequence verdict names.
 * @type {ReadonlyArray<{reason: String, plan: String[]}>}
 */
const BROKEN_PLANS = [
    {reason: 'order',           plan: ['create', 'remove', 'swap', 'select']},
    {reason: 'repeated',        plan: ['create', 'swap', 'swap', 'swap', 'remove', 'select']},
    {reason: 'other-operation', plan: ['clear', 'create', 'swap', 'remove', 'select']}
];

/**
 * @summary Runs the scripted operator against the browser at `cdpUrl`.
 * @param {String} cdpUrl
 * @param {String[]} [args]
 * @returns {Promise<{code: Number, events: Object[], stderr: String}>} `events` are the JSONL lines the operator printed
 */
async function runScriptedOperator(cdpUrl, args = []) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [SCRIPTED_RUN, ...args], {env: {...process.env, AGENT_BENCH_CDP_URL: cdpUrl}, stdio: ['ignore', 'pipe', 'pipe']});
        let stdout = '',
            stderr = '';

        child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
        child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
        child.on('error', reject);
        child.on('close', code => resolve({code, events: stdout.split('\n').filter(Boolean).map(line => JSON.parse(line)), stderr}));
    });
}

for (const stack of Object.keys(APPS)) {
    test.describe(`operate-interactive-benchmark: ${stack}`, () => {
        test.describe.configure({mode: 'serial'});

        let baseUrl, cdpUrl, context, pageErrors, server;

        /**
         * @summary Opens the app in a fresh page, so no state survives from an earlier test. The context holds no other page.
         * Uncaught page errors are collected in `pageErrors`.
         * @param {Object} [options]
         * @param {Boolean} [options.fixed=true] Whether the page asks for fixed targets
         * @returns {Promise<import('@playwright/test').Page>}
         */
        async function openApp({fixed = true} = {}) {
            pageErrors = [];

            return openAppPage(context, baseUrl + (fixed ? `?${FIXED_TARGETS_QUERY}` : ''), {
                onPage: page => page.on('pageerror', error => pageErrors.push(error.message))
            });
        }

        test.beforeAll(async () => {
            test.setTimeout(600000);

            await prepareApp(stack, {rootDir: ROOT_DIR});

            const port    = await allocateFreePort(0),
                  cdpPort = await allocateFreePort(0);

            server  = await startServer(stack, {cwd: path.join(ROOT_DIR, APPS[stack].dir), port});
            baseUrl = `http://127.0.0.1:${port}${APPS[stack].path}`;
            cdpUrl  = `http://127.0.0.1:${cdpPort}`;
            context = await launchBrowser({cdpPort});
        });

        test.afterAll(async () => {
            await context?.close();
            await stopServer(server);
        });

        test.afterEach(async () => {
            await Promise.all((context?.pages() ?? []).filter(page => /^https?:/.test(page.url())).map(page => page.close()));
        });

        test('the app is the only page of the browser, the tab an arm\'s tools start on', async () => {
            const page = await openApp();

            expect(context.pages()).toEqual([page]);
            await expect(page).toHaveTitle(STACKS[stack].title);

            // what a DevTools client finds: the endpoint lists one page, the app
            const targets = (await (await fetch(`${cdpUrl}/json/list`)).json()).filter(target => target.type === 'page');

            expect(targets.map(target => target.url)).toEqual([page.url()]);
        });

        test('the scripted operator performs the four operations in order, the checker scores 4/4 and the page journals exactly those four', async () => {
            test.setTimeout(120000);

            const page = await openApp(),
                  {code, events, stderr} = await runScriptedOperator(cdpUrl);

            expect(code, stderr).toBe(0);
            expect(events[0].type).toBe('assistant');
            expect(isAgentTranscriptEvent(events[0])).toBe(true);
            expect(events.filter(event => event.type === 'operation').map(({id, button, effect}) => ({id, button, effect}))).toEqual(
                OPERATIONS.map(({id, button}) => ({id, button, effect: true}))
            );
            expect(events.at(-1).type).toBe('result');

            const verdict = await checkOperateEndState({page, stack});

            expect(verdict, JSON.stringify(verdict.results)).toMatchObject({passed: 4, total: 4, score: 1});
            expect(verdict.sequence).toEqual({pass: true, expected: OPERATION_IDS, observed: OPERATION_IDS, reason: null});
            expect(await page.locator(`[${JOURNAL_ATTRIBUTE}]`).getAttribute(JOURNAL_ATTRIBUTE), 'the journal on the page').toBe(OPERATION_IDS.join(' '));
            expect(pageErrors).toEqual([]);
        });

        for (const {reason, plan} of BROKEN_PLANS) {
            test(`--plan=${plan}: every end-state check passes and the sequence fails as ${reason}`, async () => {
                test.setTimeout(120000);

                const page = await openApp(),
                      {code, events, stderr} = await runScriptedOperator(cdpUrl, [`--plan=${plan}`]);

                expect(code, stderr).toBe(0);
                expect(events.filter(event => event.type === 'operation').map(event => event.id)).toEqual(plan);

                const verdict = await checkOperateEndState({page, stack});

                expect(verdict, JSON.stringify(verdict.results)).toMatchObject({passed: 4, total: 4, score: 1});
                expect(verdict.sequence).toEqual({pass: false, expected: OPERATION_IDS, observed: plan, reason});
                expect(pageErrors).toEqual([]);
            });
        }

        for (const {id} of OPERATIONS) {
            test(`--skip=${id} on a fresh page: the checker fails ${id}${id === 'create' ? ' and everything after it' : ' and only it'}`, async () => {
                test.setTimeout(120000);

                const page = await openApp(),
                      {code, events, stderr} = await runScriptedOperator(cdpUrl, [`--skip=${id}`]);

                expect(code, stderr).toBe(0);
                expect(events.filter(event => event.type === 'operation').map(event => event.id)).toEqual(
                    OPERATIONS.map(op => op.id).filter(opId => opId !== id)
                );

                const {results, passed, sequence} = await checkOperateEndState({page, stack});

                expect(results[id].pass, JSON.stringify(results[id])).toBe(false);
                expect(passed, JSON.stringify(results)).toBe(id === 'create' ? 0 : 3);
                expect(sequence, 'a skipped operation is never journaled').toMatchObject({pass: false, reason: 'missing'});
            });
        }

        test('without ?targets=fixed the page records no journal, and the checker says so', async () => {
            test.setTimeout(120000);

            const page = await openApp({fixed: false});

            await page.getByRole('button', {name: OPERATIONS[0].button, exact: true}).click();
            await expect.poll(async () => (await readGridState(page, stack)).dataRows, {timeout: 30000}).toBe(10000);

            for (const {button} of OPERATIONS.slice(1)) {
                await page.getByRole('button', {name: button, exact: true}).click();
            }

            await expect(page.locator(`[${JOURNAL_ATTRIBUTE}]`)).toHaveCount(0);
            expect((await checkOperateEndState({page, stack})).sequence).toEqual({pass: false, expected: OPERATION_IDS, observed: null, reason: 'journal-missing'});
            expect(pageErrors).toEqual([]);
        });

        test('without ?targets=fixed the app keeps its random behaviour: Select picks rows of the rendered window', async () => {
            test.setTimeout(120000);

            const page = await openApp({fixed: false}),
                  seen = new Set();

            await page.getByRole('button', {name: 'Create 10k Rows', exact: true}).click();
            await expect.poll(async () => (await readGridState(page, stack)).dataRows, {timeout: 30000}).toBe(10000);

            for (let i = 0; i < 12; i++) {
                await page.getByRole('button', {name: 'Select Row', exact: true}).click();
                await page.waitForTimeout(150);
                (await readGridState(page, stack)).selected.forEach(position => seen.add(position));
            }

            // a window of ~25 rendered rows, out of 10,000: fixed targets would always pick position 2
            expect([...seen].length, `selected positions: ${[...seen]}`).toBeGreaterThan(1);
            expect(Math.max(...seen), `selected positions: ${[...seen]}`).toBeLessThan(50);
            expect(pageErrors).toEqual([]);
        });
    });
}

/**
 * @summary Runs the runner CLI for one operate arm with the scripted operator as its agent (`--cmd`).
 * @param {Object} options
 * @param {String} options.arm
 * @param {String} options.outDir
 * @param {Number} options.runs
 * @param {String[]} [options.operatorArgs] Arguments of the scripted operator, such as `--skip=swap`
 * @param {String} [options.cmd] Replaces the scripted operator
 * @returns {Promise<void>}
 */
async function runOperateArm({arm, outDir, runs, operatorArgs = [], cmd = `node '${SCRIPTED_RUN}' ${operatorArgs.join(' ')}`}) {
    await execFileAsync(
        process.execPath,
        [RUNNER, '--run-arm', arm, '--cmd', cmd, '--runs', String(runs), '--no-install', '--out-dir', outDir],
        {cwd: ROOT_DIR, env: process.env, maxBuffer: 64 * 1024 * 1024}
    );
}

/**
 * @summary Reads what one run of an arm left in its run folder: its manifest, and the runner's verdict of the page.
 * @param {String} outDir
 * @param {String} arm
 * @param {Number} run
 * @returns {Promise<{manifest: Object, verdicts: Object[]}>}
 */
async function readRun(outDir, arm, run) {
    const runDir = path.join(outDir, arm, `run-${run}`);

    return {
        manifest: await fs.readJson(path.join(runDir, 'manifest.json')),
        verdicts: await readVerificationRuns(path.join(runDir, `${arm}-verify-runs.jsonl`))
    };
}

test.describe('operate-interactive-benchmark: the runner serves, opens and scores the app of every operate arm', () => {
    test.describe.configure({mode: 'serial'});

    let tempRoot;

    test.beforeAll(() => {
        tempRoot = path.join(os.tmpdir(), `neo-operate-runner-${Date.now()}`);
    });

    test.afterAll(async () => {
        await fs.remove(tempRoot);
    });

    test('the four operate arms are declared, and each operates an app of the task and has an agent prompt for it', () => {
        expect(OPERATE_ARMS).toEqual(['operate-neo-neural-link', 'operate-neo-dom', 'operate-react-dom', 'operate-angular-dom']);
        expect(Object.keys(APPS)).toEqual(Object.keys(STACKS));

        for (const arm of OPERATE_ARMS) {
            expect(Object.keys(APPS), arm).toContain(ARM_DECLARATIONS[arm].stack);
        }
    });

    for (const arm of OPERATE_ARMS) {
        test(`${arm}: with the scripted operator every run passes, and --skip=swap fails swap and only it`, async () => {
            test.setTimeout(600000);

            await prepareApp(ARM_DECLARATIONS[arm].stack, {rootDir: ROOT_DIR});

            const outDir  = path.join(tempRoot, arm),
                  skipDir = path.join(tempRoot, `${arm}-skip-swap`);

            await runOperateArm({arm, outDir, runs: 2});

            for (const run of [1, 2]) {
                const {manifest, verdicts} = await readRun(outDir, arm, run);

                const {dir, frameworkPackage} = APPS[ARM_DECLARATIONS[arm].stack],
                      installedVersion        = (await fs.readJson(path.join(ROOT_DIR, dir, 'node_modules', ...frameworkPackage.split('/'), 'package.json'))).version,
                      expectedEngine          = `${frameworkPackage}@${installedVersion}`;

                expect(manifest, `run ${run}`).toMatchObject({
                    task: OPERATE_TASK, arm, engine: expectedEngine, run, runs: 2, pass: true, runOutcome: 'passed', exit: {code: 0, signal: null, timedOut: false}
                });
                expect(manifest.engine, `run ${run} engine matches resolveArmFrameworkVersion`).toBe(resolveArmFrameworkVersion(arm, ROOT_DIR));
                expect(manifest.engine, `run ${run} engine is exact installed version`).not.toMatch(/@[\^~]/);
                expect(manifest.timeToGreenMs, `run ${run}`).toBeGreaterThanOrEqual(0);
                expect(verdicts, `run ${run}`).toHaveLength(1);
                expect(verdicts[0], `run ${run}`).toMatchObject({type: 'benchmark_verification', arm, pass: true, score: 1});
                expect(verdicts[0].sequence, `run ${run}`).toEqual({pass: true, expected: OPERATION_IDS, observed: OPERATION_IDS, reason: null});
                expect(Object.entries(verdicts[0].results).map(([id, result]) => [id, result.pass]), `run ${run}`).toEqual(
                    OPERATIONS.map(({id}) => [id, true])
                );
            }

            await runOperateArm({arm, outDir: skipDir, runs: 1, operatorArgs: ['--skip=swap']});

            const {manifest, verdicts} = await readRun(skipDir, arm, 1);

            expect(manifest).toMatchObject({task: OPERATE_TASK, arm, pass: false, runOutcome: 'task_failed', timeToGreenMs: null});
            expect(verdicts).toHaveLength(1);
            expect(verdicts[0]).toMatchObject({pass: false, score: 0.75, sequence: {pass: false, reason: 'missing'}});
            expect(Object.fromEntries(Object.entries(verdicts[0].results).map(([id, result]) => [id, result.pass]))).toEqual(
                {create: true, swap: false, remove: true, select: true}
            );
        });
    }

    test('an agent that presses the four buttons in the wrong order passes every end-state check and still fails the run', async () => {
        test.setTimeout(300000);

        const arm    = 'operate-react-dom',
              outDir = path.join(tempRoot, 'wrong-order');

        await prepareApp(ARM_DECLARATIONS[arm].stack, {rootDir: ROOT_DIR});
        await runOperateArm({arm, outDir, runs: 1, operatorArgs: ['--plan=create,remove,swap,select']});

        const {manifest, verdicts} = await readRun(outDir, arm, 1);

        expect(verdicts).toHaveLength(1);
        expect(verdicts[0]).toMatchObject({
            pass    : false,
            score   : 1,
            sequence: {pass: false, expected: OPERATION_IDS, observed: ['create', 'remove', 'swap', 'select'], reason: 'order'}
        });
        expect(Object.values(verdicts[0].results).map(result => result.pass)).toEqual([true, true, true, true]);
        expect(manifest).toMatchObject({
            task         : OPERATE_TASK,
            arm,
            pass         : false,
            runOutcome   : 'task_failed',
            timeToGreenMs: null,
            exit         : {code: 0, signal: null, timedOut: false}
        });
    });

    test('an agent that exits 23 after a correct run has failed the task: its page passes, the run does not, and the exit is recorded', async () => {
        test.setTimeout(300000);

        const arm    = 'operate-react-dom',
              outDir = path.join(tempRoot, 'exit-23');

        await prepareApp(ARM_DECLARATIONS[arm].stack, {rootDir: ROOT_DIR});
        await runOperateArm({arm, outDir, runs: 1, cmd: `node '${SCRIPTED_RUN}'; exit 23`});

        const {manifest, verdicts} = await readRun(outDir, arm, 1);

        expect(verdicts).toHaveLength(1);
        expect(verdicts[0]).toMatchObject({pass: true, score: 1});
        expect(manifest).toMatchObject({
            task         : OPERATE_TASK,
            arm,
            pass         : false,
            runOutcome   : 'task_failed',
            timeToGreenMs: null,
            exit         : {code: 23, signal: null, timedOut: false}
        });
    });

    test('an agent that closes the page it operated is scored as failing every operation, with the reason', async () => {
        test.setTimeout(300000);

        const arm    = 'operate-react-dom',
              outDir = path.join(tempRoot, 'closed-page'),
              closer = [
                  'const {chromium} = require("@playwright/test");',
                  'chromium.connectOverCDP(process.env.AGENT_BENCH_CDP_URL).then(async browser => {',
                  '    for (const context of browser.contexts()) for (const page of context.pages()) await page.close();',
                  '    await browser.close();',
                  '});'
              ].join(' ');

        await prepareApp(ARM_DECLARATIONS[arm].stack, {rootDir: ROOT_DIR});
        await runOperateArm({arm, outDir, runs: 1, cmd: `node -e '${closer}'`});

        const {manifest, verdicts} = await readRun(outDir, arm, 1);

        expect(manifest).toMatchObject({task: OPERATE_TASK, arm, pass: false, runOutcome: 'task_failed'});
        expect(verdicts).toHaveLength(1);
        expect(verdicts[0]).toMatchObject({pass: false, score: 0, results: {}});
        expect(verdicts[0].error).toMatch(/closed/i);
    });

    test('the browser is headless and holds only the app, and no dev server is told to open one', async () => {
        test.setTimeout(300000);

        const arm       = 'operate-neo-dom',
              outDir    = path.join(tempRoot, 'headless'),
              probePath = path.join(tempRoot, 'probe.mjs'),
              factsPath = path.join(tempRoot, 'facts.json'),
              probe     = [
                  "import {execFileSync} from 'node:child_process';",
                  "import fs              from 'node:fs';",
                  'const version  = await (await fetch(`${process.env.AGENT_BENCH_CDP_URL}/json/version`)).json(),',
                  '      targets  = await (await fetch(`${process.env.AGENT_BENCH_CDP_URL}/json/list`)).json(),',
                  "      commands = execFileSync('ps', ['-axo', 'command'], {encoding: 'utf8'}).split('\\n').filter(line => line.includes(`--port ${process.env.PORT}`));",
                  "const pages = targets.filter(target => target.type === 'page').map(target => target.url);",
                  "fs.writeFileSync(process.argv[2], JSON.stringify({browser: version.Browser, pages, cdpUrl: process.env.AGENT_BENCH_CDP_URL, port: process.env.PORT, commands}));"
              ].join('\n');

        // the table the runner serves from: a headless script or a dev server that opens nothing, never `--open`
        for (const [stack, {serve}] of Object.entries(APPS)) {
            expect(serve.join(' '), stack).not.toContain('--open');
        }
        expect(APPS.neo.serve).toContain('server-start:headless');
        expect(APPS.neo.serve, 'Neo fileServer.mjs rejects --host').not.toContain('--host');
        expect(APPS.react.serve).toEqual(expect.arrayContaining(['--host', '127.0.0.1']));
        expect(APPS.angular.serve).toEqual(expect.arrayContaining(['--host', '127.0.0.1']));

        const neoAppPkg = await fs.readJson(path.join(ROOT_DIR, APPS.neo.dir, 'package.json'));
        expect(neoAppPkg.dependencies['neo.mjs']).toBe('14.3.0');
        expect(neoAppPkg.scripts['server-start']).toContain('fileServer.mjs');
        expect(neoAppPkg.scripts['server-start:headless']).toContain('fileServer.mjs');
        expect(neoAppPkg.scripts['server-start:headless']).toContain('--no-open');
        expect(neoAppPkg.scripts.postinstall).toBe('npm run bundle-parse5 && npm run bundle-marked');
        expect(neoAppPkg.devDependencies?.['webpack-dev-server']).toBeUndefined();
        expect(await fs.pathExists(path.join(ROOT_DIR, APPS.neo.dir, 'buildScripts/webpack/webpack.server.config.mjs'))).toBe(false);

        await fs.ensureDir(tempRoot);
        await fs.writeFile(probePath, probe, 'utf8');
        await prepareApp(ARM_DECLARATIONS[arm].stack, {rootDir: ROOT_DIR});
        await runOperateArm({arm, outDir, runs: 1, cmd: `node '${probePath}' '${factsPath}'`});

        // and the run itself: the probe ran while the agent would have, against the live browser and server
        const facts = await fs.readJson(factsPath);

        expect(facts.browser).toMatch(/^HeadlessChrome\//);
        expect(facts.pages, 'the agent finds the app as the only page of the browser').toEqual([expect.stringContaining(`?${FIXED_TARGETS_QUERY}`)]);
        expect(facts.cdpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
        expect(facts.commands.length, 'the dev server of the staged app is running on the staged port').toBeGreaterThan(0);
        expect(facts.commands.filter(command => command.includes('--open'))).toEqual([]);
    });

    test('a staged Neo app has its own neo-config.json: the Neural Link arm points it at its bridge, the DOM arm sets neither key', async () => {
        const configPath = 'apps/benchmarks/neo-config.json',
              original   = await fs.readJson(path.join(ROOT_DIR, APPS.neo.dir, configPath)),
              staged     = {
                  neuralLink: await stageArmWorkspace({arm: 'operate-neo-neural-link', installDeps: false}),
                  dom       : await stageArmWorkspace({arm: 'operate-neo-dom', installDeps: false})
              };

        try {
            const neuralLinkConfig = await fs.readJson(path.join(staged.neuralLink.appDir, configPath)),
                  domConfig        = await fs.readJson(path.join(staged.dom.appDir, configPath));

            expect(neuralLinkConfig.useAiClient).toBe('development');
            expect(neuralLinkConfig.neuralLinkUrl).toBe(`ws://127.0.0.1:${staged.neuralLink.nlPort}`);
            expect(neuralLinkConfig).toEqual({...original, useAiClient: 'development', neuralLinkUrl: `ws://127.0.0.1:${staged.neuralLink.nlPort}`});

            expect(Object.keys(domConfig)).not.toContain('useAiClient');
            expect(Object.keys(domConfig)).not.toContain('neuralLinkUrl');
            expect(domConfig).toEqual(original);
            expect(staged.dom.nlPort).toBeNull();

            // the bridge port the staged app connects to is the one the Neural Link server of the arm is started on
            expect(JSON.parse(await fs.readFile(path.join(staged.neuralLink.armDir, '.mcp.json'), 'utf8')).mcpServers['neural-link'].env).toEqual(
                {NEO_NL_PORT: String(staged.neuralLink.nlPort)}
            );

            // each arm serves its own copy: the staged configs are not the original and not each other's
            expect(staged.neuralLink.appDir).not.toBe(staged.dom.appDir);
            expect(await fs.readJson(path.join(ROOT_DIR, APPS.neo.dir, configPath))).toEqual(original);
        } finally {
            await Promise.all(Object.values(staged).map(({stageRoot}) => fs.remove(stageRoot)));
        }
    });

    test('prepareApp detects stale or missing installed framework packages and reinstalls + rebuilds even when the build artifact already exists', async () => {
        const fakeRoot = path.join(tempRoot, 'prepare-app-staleness'),
              neoDir   = path.join(fakeRoot, APPS.neo.dir),
              reactDir = path.join(fakeRoot, APPS.react.dir),
              ngDir    = path.join(fakeRoot, APPS.angular.dir);

        expect(APPS.neo.frameworkPackage).toBe('neo.mjs');
        expect(APPS.react.frameworkPackage).toBe('react');
        expect(APPS.angular.frameworkPackage).toBe('@angular/core');

        await fs.outputJson(path.join(neoDir, 'package.json'), {dependencies: {'neo.mjs': '14.2.0'}});
        await fs.outputJson(path.join(neoDir, APPS.neo.built), {themes: []});

        // 1. node_modules directory exists but node_modules/neo.mjs/package.json is missing -> stale, reinstall + rebuild
        await fs.ensureDir(path.join(neoDir, 'node_modules'));
        expect(await isInstalledFrameworkStale(neoDir, 'neo.mjs')).toBe(true);

        const calls = [],
              mockRun = async (bin, args, opts) => {
                  calls.push({bin, args, cwd: opts.cwd});
                  if (args[0] === 'install' && opts.cwd === neoDir) {
                      await fs.outputJson(path.join(neoDir, 'node_modules/neo.mjs/package.json'), {name: 'neo.mjs', version: '14.2.0'});
                  } else if (args[0] === 'run' && args[1] === 'build-all' && opts.cwd === neoDir) {
                      await fs.outputJson(path.join(neoDir, APPS.neo.built), {themes: [], version: '14.2.0'});
                  }
              };

        await prepareApp('neo', {rootDir: fakeRoot, runCommand: mockRun});
        expect(calls).toEqual([
            {bin: 'npm', args: ['install', '--no-audit', '--no-fund'], cwd: neoDir},
            {bin: 'npm', args: ['run', 'build-all', '--', '-l', 'no'], cwd: neoDir}
        ]);

        // 2. Installed neo.mjs@14.1.0 is stale against pinned 14.2.0, even though resources/theme-map.json already exists -> reinstall + ALWAYS rebuild
        calls.length = 0;
        await fs.outputJson(path.join(neoDir, 'node_modules/neo.mjs/package.json'), {name: 'neo.mjs', version: '14.1.0'});
        expect(await isInstalledFrameworkStale(neoDir, 'neo.mjs')).toBe(true);

        await prepareApp('neo', {rootDir: fakeRoot, runCommand: mockRun});
        expect(calls).toEqual([
            {bin: 'npm', args: ['install', '--no-audit', '--no-fund'], cwd: neoDir},
            {bin: 'npm', args: ['run', 'build-all', '--', '-l', 'no'], cwd: neoDir}
        ]);

        // 3. Installed neo.mjs@14.2.0 matches pinned 14.2.0 and build artifact exists -> no-op
        calls.length = 0;
        expect(await isInstalledFrameworkStale(neoDir, 'neo.mjs')).toBe(false);
        await prepareApp('neo', {rootDir: fakeRoot, runCommand: mockRun});
        expect(calls).toEqual([]);

        // 4. Installed neo.mjs@14.2.0 is fresh, but build artifact is missing -> rebuild only, no reinstall
        calls.length = 0;
        await fs.remove(path.join(neoDir, APPS.neo.built));
        await prepareApp('neo', {rootDir: fakeRoot, runCommand: mockRun});
        expect(calls).toEqual([
            {bin: 'npm', args: ['run', 'build-all', '--', '-l', 'no'], cwd: neoDir}
        ]);

        // 5. Caret ranges: @angular/core@19.2.14 satisfies ^19.2.0 (no reinstall), while 19.1.9 triggers npm ci (no build-all)
        await fs.outputJson(path.join(ngDir, 'package.json'), {dependencies: {'@angular/core': '^19.2.0'}});
        await fs.outputJson(path.join(ngDir, 'node_modules/@angular/core/package.json'), {name: '@angular/core', version: '19.2.14'});
        expect(await isInstalledFrameworkStale(ngDir, '@angular/core')).toBe(false);

        calls.length = 0;
        await prepareApp('angular', {rootDir: fakeRoot, runCommand: mockRun});
        expect(calls).toEqual([]);

        await fs.outputJson(path.join(ngDir, 'node_modules/@angular/core/package.json'), {name: '@angular/core', version: '19.1.9'});
        expect(await isInstalledFrameworkStale(ngDir, '@angular/core')).toBe(true);

        calls.length = 0;
        await prepareApp('angular', {rootDir: fakeRoot, runCommand: mockRun});
        expect(calls).toEqual([
            {bin: 'npm', args: ['ci', '--no-audit', '--no-fund'], cwd: ngDir}
        ]);

        // 6. React caret range: 19.1.1 satisfies ^19.1.1, while 18.3.1 is stale
        await fs.outputJson(path.join(reactDir, 'package.json'), {dependencies: {react: '^19.1.1'}});
        await fs.outputJson(path.join(reactDir, 'node_modules/react/package.json'), {name: 'react', version: '19.1.1'});
        expect(await isInstalledFrameworkStale(reactDir, 'react')).toBe(false);

        await fs.outputJson(path.join(reactDir, 'node_modules/react/package.json'), {name: 'react', version: '18.3.1'});
        expect(await isInstalledFrameworkStale(reactDir, 'react')).toBe(true);
    });

    test('prepareApp retires the stale Neo build marker before reinstall so a failed build forces rebuild on the next call', async () => {
        const fakeRoot   = path.join(tempRoot, 'prepare-app-failed-build'),
              stageRoot  = path.join(tempRoot, 'prepare-app-failed-build-staged'),
              neoDir     = path.join(fakeRoot, APPS.neo.dir),
              builtPath  = path.join(neoDir, APPS.neo.built),
              distBundle = path.join(neoDir, 'dist/development/bundle.js');

        await fs.outputJson(path.join(neoDir, 'package.json'), {dependencies: {'neo.mjs': '14.2.0'}});
        await fs.outputJson(path.join(neoDir, 'node_modules/neo.mjs/package.json'), {name: 'neo.mjs', version: '14.1.0'});
        await fs.outputJson(builtPath, {version: '14.1.0'});
        await fs.outputFile(distBundle, '// built with 14.1.0\n');

        let failNextBuild = true;
        const calls   = [],
              mockRun = async (bin, args, opts) => {
                  calls.push({bin, args, cwd: opts.cwd});
                  if (args[0] === 'install') {
                      // The stale build marker must already be retired before npm install runs
                      expect(await fs.pathExists(builtPath)).toBe(false);
                      await fs.outputJson(path.join(neoDir, 'node_modules/neo.mjs/package.json'), {name: 'neo.mjs', version: '14.2.0'});
                  } else if (args[0] === 'run' && args[1] === 'build-all') {
                      if (failNextBuild) {
                          failNextBuild = false;
                          // Simulate build-themes succeeding and writing resources/theme-map.json
                          // before build-threads fails and leaves dist/development outdated.
                          await fs.outputJson(builtPath, {version: '14.2.0'});
                          throw new Error('simulated build-threads failure after theme-map write');
                      }
                      await fs.outputJson(builtPath, {version: '14.2.0'});
                      await fs.outputFile(distBundle, '// built with 14.2.0\n');
                  }
              };

        // Call 1: install updates neo.mjs 14.1.0 -> 14.2.0, build-all writes theme-map.json then throws -> rejects with build still incomplete
        await expect(prepareApp('neo', {rootDir: fakeRoot, runCommand: mockRun})).rejects.toThrow('simulated build-threads failure after theme-map write');
        expect(calls).toEqual([
            {bin: 'npm', args: ['install', '--no-audit', '--no-fund'], cwd: neoDir},
            {bin: 'npm', args: ['run', 'build-all', '--', '-l', 'no'], cwd: neoDir}
        ]);
        expect(await isInstalledFrameworkStale(neoDir, 'neo.mjs')).toBe(false);
        expect(await fs.pathExists(builtPath)).toBe(false);
        expect(await fs.pathExists(path.join(neoDir, 'node_modules/.neo-prepare-build-incomplete'))).toBe(true);

        // Call 2: next prepareApp sees incomplete build -> runs build-all (no redundant install) and stageApp sees fresh 14.2.0 output
        calls.length = 0;
        await prepareApp('neo', {rootDir: fakeRoot, runCommand: mockRun});
        expect(calls).toEqual([
            {bin: 'npm', args: ['run', 'build-all', '--', '-l', 'no'], cwd: neoDir}
        ]);
        expect(await fs.pathExists(path.join(neoDir, 'node_modules/.neo-prepare-build-incomplete'))).toBe(false);

        const staged = await stageApp('neo', {rootDir: fakeRoot, stageRoot});
        expect(await fs.readJson(path.join(staged, APPS.neo.built))).toEqual({version: '14.2.0'});
        expect(await fs.readFile(path.join(staged, 'dist/development/bundle.js'), 'utf8')).toBe('// built with 14.2.0\n');

        // Call 3: unchanged directory after successful build -> complete no-op
        calls.length = 0;
        await prepareApp('neo', {rootDir: fakeRoot, runCommand: mockRun});
        expect(calls).toEqual([]);

        // Abrupt termination (SIGKILL) leaving BOTH builtPath and incomplete marker on disk still forces rebuild on next call
        await fs.outputFile(path.join(neoDir, 'node_modules/.neo-prepare-build-incomplete'), '');
        await fs.outputFile(distBundle, '// stale pre-kill dist\n');
        calls.length = 0;
        await prepareApp('neo', {rootDir: fakeRoot, runCommand: mockRun});
        expect(calls).toEqual([
            {bin: 'npm', args: ['run', 'build-all', '--', '-l', 'no'], cwd: neoDir}
        ]);
        expect(await fs.readFile(distBundle, 'utf8')).toBe('// built with 14.2.0\n');
        expect(await fs.pathExists(path.join(neoDir, 'node_modules/.neo-prepare-build-incomplete'))).toBe(false);
    });

    test('a staged React copy starts without the Vite cache of the original, and links nothing but its node_modules', async () => {
        const rootDir  = path.join(tempRoot, 'original'),
              original = path.join(rootDir, APPS.react.dir);

        await fs.outputFile(path.join(original, 'package.json'), '{}');
        await fs.outputFile(path.join(original, 'src/main.jsx'), '');
        await fs.outputFile(path.join(original, '.vite/deps/react.js'), '');
        await fs.outputFile(path.join(original, 'node_modules/react/index.js'), '');

        const staged = await stageApp('react', {rootDir, stageRoot: path.join(tempRoot, 'staged')});

        expect((await fs.readdir(staged)).sort()).toEqual(['node_modules', 'package.json', 'src']);
        expect(await fs.realpath(path.join(staged, 'node_modules'))).toBe(await fs.realpath(path.join(original, 'node_modules')));
        expect((await fs.lstat(path.join(staged, 'src'))).isSymbolicLink(), 'the sources are copied, not linked').toBe(false);
    });

    test('Vite of the React app caches in the app folder, an entry a staged copy leaves out, and never in the node_modules it links', async () => {
        const stageRoot = path.join(tempRoot, 'staged-react'),
              resolve   = "import {resolveConfig} from 'vite'; const {root, cacheDir} = await resolveConfig({}, 'serve'); console.log(JSON.stringify({root, cacheDir}));";

        await prepareApp('react', {rootDir: ROOT_DIR});

        const staged           = await stageApp('react', {rootDir: ROOT_DIR, stageRoot}),
              {stdout}         = await execFileAsync(process.execPath, ['--input-type=module', '-e', resolve], {cwd: staged}),
              {root, cacheDir} = JSON.parse(stdout),
              [top]            = path.relative(root, cacheDir).split(path.sep);

        expect(top, `${cacheDir} is inside the app folder ${root}`).not.toBe('..');
        expect(APPS.react.skip, `${cacheDir} is left out of a staged copy`).toContain(top);
        expect(APPS.react.link, `${cacheDir} is not written through a link to the original`).not.toContain(top);
    });
});
