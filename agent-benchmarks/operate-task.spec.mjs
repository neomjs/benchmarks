import {test, expect, chromium} from '@playwright/test';
import {execFile, spawn}        from 'node:child_process';
import fs                       from 'fs-extra';
import net                      from 'node:net';
import path                     from 'node:path';
import {promisify}              from 'node:util';
import {isAgentTranscriptEvent} from './runner/runAgentBenchmark.mjs';
import {checkOperateEndState, readGridState} from './tasks/operate-interactive-benchmark/checker.mjs';
import {FIXED_TARGETS_QUERY, OPERATIONS}     from './tasks/operate-interactive-benchmark/operations.mjs';

/**
 * The `operate-interactive-benchmark` task: the three interactive benchmark apps, their fixed-target mode, the checker
 * and the scripted (no-model) operator. Per stack the spec serves the app, opens it in a headless Chromium with a
 * DevTools port and lets `scripted-run.mjs` operate it over CDP, the way an arm's tools reach a page.
 *
 *     npx playwright test -c agent-benchmarks/playwright.config.mjs agent-benchmarks/operate-task.spec.mjs
 *
 * An app that is not installed is installed first (`npm ci`, `npm install` for the Neo app) and the Neo app is built
 * (`npm run build-all -- -l no`), as `npm run setup` does; the dev servers listen on free ports of 127.0.0.1.
 */

const execFileAsync = promisify(execFile),
      ROOT_DIR      = path.resolve(import.meta.dirname, '..'),
      SCRIPTED_RUN  = path.join(ROOT_DIR, 'agent-benchmarks/tasks/operate-interactive-benchmark/scripted-run.mjs');

/**
 * @summary How to prepare and serve each app. `install` is the npm command that installs its dependencies, `built` a file
 * its build leaves behind (the Neo app does not run without it), `serve` the npm arguments of its dev server for a port.
 * @type {Readonly<Object<String, {dir: String, path: String, install: String, built?: String, serve: function(Number): String[]}>>}
 */
const APPS = Object.freeze({
    neo: {
        dir    : 'apps/interactive-benchmark-neo',
        path   : '/apps/benchmarks/index.html',
        install: 'install',
        built  : 'resources/theme-map.json',
        serve  : port => ['run', 'server-start:headless', '--', '--port', String(port), '--host', '127.0.0.1']
    },
    react: {
        dir    : 'apps/interactive-benchmark-react',
        path   : '/',
        install: 'ci',
        serve  : port => ['run', 'dev', '--', '--port', String(port), '--strictPort', '--host', '127.0.0.1']
    },
    angular: {
        dir    : 'apps/interactive-benchmark-angular',
        path   : '/',
        install: 'ci',
        serve  : port => ['run', 'start', '--', '--port', String(port), '--host', '127.0.0.1']
    }
});

/**
 * @summary Allocates an ephemeral free TCP port on 127.0.0.1.
 * @returns {Promise<Number>}
 */
async function getFreePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.listen(0, '127.0.0.1', () => {
            const {port} = srv.address();
            srv.close(err => err ? reject(err) : resolve(port));
        });
    });
}

/**
 * @summary Installs an app's dependencies and builds the Neo app when they are missing.
 * @param {{dir: String, install: String, built?: String}} app
 */
async function prepareApp({dir, install, built}) {
    const cwd = path.join(ROOT_DIR, dir),
          npm = (...args) => execFileAsync('npm', args, {cwd, maxBuffer: 64 * 1024 * 1024});

    if (!await fs.pathExists(path.join(cwd, 'node_modules'))) {
        await npm(install, '--no-audit', '--no-fund');
    }

    if (built && !await fs.pathExists(path.join(cwd, built))) {
        await npm('run', 'build-all', '--', '-l', 'no');
    }
}

/**
 * @summary Starts an app's dev server in its own process group and waits until it answers 200.
 * @param {{dir: String, path: String, serve: function(Number): String[]}} app
 * @param {Number} port
 * @returns {Promise<import('node:child_process').ChildProcess>}
 */
