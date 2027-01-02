/**
 * @summary A no-model operator for the `operate-local-first` task: drives the full 5-step local-first store,
 * staged-proposal reconciliation, undo/redo, offline cold-restart, and idempotent outbox sync workflow over CDP.
 * Also supports opt-in regression injection flags so tests can prove `checker.mjs` catches every target failure mode.
 *
 * Usage:
 *     AGENT_BENCH_CDP_URL=http://127.0.0.1:<port> node scripted-run.mjs \
 *       [--skip=<opId>]... \
 *       [--inject-stale-accept] \
 *       [--inject-drop-edit] \
 *       [--inject-duplicate-ack]
 */
import path                                               from 'node:path';
import {fileURLToPath}                                    from 'node:url';
import {chromium}                                         from '@playwright/test';
import {readLocalFirstState}                              from './checker.mjs';
import {APP_TITLE, LOCAL_EDITS, OPERATIONS}               from './operations.mjs';

const __filename = fileURLToPath(import.meta.url),
      MODEL      = 'scripted-operator';

/**
 * @summary Emits one JSONL transcript event to stdout.
 * @param {Object} event
 */
function emit(event) {
    console.log(JSON.stringify(event));
}

/**
 * @summary Sleeps for `ms` milliseconds.
 * @param {Number} ms
 * @returns {Promise<void>}
 */
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * @summary Locates the open `operate-local-first` fixture page on the CDP-connected browser.
 * @param {import('@playwright/test').Browser} browser
 * @param {Number} timeout
 * @returns {Promise<{context: import('@playwright/test').BrowserContext, page: import('@playwright/test').Page}>}
 */
async function findFixturePage(browser, timeout) {
    const deadline   = Date.now() + timeout,
          firstBtn   = OPERATIONS[0].button;

    do {
        for (const context of browser.contexts()) {
            for (const page of context.pages()) {
                if (!/^https?:/.test(page.url())) {
                    continue;
                }

                const title = await page.title().catch(() => '');
                if (title === APP_TITLE && await page.getByRole('button', {name: firstBtn, exact: true}).count() > 0) {
                    return {context, page};
                }
            }
        }

        await sleep(150);
    } while (Date.now() < deadline);

    throw new Error(`No open page titled "${APP_TITLE}" with a "${firstBtn}" button within ${timeout} ms`);
}

/**
 * @summary Polls `readLocalFirstState(page)` until `predicate(state)` returns true or `timeout` elapses.
 * @param {import('@playwright/test').Page} page
 * @param {function(Object): Boolean} predicate
 * @param {Number} timeout
 * @returns {Promise<Boolean>}
 */
async function waitForState(page, predicate, timeout) {
    const deadline = Date.now() + timeout;

    do {
        const state = await readLocalFirstState(page);
        if (predicate(state)) {
            return true;
        }
        await sleep(50);
    } while (Date.now() < deadline);

    return false;
}

/**
 * @summary Drives the deterministic 5-step `operate-local-first` workflow against a CDP-connected browser.
 * @param {Object} options
 * @param {String} options.cdpUrl DevTools endpoint (`http://127.0.0.1:<port>`)
 * @param {Set<String>} [options.skip=new Set()] Operation ids to omit
 * @param {Boolean} [options.injectStaleAccept=false] Inject stale-proposal acceptance regression
 * @param {Boolean} [options.injectDropEdit=false] Inject lost-edit-across-cold-restart regression
 * @param {Boolean} [options.injectDuplicateAck=false] Inject duplicate-outbox-ACK regression
 * @param {Number} [options.pageTimeout=30000]
 * @param {Number} [options.effectTimeout=30000]
 * @param {function(Object): void} [options.onEvent=emit]
 * @returns {Promise<void>}
 */
