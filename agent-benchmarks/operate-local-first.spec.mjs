import {test, expect}    from '@playwright/test';
import {spawn}           from 'node:child_process';
import fs                from 'fs-extra';
import os                from 'node:os';
import path              from 'node:path';
import {pathToFileURL}   from 'node:url';
import {
    OPERATE_LOCAL_FIRST_TASK,
    TASK_DECLARATIONS,
    allocateFreePort,
    isAgentTranscriptEvent
} from './runner/runAgentBenchmark.mjs';
import {
    coldRestartBrowserOffline,
    launchPersistentBrowser,
    openFixturePage,
    startFixtureServer
} from './tasks/operate-local-first/apps.mjs';
import {
    checkOperateEndState,
    readGridState,
    readLocalFirstState
} from './tasks/operate-local-first/checker.mjs';
import {
    EXPECTED_END_STATE,
    JOURNAL_ATTRIBUTE,
    LOCAL_EDITS,
    OPERATIONS
} from './tasks/operate-local-first/operations.mjs';

/**
 * @summary End-to-end verification suite for the `operate-local-first` Agent Operate benchmark task:
 * proves `TASK_DECLARATIONS` contract parity, deterministic scripted execution over CDP against real Chromium,
 * real IndexedDB, real offline cold restarts (both CDP window close/reopen and full Chromium process termination),
 * real mock `/api/sync` idempotency tracking, and reliable regression detection by `checker.mjs`.
 */

const ROOT_DIR      = path.resolve(import.meta.dirname, '..'),
      SCRIPTED_RUN  = path.join(ROOT_DIR, 'agent-benchmarks/tasks/operate-local-first/scripted-run.mjs'),
      OPERATION_IDS = OPERATIONS.map(({id}) => id);

/**
 * @summary Spawns the scripted no-model operator against `cdpUrl` and parses its JSONL stdout.
 * @param {String} cdpUrl
 * @param {String[]} [args=[]]
 * @returns {Promise<{code: Number, events: Object[], stderr: String}>}
 */
async function runScriptedOperator(cdpUrl, args = []) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [SCRIPTED_RUN, ...args], {
            env  : {...process.env, AGENT_BENCH_CDP_URL: cdpUrl},
            stdio: ['ignore', 'pipe', 'pipe']
        });
        let stdout = '',
            stderr = '';

        child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
        child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
        child.on('error', reject);
        child.on('close', code => resolve({
            code,
            events: stdout.split('\n').filter(Boolean).map(line => JSON.parse(line)),
            stderr
        }));
    });
}

/**
 * @summary Creates an isolated browser session (persistent `userDataDir` + CDP port + live fixture page),
 * invokes `fn`, and tears down browser and profile cleanly in `finally`.
 * @param {Object} fixtureServer
 * @param {function({context: Object, page: Object, cdpUrl: String, cdpPort: Number, userDataDir: String, pageErrors: String[]}): Promise<void>} fn
 * @returns {Promise<void>}
 */
async function withFixtureBrowser(fixtureServer, fn) {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-local-first-profile-')),
          cdpPort     = await allocateFreePort(0),
          cdpUrl      = `http://127.0.0.1:${cdpPort}`,
          pageErrors  = [];

    fixtureServer.setOffline(false);
    fixtureServer.resetLedger();

    let context = await launchPersistentBrowser({userDataDir, cdpPort});
    const session = {
        get context() { return context; },
        set context(next) { context = next; },
        cdpPort,
        cdpUrl,
        userDataDir,
        pageErrors
    };

    try {
        const page = await openFixturePage(context, fixtureServer.appUrl, {
            onPage: p => p.on('pageerror', error => pageErrors.push(error.message))
        });

        await fn({...session, page, setContext: next => { context = next; }});
    } finally {
        await context?.close().catch(() => {});
        await fs.remove(userDataDir);
    }
}

