import assert          from 'node:assert/strict';
import fs              from 'node:fs';
import os              from 'node:os';
import path            from 'node:path';
import {describe, it}  from 'node:test';
import {fileURLToPath} from 'node:url';
import {
    COLUMNS,
    GRID_LAYOUT,
    applyEditToRow,
    createRow,
    datasetSize,
    generateDataset,
    initialKeyedEdits,
    mergeRowsWithEdits,
    rapidOfflineEdits,
    warmupOfflineEdits
} from '../../apps/suites/shared/localFirst/dataset.mjs';
import {
    LOCAL_FIRST_MANIFEST_FILENAME,
    LOCAL_FIRST_OFFLINE_CLIENT_FILENAME,
    LOCAL_FIRST_ONLINE_CONTROL_FILENAME,
    LOCAL_FIRST_PROBE_WORKER_FILENAME,
    LOCAL_FIRST_SW_FILENAME,
    generateNeoLocalFirstPrecache,
    generateReactLocalFirstPrecache
} from '../../apps/suites/shared/localFirst/generatePrecache.mjs';
import {IDB_WRITE_OPTIONS} from '../../apps/suites/shared/localFirst/idbHelpers.mjs';
import * as offlineClient  from '../../apps/suites/shared/localFirst/offlineClient.mjs';
import {buildLocalFirstViteConfig} from '../../apps/suites/react/apps/localFirst/vite.config.mjs';
import {discoverSuiteInputs}       from '../../apps/suites/react/vite.config.mjs';
import {installAfterPaintStampInBrowser} from '../utils/browser-test-helpers.mjs';
import {
    collectFrameworkVersions,
    collectHostMetadata,
    formatReceiptMarkdown,
    writeReceipt
} from '../utils/receipt-writer.mjs';
import {pairedComparisonSummary} from '../utils/stats.mjs';
import {
    DEFAULT_LOCAL_FIRST_OUTPUT_REL_DIR,
    LOCAL_FIRST_COLD_START_OPENING_NOTE,
    LOCAL_FIRST_PUBLICATION_POLICY,
    LOCAL_FIRST_TIMING_TIE_TOLERANCE_MS,
    buildLocalFirstReceipt,
    checkLocalFirstQuietHost,
    resolveLocalFirstRunConfig
} from './local-first-receipt.mjs';

/**
 * @module tests/suites/local-first.contract.test
 * @summary Fast zero-network Node native contract tests verifying the shared deterministic dataset, locked
 * 32px row geometry, post-paint clock gating (no pre-paint `waitForNextPaint`), row-exact DOM checks for
 * both Neo and React, isolated modular React Local-First Vite bundle, explicit strict IDB durability,
 * single-source precache SW generation, shared receipt-writer deduplication, and honest receipt wording.
 */

const __filename = fileURLToPath(import.meta.url);
const repoRoot   = path.resolve(path.dirname(__filename), '../..');

/**
 * @summary Creates a lightweight synthetic DOM fixture representing either Neo.mjs or React Local-First markup
 * so row-exact selector matching and post-paint edit sequencing can be tested deterministically in Node.
 * @param {Object} options
 * @param {'neo'|'react'} options.arm
 * @param {Object[]} options.rows
 * @param {String} [options.lastEditId='']
 * @param {String} [options.lastEditNote='']
 * @param {String} [options.metaText='']
 * @returns {{doc: Object, mutate: (patch: Object) => void, observers: Set<Object>}}
 */
function createSyntheticGridDom({
    arm,
    rows,
    lastEditId   = '',
    lastEditNote = '',
    metaText     = ''
}) {
    const observers = new Set();
    const state     = {
        lastEditId,
        lastEditNote,
        metaText,
        rows: rows.map(row => ({...row}))
    };

    const makeCell = text => ({textContent: String(text)});

    const makeRowElement = row => ({
        getAttribute(name) {
            if (name === 'data-record-id') return row.recordIdAttr ?? String(row.id);
            if (name === 'row-id') return String(row.id);
            return null;
        },
        querySelector(selector) {
            if (selector === '.neo-grid-cell[data-field="id"]') {
                return makeCell(row.id);
            }
            if (selector === '.neo-grid-cell[data-field="notes"]' || selector === '.ag-cell[col-id="notes"]') {
                return makeCell(row.notes);
            }
            return null;
        }
    });

    const root = {
        getAttribute(name) {
            if (name === 'data-last-edit-id') return String(state.lastEditId);
            if (name === 'data-last-edit-note') return state.lastEditNote;
            return null;
        },
        querySelector(selector) {
            if (selector === '.localfirst-meta') {
                return makeCell(state.metaText);
            }

            const neoDirect = selector.match(/^\.neo-grid-row\[data-record-id="([^"]+)"\] \.neo-grid-cell\[data-field="notes"\]$/);
            if (neoDirect) {
                const match = state.rows.find(r => (r.recordIdAttr ?? String(r.id)) === neoDirect[1]);
                return match ? makeCell(match.notes) : null;
            }

            const reactDirect = selector.match(/^\.ag-row\[row-id="([^"]+)"\] \.ag-cell\[col-id="notes"\]$/);
            if (reactDirect) {
                const match = state.rows.find(r => String(r.id) === reactDirect[1]);
                return match ? makeCell(match.notes) : null;
            }

            return null;
        },
        querySelectorAll(selector) {
            if (selector === '.neo-grid-row') {
                return state.rows.map(makeRowElement);
            }
            if (selector === '.neo-grid-cell[data-field="notes"]' || selector === '.ag-cell[col-id="notes"]') {
                return state.rows.map(r => makeCell(r.notes));
            }
            return [];
        }
    };

    const doc = {
        body           : root,
        documentElement: root,
        querySelector(selector) {
            if (selector === `[data-local-first-app="${arm}"]`) {
                return root;
            }
            return root.querySelector(selector);
        },
        querySelectorAll(selector) {
            return root.querySelectorAll(selector);
        }
    };

    const mutate = ({editId, notes, meta, targetRowId = editId}) => {
        if (editId !== undefined) state.lastEditId = String(editId);
        if (notes !== undefined) state.lastEditNote = notes;
        if (meta !== undefined) state.metaText = meta;
        const target = state.rows.find(r => r.id === targetRowId);
        if (target && notes !== undefined) {
            target.notes = notes;
        }
        for (const observer of [...observers]) {
            observer.notify();
        }
    };

    return {doc, mutate, observers};
}