async function startServer({dir, path: appPath, serve}, port) {
    const child = spawn('npm', serve(port), {cwd: path.join(ROOT_DIR, dir), detached: true, stdio: ['ignore', 'pipe', 'pipe']});
    let log = '';

    child.stdout.on('data', chunk => { log = (log + chunk.toString('utf8')).slice(-4000); });
    child.stderr.on('data', chunk => { log = (log + chunk.toString('utf8')).slice(-4000); });

    const deadline = Date.now() + 240000;

    while (Date.now() < deadline) {
        if (child.exitCode !== null) {
            throw new Error(`Dev server of ${dir} exited with ${child.exitCode}. Log:\n${log}`);
        }

        try {
            if ((await fetch(`http://127.0.0.1:${port}${appPath}`)).status === 200) {
                return child;
            }
        } catch {
            // still booting
        }

        await new Promise(resolve => setTimeout(resolve, 250));
    }

    await stopServer(child);
    throw new Error(`Dev server of ${dir} did not answer 200 on port ${port}. Log:\n${log}`);
}

/**
 * @summary Stops a dev server and everything it started.
 * @param {import('node:child_process').ChildProcess} [child]
 */
async function stopServer(child) {
    if (!child || child.exitCode !== null) {
        return;
    }

    const exited = new Promise(resolve => child.once('exit', resolve)),
          killer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 5000);

    try { process.kill(-child.pid, 'SIGTERM'); } catch {}
    await exited;
    clearTimeout(killer);
}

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

for (const [stack, app] of Object.entries(APPS)) {
    test.describe(`operate-interactive-benchmark: ${stack}`, () => {
        test.describe.configure({mode: 'serial'});

        let baseUrl, cdpUrl, context, pageErrors, server;

        /**
         * @summary Opens the app in a fresh page, so no state survives from an earlier test. The context holds no other app page.
         * Uncaught page errors are collected in `pageErrors`.
         * @param {Object} [options]
         * @param {Boolean} [options.fixed=true] Whether the page asks for fixed targets
         * @returns {Promise<import('@playwright/test').Page>}
         */
        async function openApp({fixed = true} = {}) {
            const page = await context.newPage();

            pageErrors = [];
            page.on('pageerror', error => pageErrors.push(error.message));
            await page.goto(baseUrl + (fixed ? `?${FIXED_TARGETS_QUERY}` : ''));
            await page.getByRole('button', {name: OPERATIONS[0].button, exact: true}).waitFor();

            return page;
        }

        test.beforeAll(async () => {
            test.setTimeout(600000);

            await prepareApp(app);

            const port    = await getFreePort(),
                  cdpPort = await getFreePort();

            server  = await startServer(app, port);
            baseUrl = `http://127.0.0.1:${port}${app.path}`;
            cdpUrl  = `http://127.0.0.1:${cdpPort}`;
            context = await chromium.launchPersistentContext('', {
                args    : [`--remote-debugging-port=${cdpPort}`],
                headless: true,
                viewport: {width: 1280, height: 800}
            });
        });

        test.afterAll(async () => {
            await context?.close();
            await stopServer(server);
        });

        test.afterEach(async () => {
            await Promise.all((context?.pages() ?? []).filter(page => /^https?:/.test(page.url())).map(page => page.close()));
        });

        test('the scripted operator performs the four operations in order and the checker scores 4/4', async () => {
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
            expect(pageErrors).toEqual([]);
        });

        for (const {id} of OPERATIONS) {
            test(`--skip=${id} on a fresh page: the checker fails ${id}${id === 'create' ? ' and everything after it' : ' and only it'}`, async () => {
                test.setTimeout(120000);

                const page = await openApp(),
                      {code, events, stderr} = await runScriptedOperator(cdpUrl, [`--skip=${id}`]);

                expect(code, stderr).toBe(0);
                expect(events.filter(event => event.type === 'operation').map(event => event.id)).toEqual(
                    OPERATIONS.map(op => op.id).filter(opId => opId !== id)
                );

                const {results, passed} = await checkOperateEndState({page, stack});

                expect(results[id].pass, JSON.stringify(results[id])).toBe(false);
                expect(passed, JSON.stringify(results)).toBe(id === 'create' ? 0 : 3);
            });
        }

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