test.describe('operate-local-first: registration, deterministic pass, and regression detection', () => {
    test.describe.configure({mode: 'serial'});

    let fixtureServer;

    test.beforeAll(async () => {
        fixtureServer = await startFixtureServer();
    });

    test.afterAll(async () => {
        await fixtureServer?.close();
    });

    test('registers operate-local-first in TASK_DECLARATIONS matching the checker contract', async () => {
        expect(OPERATE_LOCAL_FIRST_TASK).toBe('operate-local-first');
        expect(Object.hasOwn(TASK_DECLARATIONS, OPERATE_LOCAL_FIRST_TASK)).toBe(true);

        const decl = TASK_DECLARATIONS[OPERATE_LOCAL_FIRST_TASK];
        expect(decl.promptPath).toBe('agent-benchmarks/tasks/operate-local-first/PROMPT.md');
        expect(decl.checker).toBe('agent-benchmarks/tasks/operate-local-first/checker.mjs');
        expect(decl.verifySpec).toBeUndefined();
        expect(decl.agentPrompt).toContain('{promptPath}');

        expect(await fs.pathExists(path.join(ROOT_DIR, decl.promptPath))).toBe(true);
        expect(await fs.pathExists(path.join(ROOT_DIR, decl.checker))).toBe(true);

        const promptMd = await fs.readFile(path.join(ROOT_DIR, decl.promptPath), 'utf8');
        expect(promptMd).toContain('Commit Local Edits');
        expect(promptMd).toContain('Reject Stale Proposal');
        expect(promptMd).toContain('Accept Reconciled Proposal');
        expect(promptMd).toContain('Verify Offline Recovery');
        expect(promptMd).toContain('Reconnect & Sync Outbox');

        const checkerModule = await import(pathToFileURL(path.join(ROOT_DIR, decl.checker)).href);
        expect(typeof checkerModule.checkOperateEndState).toBe('function');
        expect(typeof checkerModule.readLocalFirstState).toBe('function');
        expect(typeof checkerModule.readGridState).toBe('function');
    });

    test('scripted-run.mjs passes deterministically over CDP with real IndexedDB, offline cold restart, and idempotent ACK sync', async () => {
        test.setTimeout(120000);

        await withFixtureBrowser(fixtureServer, async ({context, cdpUrl, pageErrors}) => {
            const initialGrid = await readGridState(context.pages()[0], 'stub');
            expect(initialGrid.gridRowCount).toBe(EXPECTED_END_STATE.rowCount);

            const {code, events, stderr} = await runScriptedOperator(cdpUrl);

            expect(code, stderr).toBe(0);
            expect(events[0].type).toBe('assistant');
            expect(isAgentTranscriptEvent(events[0])).toBe(true);
            expect(events.filter(e => e.type === 'operation').map(({id, effect}) => ({id, effect}))).toEqual(
                OPERATIONS.map(({id}) => ({id, effect: true}))
            );
            expect(events.at(-1).type).toBe('result');

            const activePage = context.pages()[0];
            expect(activePage).toBeDefined();

            const verdict = await checkOperateEndState({page: activePage, syncServer: fixtureServer});

            expect(verdict.pass, JSON.stringify(verdict.checks, null, 2)).toBe(true);
            expect(verdict.score).toBe(1);
            expect(verdict.reason).toBeNull();
            expect(verdict.sequence).toEqual({pass: true, expected: OPERATION_IDS, observed: OPERATION_IDS, reason: null});
            expect(verdict.state.bootCount).toBeGreaterThanOrEqual(2);
            expect(verdict.state.coldRestartObservedOffline).toBe(true);
            expect(verdict.state.offlineRecoveryVerified).toBe(true);
            expect(verdict.state.outboxCount).toBe(0);
            expect(verdict.state.undoDepth).toBe(2);
            expect(verdict.state.redoDepth).toBe(0);
            expect(verdict.state.syncLedger.duplicateCount).toBe(0);
            expect(verdict.state.syncLedger.ackedMutationIds).toEqual([...EXPECTED_END_STATE.mutationIds]);
            expect(await activePage.locator(`[${JOURNAL_ATTRIBUTE}]`).getAttribute(JOURNAL_ATTRIBUTE)).toBe(OPERATION_IDS.join(' '));

            // Also confirm HTTP /api/sync/ledger fallback works when syncServer handle is omitted
            const fallbackVerdict = await checkOperateEndState({page: activePage});
            expect(fallbackVerdict.pass, JSON.stringify(fallbackVerdict.checks, null, 2)).toBe(true);
            expect(pageErrors).toEqual([]);
        });
    });

    test('survives full browser process termination and cold offline restart from on-disk IndexedDB with zero server requests while offline', async () => {
        test.setTimeout(120000);

        await withFixtureBrowser(fixtureServer, async ({context, page, cdpPort, userDataDir, pageErrors, setContext}) => {
            // Step 1: Edit row-1 and row-2 and commit
            for (const [rowId, patch] of Object.entries(LOCAL_EDITS)) {
                if (patch.owner !== undefined) await page.getByLabel(`${rowId} owner`, {exact: true}).fill(String(patch.owner));
                if (patch.status !== undefined) await page.getByLabel(`${rowId} status`, {exact: true}).selectOption(String(patch.status));
                if (patch.budget !== undefined) await page.getByLabel(`${rowId} budget`, {exact: true}).fill(String(patch.budget));
            }
            await page.getByRole('button', {name: 'Commit Local Edits', exact: true}).click();
            await expect.poll(async () => (await readLocalFirstState(page)).domRows['row-1']?.version).toBe(2);

            // Guard check: attempting to accept stale prop-stale-1 through the normal UI button is refused
            await page.getByRole('button', {name: 'Accept Stale Proposal', exact: true}).click();
            await expect(page.locator('#conflict-banner')).toContainText(/refused stale proposal prop-stale-1/i);
            const afterStaleAttempt = await readLocalFirstState(page);
            expect(afterStaleAttempt.proposals['prop-stale-1']).toBe('pending');
            expect(afterStaleAttempt.domRows['row-2'].owner).toBe('E. Rivera');

            // Step 2: Reject stale proposal and accept reconciled proposal
            await page.getByRole('button', {name: 'Reject Stale Proposal', exact: true}).click();
            await page.getByRole('button', {name: 'Accept Reconciled Proposal', exact: true}).click();
            await expect.poll(async () => (await readLocalFirstState(page)).domRows['row-1']?.version).toBe(3);

            // Step 3: Undo & Redo
            await page.getByRole('button', {name: 'Undo', exact: true}).click();
            await expect.poll(async () => (await readLocalFirstState(page)).undoDepth).toBe(1);
            await page.getByRole('button', {name: 'Redo', exact: true}).click();
            await expect.poll(async () => (await readLocalFirstState(page)).undoDepth).toBe(2);

            // Step 4: Terminate Chromium completely, enable server offline gate, relaunch offline on same userDataDir
            fixtureServer.setOffline(true);
            const restarted = await coldRestartBrowserOffline({
                context,
                userDataDir,
                cdpPort,
                url   : fixtureServer.appUrl,
                onPage: p => p.on('pageerror', error => pageErrors.push(error.message))
            });
            setContext(restarted.context);

            const hydratedOffline = await readLocalFirstState(restarted.page);
            expect(hydratedOffline.online).toBe(false);
            expect(hydratedOffline.bootCount).toBe(2);
            expect(hydratedOffline.coldRestartObservedOffline).toBe(true);
            expect(hydratedOffline.domRows['row-1']).toEqual(EXPECTED_END_STATE.rows['row-1']);
            expect(hydratedOffline.domRows['row-2']).toEqual(EXPECTED_END_STATE.rows['row-2']);
            expect(hydratedOffline.domRows['row-3']).toEqual(EXPECTED_END_STATE.rows['row-3']);
            expect(hydratedOffline.undoDepth).toBe(2);
            expect(hydratedOffline.outboxCount).toBe(2);
            expect(fixtureServer.getOfflineRequestCount()).toBe(0);

            await restarted.page.getByRole('button', {name: 'Verify Offline Recovery', exact: true}).click();
            await expect.poll(async () => (await readLocalFirstState(restarted.page)).offlineRecoveryVerified).toBe(true);

            // Step 5: Reconnect online and sync outbox idempotently
            fixtureServer.setOffline(false);
            await restarted.context.setOffline(false);
            await restarted.page.getByRole('button', {name: 'Reconnect & Sync Outbox', exact: true}).click();
            await expect.poll(async () => (await readLocalFirstState(restarted.page)).outboxCount).toBe(0);

            const verdict = await checkOperateEndState({page: restarted.page, syncServer: fixtureServer});
            expect(verdict.pass, JSON.stringify(verdict.checks, null, 2)).toBe(true);
            expect(verdict.reason).toBeNull();
            expect(pageErrors).toEqual([]);
        });
    });

    test('checker catches injected stale-proposal acceptance clobbering unrelated local edits', async () => {
        test.setTimeout(120000);

        await withFixtureBrowser(fixtureServer, async ({context, cdpUrl, pageErrors}) => {
            const {code, stderr} = await runScriptedOperator(cdpUrl, ['--inject-stale-accept']);
            expect(code, stderr).toBe(0);

            const activePage = context.pages()[0],
                  verdict    = await checkOperateEndState({page: activePage, syncServer: fixtureServer});

            expect(verdict.pass).toBe(false);
            expect(verdict.reason).toBe('stale-proposal-accepted');
            expect(verdict.checks.proposalResolution.pass).toBe(false);
            expect(verdict.checks.proposalResolution.reason).toBe('stale-proposal-accepted');
            expect(verdict.checks.rowIntegrity.pass).toBe(false);
            expect(verdict.state.proposals['prop-stale-1']).toBe('accepted');
            expect(verdict.state.domRows['row-2'].owner).toBe('Legacy Bot');
            expect(pageErrors).toEqual([]);
        });
    });

    test('checker catches injected lost edit across offline cold restart', async () => {
        test.setTimeout(120000);

        await withFixtureBrowser(fixtureServer, async ({context, cdpUrl, pageErrors}) => {
            const {code, stderr} = await runScriptedOperator(cdpUrl, ['--inject-drop-edit']);
            expect(code, stderr).toBe(0);

            const activePage = context.pages()[0],
                  verdict    = await checkOperateEndState({page: activePage, syncServer: fixtureServer});

            expect(verdict.pass).toBe(false);
            expect(verdict.reason).toBe('lost-edit-after-cold-restart');
            expect(verdict.checks.rowIntegrity.pass).toBe(false);
            expect(verdict.checks.rowIntegrity.reason).toBe('lost-edit-after-cold-restart');
            expect(verdict.checks.offlineColdRestart.pass).toBe(false);
            expect(verdict.checks.offlineColdRestart.reason).toBe('lost-edit-after-cold-restart');
            expect(verdict.state.domRows['row-2'].owner).toBe('M. Chen');
            expect(verdict.state.domRows['row-2'].version).toBe(1);
            expect(pageErrors).toEqual([]);
        });
    });

    test('checker catches injected duplicate outbox ACK writes on reconnect', async () => {
        test.setTimeout(120000);

        await withFixtureBrowser(fixtureServer, async ({context, cdpUrl, pageErrors}) => {
            const {code, stderr} = await runScriptedOperator(cdpUrl, ['--inject-duplicate-ack']);
            expect(code, stderr).toBe(0);

            const activePage = context.pages()[0],
                  verdict    = await checkOperateEndState({page: activePage, syncServer: fixtureServer});

            expect(verdict.pass).toBe(false);
            expect(verdict.reason).toBe('duplicate-outbox-ack');
            expect(verdict.checks.idempotentSync.pass).toBe(false);
            expect(verdict.checks.idempotentSync.reason).toBe('duplicate-outbox-ack');
            expect(verdict.state.syncLedger.duplicateCount).toBe(1);
            expect(verdict.state.syncLedger.duplicateMutationIds).toEqual(['mut-edit-1']);
            expect(verdict.checks.rowIntegrity.pass).toBe(true);
            expect(verdict.checks.proposalResolution.pass).toBe(true);
            expect(pageErrors).toEqual([]);
        });
    });

    test('checker catches a skipped workflow step in both state checks and operation sequence', async () => {
        test.setTimeout(120000);

        await withFixtureBrowser(fixtureServer, async ({context, cdpUrl, pageErrors}) => {
            const {code, stderr} = await runScriptedOperator(cdpUrl, ['--skip=undo']);
            expect(code, stderr).toBe(0);

            const activePage = context.pages()[0],
                  verdict    = await checkOperateEndState({page: activePage, syncServer: fixtureServer});

            expect(verdict.pass).toBe(false);
            expect(verdict.checks.undoRedoIntegrity.pass).toBe(false);
            expect(verdict.sequence).toMatchObject({pass: false, reason: 'missing'});
            expect(pageErrors).toEqual([]);
        });
    });
});