/**
 * @summary Builds a deterministic mock browser window with controllable `requestAnimationFrame`, microtasks,
 * `MessageChannel`, and `MutationObserver` queues to test `stampAfterPaint` integration without a browser.
 * @param {Set<Object>} observers
 * @returns {Object}
 */
function createMockBrowserWindow(observers) {
    let nowMs              = 100;
    const queuedFrames     = [];
    const queuedMicrotasks = [];
    const queuedTasks      = [];

    class MockMessageChannel {
        constructor() {
            this.port1 = {onmessage: null, close() {}};
            this.port2 = {
                close() {},
                postMessage: data => {
                    queuedTasks.push(() => this.port1.onmessage?.({data}));
                }
            };
        }
    }

    class MockMutationObserver {
        constructor(callback) {
            this.callback  = callback;
            this.connected = false;
        }

        observe() {
            this.connected = true;
            observers.add(this);
        }

        disconnect() {
            this.connected = false;
            observers.delete(this);
        }

        notify() {
            if (!this.connected) return;
            queuedMicrotasks.push(() => {
                if (this.connected) {
                    this.callback([], this);
                }
            });
        }
    }

    const win = {
        MessageChannel  : MockMessageChannel,
        MutationObserver: MockMutationObserver,
        performance     : {
            timeOrigin: 1000,
            now       : () => nowMs
        },
        queueMicrotask(fn) {
            queuedMicrotasks.push(fn);
        },
        requestAnimationFrame(cb) {
            const entry = {cb};
            queuedFrames.push(entry);
            return queuedFrames.length;
        }
    };

    installAfterPaintStampInBrowser(win);

    const drainMicrotasks = () => {
        while (queuedMicrotasks.length > 0) {
            queuedMicrotasks.shift()();
        }
    };

    const advanceToNextFrame = (deltaMs = 16) => {
        nowMs += deltaMs;
        const frame = queuedFrames.shift();
        assert.ok(frame, 'Expected a queued animation frame callback');
        frame.cb(nowMs);
        drainMicrotasks();
    };

    const flushPaintTask = (deltaMs = 2) => {
        nowMs += deltaMs;
        const task = queuedTasks.shift();
        assert.ok(task, 'Expected a queued post-paint MessageChannel task');
        task();
    };

    return {
        advanceToNextFrame,
        advanceTime(deltaMs) {
            nowMs += deltaMs;
        },
        drainMicrotasks,
        flushPaintTask,
        queuedFrames,
        queuedTasks,
        win
    };
}

/**
 * @summary Builds synthetic complete paired metrics (including a Neo cold-boot loss) for receipt policy tests.
 * @param {Number} pairs
 * @returns {Object[]}
 */
function buildSyntheticMetrics(pairs) {
    return [
        pairedComparisonSummary(Array.from({length: pairs}, () => ({neo: 520, react: 315})), {
            label        : 'Cold offline Time-to-Usable (post-paint)',
            unit         : 'ms',
            lowerIsBetter: true,
            plannedPairs : pairs
        }),
        pairedComparisonSummary(Array.from({length: pairs}, () => ({neo: 16.7, react: 33.4})), {
            label        : 'Hydration max rAF frame interval',
            unit         : 'ms',
            lowerIsBetter: true,
            plannedPairs : pairs
        })
    ];
}

/**
 * @summary Evaluates a synthetic receipt scenario through `resolveLocalFirstRunConfig`, `checkLocalFirstQuietHost`, and `buildLocalFirstReceipt`.
 * @param {Object} [options]
 * @returns {{receipt: Object, markdown: String, quietCheck: Object, runConfig: Object}}
 */
