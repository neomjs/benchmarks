/**
 * @summary A no-model operator for the `operate-interactive-benchmark` task: it clicks the four toolbar buttons of the
 * open app page in order and waits for the effect of each, the way a correct agent run would. It exists to prove the
 * task, the checker and the runner's `--cmd` contract end to end without a model; it is not an arm.
 *
 * Usage:
 *     AGENT_BENCH_CDP_URL=http://127.0.0.1:<port> node scripted-run.mjs [--plan=<opId>,<opId>,...] [--skip=<opId>]...
 *
 * - `AGENT_BENCH_CDP_URL`: the DevTools endpoint of the browser that has the app open (`chromium.connectOverCDP`).
 *   The page stays open when the script ends, so the checker can read it afterwards.
 * - `--plan=<opId>,<opId>,...`: press exactly this sequence instead of the four operations of the task. An id may be any operation
 *   of the toolbar (`TOOLBAR_OPERATIONS` in `operations.mjs`) and may repeat. It makes the run that breaks the rules of the task,
 *   which the checker has to fail.
 * - `--skip=<opId>`: leave out one operation (`create`, `swap`, `remove` or `select`), repeatable; it leaves out every press of it
 *   in a `--plan` too.
 * - `AGENT_BENCH_PAGE_TIMEOUT_MS` (default 30000): how long to wait for the app page to show up.
 * - `AGENT_BENCH_EFFECT_TIMEOUT_MS` (default 30000): how long to wait for the effect of one click.
 *
 * Stdout is JSONL in the shape of a Claude Code stream: an `assistant` line first, then one `operation` line per
 * operation performed (`effect` says whether its effect showed up, `null` for an operation whose effect it does not
 * wait for), then a `result` line. The script reports no tokens, turns or cost. It exits 0 once it has clicked, whatever
 * the checker will say; 1 when it could not operate the page; 2 on bad usage.
 */
import {chromium}                               from '@playwright/test';
import {readGridState}                          from './checker.mjs';
import {OPERATIONS, STACKS, TOOLBAR_OPERATIONS} from './operations.mjs';

const MODEL = 'scripted-operator';

/**
 * @summary What shows up in the page once an operation took effect, for the four operations of the task. `before` is the state read
 * just before the click. The operator presses any other operation of a `--plan` and waits for nothing.
 * @type {Readonly<Object<String, function(Object, Object): Boolean>>}
 */
const EFFECTS = Object.freeze({
    create: (before, now) => now.dataRows >= 10000 && now.labels[0] !== null,
    swap  : (before, now) => now.labels[1] !== before.labels[1] || now.labels[3] !== before.labels[3],
    remove: (before, now) => now.dataRows === before.dataRows - 1,
    select: (before, now) => now.selected.length === 1
});

/**
 * @param {Object} event One JSONL line of the transcript
 */
function emit(event) {
    console.log(JSON.stringify(event));
}

/**
 * @param {Number} ms
 * @returns {Promise<void>}
 */
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * @summary Waits for the open app page: an http(s) page titled like one of the apps that shows the Create button.
 * @param {import('@playwright/test').Browser} browser
 * @param {Number} timeout
 * @returns {Promise<{page: import('@playwright/test').Page, stack: String}>}
 */
async function findAppPage(browser, timeout) {
    const deadline = Date.now() + timeout,
          create   = OPERATIONS[0].button;

    do {
        for (const page of browser.contexts().flatMap(context => context.pages())) {
            if (!/^https?:/.test(page.url())) {
                continue;
            }

            const title = await page.title().catch(() => ''),
                  stack = Object.keys(STACKS).find(key => STACKS[key].title === title);

            if (stack && await page.getByRole('button', {name: create, exact: true}).count() > 0) {
                return {page, stack};
            }
        }

        await sleep(250);
    } while (Date.now() < deadline);

    throw new Error(`No open page titled like an interactive benchmark app with a "${create}" button within ${timeout} ms`);
}

/**
 * @summary Polls the grid until the effect of an operation shows up or `timeout` runs out.
 * @param {import('@playwright/test').Page} page
 * @param {String} stack
 * @param {String} id The operation id
 * @param {Object} before The state read just before the click
 * @param {Number} timeout
 * @returns {Promise<Boolean>} Whether the effect showed up
 */
async function waitForEffect(page, stack, id, before, timeout) {
    const deadline = Date.now() + timeout;

    do {
        if (EFFECTS[id](before, await readGridState(page, stack))) {
            return true;
        }
        await sleep(50);
    } while (Date.now() < deadline);

    return false;
}

/**
 * @returns {Promise<void>}
 */
async function main() {
    const args      = process.argv.slice(2),
          skip      = new Set(args.filter(arg => arg.startsWith('--skip=')).map(arg => arg.slice('--skip='.length))),
          plan      = args.find(arg => arg.startsWith('--plan='))?.slice('--plan='.length).split(',') ?? OPERATIONS.map(op => op.id),
          unknown   = [...skip].filter(id => !OPERATIONS.some(op => op.id === id)),
          unplanned = plan.filter(id => !TOOLBAR_OPERATIONS.some(op => op.id === id)),
          cdpUrl    = process.env.AGENT_BENCH_CDP_URL,
          problems  = [
              unknown.length > 0   && `Unknown operation to skip: ${unknown.join(', ')}. Expected one of: ${OPERATIONS.map(op => op.id).join(', ')}`,
              unplanned.length > 0 && `Unknown operation in --plan: ${unplanned.join(', ')}. Expected ids of: ${TOOLBAR_OPERATIONS.map(op => op.id).join(', ')}`,
              !cdpUrl              && 'AGENT_BENCH_CDP_URL is required: the DevTools endpoint of the browser that has the app open'
          ].filter(Boolean);

    if (problems.length > 0) {
        console.error(problems.join('\n'));
        process.exitCode = 2;
        return;
    }

    const effectTimeout = Number(process.env.AGENT_BENCH_EFFECT_TIMEOUT_MS) || 30000,
          pageTimeout   = Number(process.env.AGENT_BENCH_PAGE_TIMEOUT_MS)   || 30000,
          startedAt     = Date.now();
    let browser;

    try {
        browser = await chromium.connectOverCDP(cdpUrl);

        const {page, stack} = await findAppPage(browser, pageTimeout),
              planned       = plan.filter(id => !skip.has(id)).map(id => TOOLBAR_OPERATIONS.find(op => op.id === id));

        emit({
            type   : 'assistant',
            message: {
                id     : 'scripted-operator-1',
                model  : MODEL,
                usage  : {input_tokens: 0, output_tokens: 0},
                content: [{type: 'text', text: `Operating the ${stack} app: ${planned.map(op => op.button).join(', ')}.`}]
            }
        });

        for (const {id, button} of planned) {
            const clickedAt = Date.now(),
                  before    = await readGridState(page, stack);

            await page.getByRole('button', {name: button, exact: true}).click();

            let effect = null;

            if (EFFECTS[id]) {
                // an operation on an empty grid has no effect to wait for
                effect = id === 'create' || before.dataRows > 5
                    ? await waitForEffect(page, stack, id, before, effectTimeout)
                    : false;
            }

            if (effect === false) {
                console.error(`No effect observed for "${button}"`);
            }

            emit({type: 'operation', id, button, effect, durationMs: Date.now() - clickedAt});
        }

        emit({
            type       : 'result',
            subtype    : 'success',
            is_error   : false,
            duration_ms: Date.now() - startedAt,
            usage      : {input_tokens: 0, output_tokens: 0},
            result     : 'done'
        });
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    } finally {
        await browser?.close();
    }
}

await main();