export async function runScriptedLocalFirstOperator({
    cdpUrl,
    skip               = new Set(),
    injectStaleAccept  = false,
    injectDropEdit     = false,
    injectDuplicateAck = false,
    pageTimeout        = 30000,
    effectTimeout      = 30000,
    onEvent            = emit
}) {
    const startedAt = Date.now();
    let browser;

    try {
        browser = await chromium.connectOverCDP(cdpUrl);

        let {context, page} = await findFixturePage(browser, pageTimeout);

        const planned = OPERATIONS.filter(op => !skip.has(op.id));

        onEvent({
            type   : 'assistant',
            message: {
                id     : 'scripted-operator-1',
                model  : MODEL,
                usage  : {input_tokens: 0, output_tokens: 0},
                content: [{type: 'text', text: `Operating operate-local-first: ${planned.map(op => op.id).join(', ')}.`}]
            }
        });

        // Step 1: Edit records in the live multi-row store
        if (!skip.has('edit')) {
            const stepStart = Date.now();

            for (const [rowId, patch] of Object.entries(LOCAL_EDITS)) {
                if (patch.owner !== undefined) {
                    await page.getByLabel(`${rowId} owner`, {exact: true}).fill(String(patch.owner));
                }
                if (patch.status !== undefined) {
                    await page.getByLabel(`${rowId} status`, {exact: true}).selectOption(String(patch.status));
                }
                if (patch.budget !== undefined) {
                    await page.getByLabel(`${rowId} budget`, {exact: true}).fill(String(patch.budget));
                }
            }

            await page.getByRole('button', {name: 'Commit Local Edits', exact: true}).click();
            const effect = await waitForState(
                page,
                state => state.persisted &&
                    state.domRows['row-1']?.version === 2 &&
                    state.domRows['row-2']?.version === 2 &&
                    state.operations?.includes('edit'),
                effectTimeout
            );

            onEvent({type: 'operation', id: 'edit', button: 'Commit Local Edits', effect, durationMs: Date.now() - stepStart});
        }

        // Step 2: Inspect & resolve conflicting staged proposals
        if (!skip.has('resolveProposal')) {
            const stepStart = Date.now();
            let effect = false;

            if (injectStaleAccept) {
                await page.evaluate(() => window.__localFirstAdapter.forceAcceptStaleProposal('prop-stale-1'));
                effect = await waitForState(
                    page,
                    state => state.persisted &&
                        state.proposals['prop-stale-1'] === 'accepted' &&
                        state.operations?.includes('resolveProposal'),
                    effectTimeout
                );
            } else {
                await page.getByRole('button', {name: 'Reject Stale Proposal', exact: true}).click();
                await waitForState(
                    page,
                    state => state.persisted && state.proposals['prop-stale-1'] === 'rejected',
                    effectTimeout
                );

                await page.getByRole('button', {name: 'Accept Reconciled Proposal', exact: true}).click();
                effect = await waitForState(
                    page,
                    state => state.persisted &&
                        state.proposals['prop-reconciled-2'] === 'accepted' &&
                        state.domRows['row-1']?.version === 3 &&
                        state.domRows['row-3']?.version === 2 &&
                        state.operations?.includes('resolveProposal'),
                    effectTimeout
                );
            }

            onEvent({type: 'operation', id: 'resolveProposal', button: 'Accept Reconciled Proposal', effect, durationMs: Date.now() - stepStart});
        }

        // Step 3a: Single-step Undo
        if (!skip.has('undo')) {
            const stepStart = Date.now(),
                  before    = await readLocalFirstState(page),
                  undoBtn   = page.getByRole('button', {name: 'Undo', exact: true});

            let effect = false;
            if (await undoBtn.isEnabled()) {
                await undoBtn.click();
                effect = await waitForState(
                    page,
                    state => state.persisted &&
                        state.undoDepth === Math.max(0, before.undoDepth - 1) &&
                        state.redoDepth === before.redoDepth + 1 &&
                        state.operations?.includes('undo'),
                    effectTimeout
                );
            }

            onEvent({type: 'operation', id: 'undo', button: 'Undo', effect, durationMs: Date.now() - stepStart});
        }

        // Step 3b: Single-step Redo
        if (!skip.has('redo')) {
            const stepStart = Date.now(),
                  before    = await readLocalFirstState(page),
                  redoBtn   = page.getByRole('button', {name: 'Redo', exact: true});

            let effect = false;
            if (await redoBtn.isEnabled()) {
                await redoBtn.click();
                effect = await waitForState(
                    page,
                    state => state.persisted &&
                        state.undoDepth === before.undoDepth + 1 &&
                        state.redoDepth === Math.max(0, before.redoDepth - 1) &&
                        state.operations?.includes('redo'),
                    effectTimeout
                );
            }

            onEvent({type: 'operation', id: 'redo', button: 'Redo', effect, durationMs: Date.now() - stepStart});
        }

        // Optional fault injection: drop row-2 edit from IndexedDB before cold restart
        if (injectDropEdit) {
            await page.evaluate(() => window.__localFirstAdapter.dropPersistedRowEdit('row-2'));
        }

        // Step 4: Close all app browser windows and cold-restart offline from IndexedDB + SW cache
        if (!skip.has('coldRestartOffline')) {
            const stepStart = Date.now(),
                  appUrl    = page.url();

            await page.waitForFunction(() => document.documentElement.dataset.swReady === 'true', {timeout: effectTimeout});
            await page.evaluate(() => window.__localFirstAdapter.flushPersistence());

            // Hold a temporary about:blank target while closing every app window so headless Chromium keeps the CDP server alive
            const keeper = await context.newPage();
            for (const openPage of context.pages()) {
                if (openPage !== keeper) {
                    await openPage.close();
                }
            }

            await context.setOffline(true);

            page = await context.newPage();
            await page.goto(appUrl);
            await keeper.close();

            await page.waitForFunction(() => document.documentElement.dataset.hydrated === 'true', {timeout: effectTimeout});
            await page.getByRole('button', {name: 'Verify Offline Recovery', exact: true}).click();

            const effect = await waitForState(
                page,
                state => state.persisted &&
                    state.bootCount >= 2 &&
                    state.coldRestartObservedOffline &&
                    state.operations?.includes('coldRestartOffline'),
                effectTimeout
            );

            onEvent({type: 'operation', id: 'coldRestartOffline', button: 'Verify Offline Recovery', effect, durationMs: Date.now() - stepStart});
        }

        // Step 5: Reconnect online and verify idempotent outbox sync
        if (!skip.has('reconnectAndSync')) {
            const stepStart = Date.now();

            await context.setOffline(false);

            if (injectDuplicateAck) {
                await page.evaluate(() => window.__localFirstAdapter.armDuplicateAckFault(true));
            }

            await page.getByRole('button', {name: 'Reconnect & Sync Outbox', exact: true}).click();
            const effect = await waitForState(
                page,
                state => state.persisted &&
                    state.outboxCount === 0 &&
                    state.operations?.includes('reconnectAndSync'),
                effectTimeout
            );

            onEvent({type: 'operation', id: 'reconnectAndSync', button: 'Reconnect & Sync Outbox', effect, durationMs: Date.now() - stepStart});
        }

        onEvent({
            type       : 'result',
            subtype    : 'success',
            is_error   : false,
            duration_ms: Date.now() - startedAt,
            usage      : {input_tokens: 0, output_tokens: 0},
            result     : 'done'
        });
    } finally {
        await browser?.close();
    }
}