function evaluatePolicyScenario({
    env        = {},
    loadBefore = [1.0, 1.0, 1.0],
    loadAfter  = [1.0, 1.0, 1.0],
    parity     = {neoRowHeightPx: 32, reactRowHeightPx: 32, neoVisibleRows: 20, reactVisibleRows: 20}
} = {}) {
    const runConfig  = resolveLocalFirstRunConfig(env, {repoRoot});
    const quietCheck = checkLocalFirstQuietHost({runConfig, loadavg: loadBefore});
    const versions   = collectFrameworkVersions();
    const host       = collectHostMetadata({
        commit    : '0123456789abcdef0123456789abcdef01234567',
        browser   : 'Chromium Headless Shell 145.0.0.0',
        loadBefore,
        loadAfter,
        cwd       : repoRoot
    });
    const receipt = buildLocalFirstReceipt({
        pairs     : runConfig.pairs,
        warmup    : runConfig.warmup,
        parity,
        metrics   : buildSyntheticMetrics(runConfig.pairs),
        host,
        quietCheck,
        versions
    });
    const markdown = formatReceiptMarkdown(receipt);
    return {receipt, markdown, quietCheck, runConfig};
}

describe('local-first shared dataset and locked geometry contract', () => {
    it('generates deterministic 50,000-row dataset, 25 initial + 25 rapid keyed edits, and locked 32px geometry', () => {
        assert.equal(datasetSize, 50000);
        assert.equal(GRID_LAYOUT.rowHeight, 32);
        assert.equal(GRID_LAYOUT.headerHeight, 36);
        assert.equal(GRID_LAYOUT.toolbarHeight, 48);
        assert.deepEqual(GRID_LAYOUT.viewport, {width: 1280, height: 720});
        assert.equal(COLUMNS.length, 9);
        assert.deepEqual(IDB_WRITE_OPTIONS, {durability: 'strict'});

        const totalColumnWidth = COLUMNS.reduce((sum, col) => sum + col.width, 0);
        assert.ok(totalColumnWidth < GRID_LAYOUT.viewport.width, 'Columns must fit viewport width without horizontal scrollbar drift');

        const rowsA = generateDataset(25);
        const rowsB = generateDataset(25);
        assert.deepEqual(rowsA, rowsB);
        assert.equal(rowsA[0].sku, 'SKU-00001');
        assert.equal(rowsA[24].sku, 'SKU-00025');

        assert.equal(initialKeyedEdits.length, 25);
        assert.equal(rapidOfflineEdits.length, 25);
        assert.equal(warmupOfflineEdits.length, 5);

        const combinedIds = new Set([
            ...initialKeyedEdits.map(e => e.id),
            ...rapidOfflineEdits.map(e => e.id)
        ]);
        assert.equal(combinedIds.size, 38);

        const merged = mergeRowsWithEdits(
            [createRow(1), createRow(2), createRow(50000)],
            [initialKeyedEdits[0], rapidOfflineEdits[0], initialKeyedEdits[24]]
        );
        assert.deepEqual(merged[0], applyEditToRow(createRow(1), rapidOfflineEdits[0]));
        assert.deepEqual(merged[2], applyEditToRow(createRow(50000), initialKeyedEdits[24]));
    });
});

