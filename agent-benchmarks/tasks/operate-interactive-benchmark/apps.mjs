import {execFile, spawn} from 'node:child_process';
import fs                from 'fs-extra';
import path              from 'node:path';
import {promisify}       from 'node:util';
import {OPERATIONS}      from './operations.mjs';

const execFileAsync = promisify(execFile);

/**
 * @summary The apps of the `operate-interactive-benchmark` task, one per stack: how each is prepared, staged and served.
 * The spec serves them in place, the runner serves a staged copy, both through the functions of this module.
 *
 * - `dir`: the app folder, relative to the repository root
 * - `path`: the app page on the dev server's origin
 * - `install`: the `npm` command that installs its dependencies; the Neo app has no committed lockfile, so it uses `install`
 * - `built`: a file its build leaves behind, for an app that does not run without one (`npm run build-all -- -l no`)
 * - `link`: top-level entries a staged copy links to the original, as they are heavy and never written to
 * - `skip`: top-level entries a staged copy leaves out, build caches the copy starts empty
 * - `serve`: the `npm` arguments that start its dev server (`{port}` is replaced). Every dev server listens on 127.0.0.1
 *   and none of them opens a browser.
 * @type {Readonly<Object<String, {dir: String, path: String, install: String, built?: String, link: ReadonlyArray<String>, skip: ReadonlyArray<String>, serve: ReadonlyArray<String>}>>}
 */
export const APPS = Object.freeze({
    neo: Object.freeze({
        dir    : 'apps/interactive-benchmark-neo',
        path   : '/apps/benchmarks/index.html',
        install: 'install',
        built  : 'resources/theme-map.json',
        link   : Object.freeze(['node_modules', 'dist']),
        skip   : Object.freeze([]),
        serve  : Object.freeze(['run', 'server-start:headless', '--', '--port', '{port}', '--host', '127.0.0.1'])
    }),
    react: Object.freeze({
        dir    : 'apps/interactive-benchmark-react',
        path   : '/',
        install: 'ci',
        link   : Object.freeze(['node_modules']),
        skip   : Object.freeze(['.vite']),
        serve  : Object.freeze(['run', 'dev', '--', '--port', '{port}', '--strictPort', '--host', '127.0.0.1'])
    }),
    angular: Object.freeze({
        dir    : 'apps/interactive-benchmark-angular',
        path   : '/',
        install: 'ci',
        link   : Object.freeze(['node_modules']),
        skip   : Object.freeze(['.angular']),
        serve  : Object.freeze(['run', 'start', '--', '--port', '{port}', '--host', '127.0.0.1'])
    })
});

/**
 * @summary The size of the page the apps are operated in.
 * @type {Readonly<{width: Number, height: Number}>}
 */
const VIEWPORT = Object.freeze({width: 1280, height: 800});

/**
 * @summary Installs an app's dependencies and builds the Neo app when they are missing.
 * @param {String} stack `neo`, `react` or `angular`
 * @param {Object} options
 * @param {String} options.rootDir The repository root
 * @returns {Promise<void>}
 */
export async function prepareApp(stack, {rootDir}) {
    const {dir, install, built} = APPS[stack],
          cwd = path.join(rootDir, dir),
          npm = (...args) => execFileAsync('npm', args, {cwd, maxBuffer: 64 * 1024 * 1024});

    if (!await fs.pathExists(path.join(cwd, 'node_modules'))) {
        await npm(install, '--no-audit', '--no-fund');
    }

    if (built && !await fs.pathExists(path.join(cwd, built))) {
        await npm('run', 'build-all', '--', '-l', 'no');
    }
}

/**
 * @summary Stages a copy of an app below `stageRoot`, at the same path it has below the repository root. The `link` entries
 * of the app (its `node_modules` and build output) are linked to the original when it has them, its `skip` entries are left out,
 * and everything else is copied, so a run owns its configuration and nothing it does reaches the original.
 * @param {String} stack `neo`, `react` or `angular`
 * @param {Object} options
 * @param {String} options.rootDir The repository root that holds the app
 * @param {String} options.stageRoot The folder to stage the copy in
 * @returns {Promise<String>} The staged app folder
 */
export async function stageApp(stack, {rootDir, stageRoot}) {
    const {dir, link, skip} = APPS[stack],
          source = path.join(rootDir, dir),
          staged = path.join(stageRoot, dir);

    await fs.copy(source, staged, {
        filter: src => {
            const [top] = path.relative(source, src).split(path.sep);
            return !link.includes(top) && !skip.includes(top);
        }
    });

    for (const name of link) {
        if (await fs.pathExists(path.join(source, name))) {
            await fs.ensureSymlink(path.join(source, name), path.join(staged, name), 'dir');
        }
    }

    return staged;
}

/**
 * @summary Starts an app's dev server in its own process group and waits until its page answers 200.
 * @param {String} stack `neo`, `react` or `angular`
 * @param {Object} options
 * @param {String} options.cwd The app folder to serve
 * @param {Number} options.port
 * @param {Object} [options.env=process.env]
 * @param {Number} [options.timeoutMs=240000]
 * @returns {Promise<import('node:child_process').ChildProcess>}
 */
export async function startServer(stack, {cwd, port, env = process.env, timeoutMs = 240000}) {
    const {path: appPath, serve} = APPS[stack],
          child = spawn('npm', serve.map(arg => arg.replaceAll('{port}', String(port))), {cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe']});
    let log = '';

    child.stdout.on('data', chunk => { log = (log + chunk.toString('utf8')).slice(-4000); });
    child.stderr.on('data', chunk => { log = (log + chunk.toString('utf8')).slice(-4000); });

    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
        if (child.exitCode !== null) {
            throw new Error(`Dev server of the ${stack} app exited with ${child.exitCode}. Log:\n${log}`);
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
    throw new Error(`Dev server of the ${stack} app did not answer 200 on port ${port}. Log:\n${log}`);
}

/**
 * @summary Stops a dev server and everything it started.
 * @param {import('node:child_process').ChildProcess} [child]
 * @returns {Promise<void>}
 */
export async function stopServer(child) {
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
 * @summary Launches one headless Chromium that exposes a DevTools endpoint on `cdpPort`, the way an arm's tools reach a page.
 * The one page of its one context, once {@link openAppPage} has opened the app in it, is the page they operate.
 * @param {Object} options
 * @param {Number} options.cdpPort
 * @returns {Promise<import('@playwright/test').BrowserContext>}
 */
export async function launchBrowser({cdpPort}) {
    const {chromium} = await import('@playwright/test');

    return chromium.launchPersistentContext('', {
        args    : [`--remote-debugging-port=${cdpPort}`],
        headless: true,
        viewport: {...VIEWPORT}
    });
}

/**
 * @summary Opens an app page as the only page of `context` and waits until the toolbar shows its first button. The page the
 * browser started with navigates to `url` (a new page opens when it has none) and any other page is closed, so the tools of an
 * agent that attach to the browser find the app as their one and current tab.
 * @param {import('@playwright/test').BrowserContext} context
 * @param {String} url
 * @param {Object} [options]
 * @param {function(import('@playwright/test').Page): void} [options.onPage] Called with the page before it navigates
 * @returns {Promise<import('@playwright/test').Page>}
 */
export async function openAppPage(context, url, {onPage = () => {}} = {}) {
    const [initial, ...others] = context.pages(),
          page                 = initial ?? await context.newPage();

    await Promise.all(others.map(other => other.close()));
    onPage(page);
    await page.goto(url);
    await page.getByRole('button', {name: OPERATIONS[0].button, exact: true}).waitFor();

    return page;
}