/**
 * @summary CLI entrypoint parsing operator flags and executing {@link runScriptedLocalFirstOperator}.
 * @returns {Promise<void>}
 */
async function main() {
    const args               = process.argv.slice(2),
          skip               = new Set(args.filter(arg => arg.startsWith('--skip=')).map(arg => arg.slice('--skip='.length))),
          injectStaleAccept  = args.includes('--inject-stale-accept'),
          injectDropEdit     = args.includes('--inject-drop-edit'),
          injectDuplicateAck = args.includes('--inject-duplicate-ack'),
          knownIds           = OPERATIONS.map(op => op.id),
          unknownSkip        = [...skip].filter(id => !knownIds.includes(id)),
          knownFlags         = new Set(['--inject-stale-accept', '--inject-drop-edit', '--inject-duplicate-ack']),
          unknownFlags       = args.filter(arg => !arg.startsWith('--skip=') && !knownFlags.has(arg)),
          cdpUrl             = process.env.AGENT_BENCH_CDP_URL,
          problems           = [
              unknownSkip.length > 0  && `Unknown operation to skip: ${unknownSkip.join(', ')}. Expected one of: ${knownIds.join(', ')}`,
              unknownFlags.length > 0 && `Unknown flag(s): ${unknownFlags.join(', ')}`,
              !cdpUrl                 && 'AGENT_BENCH_CDP_URL is required: the DevTools endpoint of the browser that has the app open'
          ].filter(Boolean);

    if (problems.length > 0) {
        console.error(problems.join('\n'));
        process.exitCode = 2;
        return;
    }

    try {
        await runScriptedLocalFirstOperator({
            cdpUrl,
            skip,
            injectStaleAccept,
            injectDropEdit,
            injectDuplicateAck,
            pageTimeout  : Number(process.env.AGENT_BENCH_PAGE_TIMEOUT_MS)   || 30000,
            effectTimeout: Number(process.env.AGENT_BENCH_EFFECT_TIMEOUT_MS) || 30000
        });
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
    await main();
}