describe('post-paint clock and equal painted-state sequencing contract', () => {
    it('deletes waitForNextPaint, requires stampAfterPaint, and waits for post-paint completion on every sequential edit', async () => {
        assert.equal('waitForNextPaint' in offlineClient, false, 'waitForNextPaint must be deleted');

        const offlineClientSrc = fs.readFileSync(
            path.join(repoRoot, 'apps/suites/shared/localFirst/offlineClient.mjs'),
            'utf8'
        );
        assert.doesNotMatch(offlineClientSrc, /\bwaitForNextPaint\b/);

        const specSrc = fs.readFileSync(
            path.join(repoRoot, 'tests/suites/local-first.spec.mjs'),
            'utf8'
        );
        assert.match(specSrc, /installAfterPaintStampInBrowser/);
        assert.doesNotMatch(specSrc, /\bwaitForNextPaint\b/);

        const edits = [
            {id: 1, notes: 'Offline edit 1 for row 1'},
            {id: 2, notes: 'Offline edit 2 for row 2'}
        ];

        // Missing stampAfterPaint must fail loudly instead of falling back to pre-paint timing
        const bareDom = createSyntheticGridDom({
            arm : 'react',
            rows: [{id: 1, notes: 'Baseline 1'}, {id: 2, notes: 'Baseline 2'}]
        });
        await assert.rejects(
            () => offlineClient.runSequentialPaintedEdits({
                arm            : 'react',
                edits,
                applySingleEdit: async () => ({durability: 'strict'}),
                win            : {performance: {timeOrigin: 0, now: () => 0}},
                doc            : bareDom.doc
            }),
            /stampAfterPaint/
        );

        // Normal-task DOM commit (React path): edit 2 must NOT dispatch until edit 1 finishes frame + post-paint task
        const reactDom    = createSyntheticGridDom({
            arm : 'react',
            rows: [{id: 1, notes: 'Baseline 1'}, {id: 2, notes: 'Baseline 2'}]
        });
        const reactClock  = createMockBrowserWindow(reactDom.observers);
        const dispatched  = [];

        const reactRunPromise = offlineClient.runSequentialPaintedEdits({
            arm            : 'react',
            edits,
            applySingleEdit: async edit => {
                dispatched.push(edit.id);
                reactClock.advanceTime(3);
                reactDom.mutate({editId: edit.id, notes: edit.notes, meta: `Last: ${edit.notes}`});
                return {durability: 'strict'};
            },
            win: reactClock.win,
            doc: reactDom.doc
        });

        await Promise.resolve();
        reactClock.drainMicrotasks();
        assert.deepEqual(dispatched, [1], 'Edit 2 must wait until edit 1 finishes post-paint');
        assert.equal(reactClock.queuedFrames.length, 1, 'Normal-task DOM commit must wait for next animation frame');
        assert.equal(reactClock.queuedTasks.length, 0);

        reactClock.advanceToNextFrame(14);
        assert.equal(reactClock.queuedTasks.length, 1, 'Post-paint MessageChannel task queued after frame');
        assert.deepEqual(dispatched, [1], 'Edit 2 still blocked before post-paint task completes');

        reactClock.flushPaintTask(2);
        await new Promise(resolve => setImmediate(resolve));
        reactClock.drainMicrotasks();
        assert.deepEqual(dispatched, [1, 2], 'Edit 2 dispatches only after edit 1 post-paint task completes');
        assert.equal(reactClock.queuedFrames.length, 1);

        reactClock.advanceToNextFrame(14);
        reactClock.flushPaintTask(2);
        const reactResult = await reactRunPromise;

        assert.equal(reactResult.paintedStates, 2);
        assert.equal(reactResult.inFrameCount, 0);
        assert.equal(reactResult.durability, 'strict');
        assert.deepEqual(reactResult.domValidPerEditMs, [3, 3]);
        assert.deepEqual(reactResult.perEditMs, [19, 19]);
        assert.ok(reactResult.perEditMs[0] > reactResult.domValidPerEditMs[0], 'Post-paint latency must exceed pre-paint DOM-valid latency');

        // In-rAF DOM commit (Neo path): queues post-paint MessageChannel task directly without extra +1 frame
        const neoDom   = createSyntheticGridDom({
            arm : 'neo',
            rows: [{id: 1, notes: 'Baseline 1', recordIdAttr: '1'}]
        });
        const neoClock = createMockBrowserWindow(neoDom.observers);

        const neoRunPromise = offlineClient.runSequentialPaintedEdits({
            arm            : 'neo',
            edits          : [edits[0]],
            applySingleEdit: async edit => {
                neoClock.win.requestAnimationFrame(() => {
                    neoDom.mutate({editId: edit.id, notes: edit.notes, meta: `Last: ${edit.notes}`});
                });
                return {durability: 'strict'};
            },
            win: neoClock.win,
            doc: neoDom.doc
        });

        await Promise.resolve();
        assert.equal(neoClock.queuedFrames.length, 1);
        neoClock.advanceToNextFrame(16);
        assert.equal(neoClock.queuedFrames.length, 0, 'In-frame DOM commit must not schedule a second animation frame');
        assert.equal(neoClock.queuedTasks.length, 1, 'In-frame DOM commit queues post-paint task directly');

        neoClock.flushPaintTask(2);
        const neoResult = await neoRunPromise;
        assert.equal(neoResult.paintedStates, 1);
        assert.equal(neoResult.inFrameCount, 1);
        assert.deepEqual(neoResult.domValidPerEditMs, [16]);
        assert.deepEqual(neoResult.perEditMs, [18]);
    });
});

describe('row-exact DOM cell matching contract (zero loose fallback)', () => {
    it('rejects a matching note placed on a different row and matches only the exact target row on both Neo and React', () => {
        const targetEdit = {id: 1, notes: 'Offline rapid edit 1 for row 1'};

        // 1. Neo with internal record IDs (e.g. data-record-id="neo-record-1") and decoy note on row 2
        const neoInternalDecoy = createSyntheticGridDom({
            arm         : 'neo',
            lastEditId  : '1',
            lastEditNote: targetEdit.notes,
            metaText    : `State: hydrated | Last: ${targetEdit.notes}`,
            rows        : [
                {id: 1, notes: 'Baseline record 1', recordIdAttr: 'neo-record-1'},
                {id: 2, notes: targetEdit.notes,    recordIdAttr: 'neo-record-2'}
            ]
        });
        assert.equal(
            offlineClient.isEditRenderedInDom({arm: 'neo', edit: targetEdit, requireVisibleRowCell: true, doc: neoInternalDecoy.doc}),
            false,
            'Neo must reject matching note on row 2 when checking row 1 (internal record IDs)'
        );

        const neoInternalExact = createSyntheticGridDom({
            arm         : 'neo',
            lastEditId  : '1',
            lastEditNote: targetEdit.notes,
            metaText    : `State: hydrated | Last: ${targetEdit.notes}`,
            rows        : [
                {id: 1, notes: targetEdit.notes,    recordIdAttr: 'neo-record-1'},
                {id: 2, notes: 'Baseline record 2', recordIdAttr: 'neo-record-2'}
            ]
        });
        assert.equal(
            offlineClient.isEditRenderedInDom({arm: 'neo', edit: targetEdit, requireVisibleRowCell: true, doc: neoInternalExact.doc}),
            true,
            'Neo must match exact row 1 via its id cell even when data-record-id uses internal IDs'
        );

        // 2. Neo with primary-key data-record-id="1" and decoy note on row 2
        const neoKeyDecoy = createSyntheticGridDom({
            arm         : 'neo',
            lastEditId  : '1',
            lastEditNote: targetEdit.notes,
            metaText    : `State: hydrated | Last: ${targetEdit.notes}`,
            rows        : [
                {id: 1, notes: 'Baseline record 1', recordIdAttr: '1'},
                {id: 2, notes: targetEdit.notes,    recordIdAttr: '2'}
            ]
        });
        assert.equal(
            offlineClient.isEditRenderedInDom({arm: 'neo', edit: targetEdit, requireVisibleRowCell: true, doc: neoKeyDecoy.doc}),
            false,
            'Neo must reject matching note on row 2 when checking row 1 (primary-key record IDs)'
        );

        const neoKeyExact = createSyntheticGridDom({
            arm         : 'neo',
            lastEditId  : '1',
            lastEditNote: targetEdit.notes,
            metaText    : `State: hydrated | Last: ${targetEdit.notes}`,
            rows        : [
                {id: 1, notes: targetEdit.notes,    recordIdAttr: '1'},
                {id: 2, notes: 'Baseline record 2', recordIdAttr: '2'}
            ]
        });
        assert.equal(
            offlineClient.isEditRenderedInDom({arm: 'neo', edit: targetEdit, requireVisibleRowCell: true, doc: neoKeyExact.doc}),
            true,
            'Neo must match exact row 1 via data-record-id="1"'
        );

        // 3. React with row-id="1" and decoy note on row 2
        const reactDecoy = createSyntheticGridDom({
            arm         : 'react',
            lastEditId  : '1',
            lastEditNote: targetEdit.notes,
            metaText    : `State: hydrated | Last: ${targetEdit.notes}`,
            rows        : [
                {id: 1, notes: 'Baseline record 1'},
                {id: 2, notes: targetEdit.notes}
            ]
        });
        assert.equal(
            offlineClient.isEditRenderedInDom({arm: 'react', edit: targetEdit, requireVisibleRowCell: true, doc: reactDecoy.doc}),
            false,
            'React must reject matching note on row 2 when checking row 1'
        );

        const reactExact = createSyntheticGridDom({
            arm         : 'react',
            lastEditId  : '1',
            lastEditNote: targetEdit.notes,
            metaText    : `State: hydrated | Last: ${targetEdit.notes}`,
            rows        : [
                {id: 1, notes: targetEdit.notes},
                {id: 2, notes: 'Baseline record 2'}
            ]
        });
        assert.equal(
            offlineClient.isEditRenderedInDom({arm: 'react', edit: targetEdit, requireVisibleRowCell: true, doc: reactExact.doc}),
            true,
            'React must match exact row 1 via row-id="1"'
        );
    });
});

describe('local-first shared-floor workspace wiring, modular React bundle, and deduplication', () => {
    it('stands cleanly on apps/suites with dedicated modular React bundle and deduplicated helpers', () => {
        assert.equal(fs.existsSync(path.join(repoRoot, 'apps/localFirst')), false);
        assert.equal(fs.existsSync(path.join(repoRoot, 'tests/localFirst.spec.mjs')), false);
        assert.equal(fs.existsSync(path.join(repoRoot, 'reports/LOCAL_FIRST_REPORT.md')), false);
        assert.equal(fs.existsSync(path.join(repoRoot, 'reports/local-first-metrics.json')), false);

        const myApps = JSON.parse(
            fs.readFileSync(path.join(repoRoot, 'apps/suites/neo/buildScripts/myApps.json'), 'utf8')
        );
        assert.ok(myApps.apps.includes('LocalFirst'), 'myApps.json must register LocalFirst');

        const neoConfig = JSON.parse(
            fs.readFileSync(path.join(repoRoot, 'apps/suites/neo/apps/localfirst/neo-config.json'), 'utf8')
        );
        assert.equal(neoConfig.useVdomWorker, false);

        // React Local-First uses its own isolated Vite config and is NOT lumped into the shared AllCommunityModule bundle
        const sharedInputs = discoverSuiteInputs(path.join(repoRoot, 'apps/suites/react'));
        assert.equal(sharedInputs.localFirst, undefined, 'localFirst must not share the multi-entry AllCommunityModule bundle');
        assert.ok(sharedInputs.canvasGrid, 'canvasGrid must remain in shared React discovery');
        assert.ok(sharedInputs.multiWindow, 'multiWindow must remain in shared React discovery');

        const isolatedConfig = buildLocalFirstViteConfig();
        assert.equal(isolatedConfig.build.outDir, path.join(repoRoot, 'apps/suites/react/dist/localFirst'));

        const neoGridSrc = fs.readFileSync(
            path.join(repoRoot, 'apps/suites/neo/apps/localfirst/view/GridContainer.mjs'),
            'utf8'
        );
        assert.match(neoGridSrc, /rowHeight:\s*GRID_LAYOUT\.rowHeight/);
        assert.match(neoGridSrc, /useInternalId:\s*false/);

        const neoStoreSrc = fs.readFileSync(
            path.join(repoRoot, 'apps/suites/neo/apps/localfirst/MainStore.mjs'),
            'utf8'
        );
        const applyRowEditBody = neoStoreSrc.slice(
            neoStoreSrc.indexOf('applyRowEdit(edit)'),
            neoStoreSrc.indexOf('getPlainRowsByIds(ids)')
        );
        assert.doesNotMatch(applyRowEditBody, /return\s*\{/, 'applyRowEdit must not allocate an unused row copy');

        const reactAppSrc = fs.readFileSync(
            path.join(repoRoot, 'apps/suites/react/apps/localFirst/App.jsx'),
            'utf8'
        );
        assert.doesNotMatch(reactAppSrc, /AllCommunityModule/, 'React Local-First must register only the 3 required AG Grid modules');
        assert.match(reactAppSrc, /ClientSideRowModelModule/);
        assert.match(reactAppSrc, /ClientSideRowModelApiModule/);
        assert.match(reactAppSrc, /RowApiModule/);
        assert.match(reactAppSrc, /rowHeight=\{GRID_LAYOUT\.rowHeight\}/);
        assert.match(reactAppSrc, /headerHeight=\{GRID_LAYOUT\.headerHeight\}/);
        assert.match(reactAppSrc, /runSequentialPaintedEdits/);
        assert.match(reactAppSrc, /createLocalFirstIdbAdapter/);

        const neoIndexSrc = fs.readFileSync(
            path.join(repoRoot, 'apps/suites/neo/apps/localfirst/index.html'),
            'utf8'
        );
        assert.match(neoIndexSrc, /runSequentialPaintedEdits/);

        const neoIdbSrc = fs.readFileSync(
            path.join(repoRoot, 'apps/suites/neo/apps/localfirst/data/IndexedDbService.mjs'),
            'utf8'
        );
        assert.match(neoIdbSrc, /createLocalFirstIdbAdapter/);

        const neoBridgeSrc = fs.readFileSync(
            path.join(repoRoot, 'apps/suites/neo/apps/localfirst/BenchmarkBridge.mjs'),
            'utf8'
        );
        assert.match(neoBridgeSrc, /const hydrateStart\s*=\s*performance\.now\(\)/);
        assert.match(neoBridgeSrc, /me\.lastStorageMs\s*=\s*Number\(\(performance\.now\(\)\s*-\s*hydrateStart\)\.toFixed\(2\)\)/);

        const receiptHelperSrc = fs.readFileSync(
            path.join(repoRoot, 'tests/suites/local-first-receipt.mjs'),
            'utf8'
        );
        assert.doesNotMatch(receiptHelperSrc, /^function\s+(parsePositiveIntEnv|parsePositiveNumberEnv|isTruthyEnv|formatLoadAvg)\b/m);
        assert.match(receiptHelperSrc, /publicationPolicy:\s*LOCAL_FIRST_PUBLICATION_POLICY/);

        for (const sharedFile of ['dataset.mjs', 'idbHelpers.mjs', 'offlineClient.mjs', 'probe-worker.js', 'sw.template.js', 'generatePrecache.mjs']) {
            assert.equal(
                fs.existsSync(path.join(repoRoot, 'apps/suites/shared/localFirst', sharedFile)),
                true,
                `Missing single-source shared file ${sharedFile}`
            );
        }
    });

    it('defaults output directory inside gitignored test-results/ rather than committed reports/', () => {
        const cfg = resolveLocalFirstRunConfig({}, {repoRoot});
        assert.equal(cfg.outputDir, path.join(repoRoot, DEFAULT_LOCAL_FIRST_OUTPUT_REL_DIR));
        assert.ok(cfg.outputDir.includes(`${path.sep}test-results${path.sep}`));
    });
});

describe('local-first explicit offline precache manifest generation', () => {
    it('generates isolated explicit precache shells for both Neo and React while excluding online-control probes and unrelated suites', () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-precache-test-'));
        try {
            // Synthetic Neo dist/production fixture
            const neoDist = path.join(tmpRoot, 'neo-dist');
            fs.mkdirSync(path.join(neoDist, 'apps/localfirst/resources'), {recursive: true});
            fs.mkdirSync(path.join(neoDist, 'apps/multiwindow'), {recursive: true});
            fs.mkdirSync(path.join(neoDist, 'chunks/app'), {recursive: true});
            fs.mkdirSync(path.join(neoDist, 'resources'), {recursive: true});

            fs.writeFileSync(path.join(neoDist, 'apps/localfirst/index.html'), '<!doctype html><html></html>');
            fs.writeFileSync(path.join(neoDist, 'apps/localfirst/resources/localfirst.css'), 'body{}');
            fs.writeFileSync(path.join(neoDist, 'apps/multiwindow/index.html'), '<!doctype html><html>other</html>');
            fs.writeFileSync(path.join(neoDist, 'main.js'), 'console.log("main");');
            fs.writeFileSync(path.join(neoDist, 'main.js.map'), '{}');
            fs.writeFileSync(path.join(neoDist, 'appworker.js'), 'console.log("app");');
            fs.writeFileSync(path.join(neoDist, 'dataworker.js'), 'console.log("data");');
            fs.writeFileSync(path.join(neoDist, 'chunks/app/chunk1.js'), 'export const a = 1;');
            fs.writeFileSync(path.join(neoDist, 'resources/theme-map.json'), '{}');

            const neoManifest = generateNeoLocalFirstPrecache({neoDistDir: neoDist});
            assert.equal(neoManifest.arm, 'neo');
            assert.equal(neoManifest.entryPath, '/dist/production/apps/localfirst/index.html');
            assert.equal(neoManifest.onlineControlPath, `/dist/production/${LOCAL_FIRST_ONLINE_CONTROL_FILENAME}`);
            assert.ok(neoManifest.assets.includes('/dist/production/apps/localfirst/index.html'));
            assert.ok(neoManifest.assets.includes(`/dist/production/${LOCAL_FIRST_PROBE_WORKER_FILENAME}`));
            assert.ok(neoManifest.assets.includes(`/dist/production/${LOCAL_FIRST_OFFLINE_CLIENT_FILENAME}`));
            assert.ok(!neoManifest.assets.some(a => a.includes('multiwindow')));
            assert.ok(!neoManifest.assets.some(a => a.endsWith('.map')));
            assert.ok(!neoManifest.assets.includes(neoManifest.onlineControlPath));
            assert.ok(!neoManifest.assets.includes(`/dist/production/${LOCAL_FIRST_SW_FILENAME}`));
            assert.equal(fs.existsSync(path.join(neoDist, LOCAL_FIRST_SW_FILENAME)), true);
            assert.equal(fs.existsSync(path.join(neoDist, LOCAL_FIRST_MANIFEST_FILENAME)), true);
            assert.equal(fs.existsSync(path.join(neoDist, LOCAL_FIRST_ONLINE_CONTROL_FILENAME)), true);

            // Synthetic isolated React Local-First dist fixture
            const reactDist = path.join(tmpRoot, 'react-dist-local-first');
            fs.mkdirSync(path.join(reactDist, 'assets'), {recursive: true});

            fs.writeFileSync(
                path.join(reactDist, 'index.html'),
                '<!doctype html><link rel="stylesheet" href="./assets/index-abc.css"><script type="module" src="./assets/index-abc.js"></script>'
            );
            fs.writeFileSync(path.join(reactDist, 'assets/index-abc.js'), 'import "./shared-chunk.js";');
            fs.writeFileSync(path.join(reactDist, 'assets/shared-chunk.js'), 'export const ok = true;');
            fs.writeFileSync(path.join(reactDist, 'assets/index-abc.css'), 'body{}');

            const reactManifest = generateReactLocalFirstPrecache({reactDistDir: reactDist});
            assert.equal(reactManifest.arm, 'react');
            assert.equal(reactManifest.entryPath, '/index.html');
            assert.equal(reactManifest.onlineControlPath, `/${LOCAL_FIRST_ONLINE_CONTROL_FILENAME}`);
            assert.ok(reactManifest.assets.includes('/index.html'));
            assert.ok(reactManifest.assets.includes('/assets/index-abc.js'));
            assert.ok(reactManifest.assets.includes('/assets/shared-chunk.js'));
            assert.ok(reactManifest.assets.includes('/assets/index-abc.css'));
            assert.ok(reactManifest.assets.includes(`/${LOCAL_FIRST_PROBE_WORKER_FILENAME}`));
            assert.ok(!reactManifest.assets.includes(reactManifest.onlineControlPath));
            assert.ok(!reactManifest.assets.includes(`/${LOCAL_FIRST_SW_FILENAME}`));
            assert.equal(fs.existsSync(path.join(reactDist, LOCAL_FIRST_SW_FILENAME)), true);
            assert.equal(fs.existsSync(path.join(reactDist, LOCAL_FIRST_MANIFEST_FILENAME)), true);
            assert.equal(fs.existsSync(path.join(reactDist, LOCAL_FIRST_ONLINE_CONTROL_FILENAME)), true);
        } finally {
            fs.rmSync(tmpRoot, {recursive: true, force: true});
        }
    });
});

describe('local-first receipt publication policy and honest cold-start wording', () => {
    it('qualifies a quiet, warmed 5-pair run at load 1 and at the load ceiling (4) with cold-start context in paragraph 1', () => {
        const lowLoad = evaluatePolicyScenario({loadBefore: [1.0, 1.0, 1.0], loadAfter: [1.2, 1.1, 1.0]});
        assert.equal(lowLoad.receipt.publishable, true);
        assert.deepEqual(lowLoad.receipt.floorFailures, []);
        assert.equal(lowLoad.receipt.openingNote, LOCAL_FIRST_COLD_START_OPENING_NOTE);
        assert.ok(!lowLoad.markdown.includes('NON-PUBLISHABLE'));
        assert.ok(lowLoad.markdown.includes('**Publishable:** yes'));

        const firstParagraph = lowLoad.markdown.split('\n\n')[1];
        assert.match(firstParagraph, /Cold offline Time-to-Usable \(post-paint\)/);
        assert.match(firstParagraph, /50,000 rows/);
        assert.match(firstParagraph, /~40 viewport rows/);
        assert.match(firstParagraph, /25 × 16\.67 ms/);
        assert.doesNotMatch(lowLoad.markdown, /screen-verified/i);
        assert.doesNotMatch(lowLoad.markdown, /final `requestAnimationFrame` paint/i);
        assert.match(lowLoad.markdown, /## Losses & Regressions/);

        const subMsDiff = pairedComparisonSummary(
            [{neo: 16.65, react: 16.70}, {neo: 16.65, react: 16.70}],
            {
                label        : 'Per-edit offline latency median (post-paint)',
                unit         : 'ms',
                lowerIsBetter: true,
                plannedPairs : 2,
                tieTolerance : LOCAL_FIRST_TIMING_TIE_TOLERANCE_MS
            }
        );
        assert.equal(subMsDiff.winner, 'tie');
        assert.deepEqual(subMsDiff.pairWins, {neo: 0, react: 0, ties: 2});

        const ceiling = evaluatePolicyScenario({loadBefore: [4.0, 3.8, 3.5], loadAfter: [4.0, 3.9, 3.6]});
        assert.equal(ceiling.receipt.publishable, true);
        assert.deepEqual(ceiling.receipt.floorFailures, []);
    });

    it('withholds publication in both JSON and Markdown for <5 pairs, disabled warm-up, busy host, raised maxLoad, and parity mismatch', () => {
        const twoPairs = evaluatePolicyScenario({env: {LOCAL_FIRST_PAIRS: '2'}});
        assert.equal(twoPairs.receipt.publishable, false);
        assert.ok(twoPairs.receipt.floorFailures.some(m => /pairs=2 < minPairs=5/.test(m)));
        assert.ok(twoPairs.markdown.includes('NON-PUBLISHABLE'));

        const noWarmup = evaluatePolicyScenario({env: {LOCAL_FIRST_WARMUP: '0'}});
        assert.equal(noWarmup.receipt.publishable, false);
        assert.ok(noWarmup.receipt.floorFailures.some(m => m.includes('warm-up disabled')));
        assert.ok(noWarmup.markdown.includes('NON-PUBLISHABLE'));

        const allowBusyGlobal = evaluatePolicyScenario({
            env       : {ALLOW_BUSY_HOST: '1'},
            loadBefore: [9.5, 8.2, 7.0],
            loadAfter : [1.0, 1.0, 1.0]
        });
        assert.equal(allowBusyGlobal.receipt.publishable, false);
        assert.ok(allowBusyGlobal.receipt.floorFailures.some(m => m.includes('host busy before run')));
        assert.ok(allowBusyGlobal.markdown.includes('NON-PUBLISHABLE'));

        const raisedPreLoad = evaluatePolicyScenario({
            env       : {LOCAL_FIRST_MAX_LOAD: '10'},
            loadBefore: [8.0, 7.5, 7.0],
            loadAfter : [1.0, 1.0, 1.0]
        });
        assert.equal(raisedPreLoad.receipt.publishable, false);
        assert.ok(raisedPreLoad.receipt.floorFailures.some(m => m.includes('publication maxLoad=4')));
        assert.ok(raisedPreLoad.markdown.includes('NON-PUBLISHABLE'));

        const raisedPostLoad = evaluatePolicyScenario({
            env       : {LOCAL_FIRST_MAX_LOAD: '10'},
            loadBefore: [1.0, 1.0, 1.0],
            loadAfter : [8.0, 7.5, 7.0]
        });
        assert.equal(raisedPostLoad.receipt.publishable, false);
        assert.ok(raisedPostLoad.receipt.floorFailures.some(m => m.includes('publication maxLoad=4')));
        assert.ok(raisedPostLoad.markdown.includes('NON-PUBLISHABLE'));

        const badRowHeight = evaluatePolicyScenario({
            parity: {neoRowHeightPx: 32, reactRowHeightPx: 42, neoVisibleRows: 20, reactVisibleRows: 15}
        });
        assert.equal(badRowHeight.receipt.publishable, false);
        assert.ok(badRowHeight.receipt.floorFailures.some(m => m.includes('row height mismatch')));
        assert.ok(badRowHeight.markdown.includes('NON-PUBLISHABLE'));
    });

    it('preserves stricter caller host limits and writes both JSON and Markdown receipts cleanly', () => {
        const strictCfg = resolveLocalFirstRunConfig({LOCAL_FIRST_MAX_LOAD: '2'}, {repoRoot});
        assert.throws(
            () => checkLocalFirstQuietHost({runConfig: strictCfg, loadavg: [3.0, 2.5, 2.0]}),
            /Refusing publishable benchmark run/
        );

        const strictBusyAllowed = evaluatePolicyScenario({
            env       : {LOCAL_FIRST_MAX_LOAD: '2', LOCAL_FIRST_ALLOW_BUSY_HOST: '1'},
            loadBefore: [3.0, 2.5, 2.0],
            loadAfter : [1.0, 1.0, 1.0]
        });
        assert.equal(strictBusyAllowed.receipt.publishable, false);
        assert.equal(strictBusyAllowed.receipt.publicationPolicy.maxLoad, LOCAL_FIRST_PUBLICATION_POLICY.maxLoad);

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-receipt-test-'));
        try {
            const written = writeReceipt(tmpDir, strictBusyAllowed.receipt, {basename: 'local-first-receipt'});
            assert.equal(fs.existsSync(written.jsonPath), true);
            assert.equal(fs.existsSync(written.mdPath), true);
            const md = fs.readFileSync(written.mdPath, 'utf8');
            assert.ok(md.includes('NON-PUBLISHABLE'));
            assert.ok(md.includes('## Losses & Regressions'));
        } finally {
            fs.rmSync(tmpDir, {recursive: true, force: true});
        }
    });
});
