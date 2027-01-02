/**
 * @module apps/suites/shared/localFirst/offlineClient
 * @summary Shared Main-Thread browser helpers for Service Worker registration/RPC, DedicatedWorker and SharedWorker
 * offline negative-control probes, row-exact DOM checks, and post-paint sequential edit timing across Neo.mjs and React.
 */

/**
 * @summary Registers the suite's explicit precache Service Worker and exposes `window.__localFirstSwReady`.
 * @param {String} swUrl Relative or absolute Service Worker script URL.
 * @param {String} scope Relative or absolute registration scope.
 * @returns {Promise<ServiceWorkerRegistration|{registrationError: String}>|null}
 */
export function registerLocalFirstServiceWorker(swUrl, scope) {
    if (!('serviceWorker' in navigator)) {
        return null;
    }

    const readyPromise = navigator.serviceWorker
        .register(swUrl, {scope})
        .then(() => navigator.serviceWorker.ready)
        .catch(error => ({registrationError: error?.message || String(error)}));

    window.__localFirstSwReady = readyPromise;
    return readyPromise;
}

/**
 * @summary Sends a request/reply MessageChannel RPC to the active Service Worker controller.
 * @param {Object} payload
 * @param {Number} [timeoutMs=10000]
 * @returns {Promise<Object>}
 */
export function callServiceWorker(payload, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
        const controller = navigator.serviceWorker?.controller;

        if (!controller) {
            reject(new Error('No active service worker controller'));
            return;
        }

        const channel = new MessageChannel();
        const timer   = setTimeout(() => reject(new Error(`ServiceWorker RPC timeout: ${payload.type}`)), timeoutMs);

        channel.port1.onmessage = event => {
            clearTimeout(timer);
            resolve(event.data);
        };

        controller.postMessage(payload, [channel.port2]);
    });
}

/**
 * @summary Executes an untimed negative uncached fetch probe inside a fresh DedicatedWorker global.
 * @param {String} workerUrl
 * @param {String} probeUrl
 * @param {Number} [timeoutMs=10000]
 * @returns {Promise<Object>}
 */
function probeDedicatedWorker(workerUrl, probeUrl, timeoutMs = 10000) {
    return new Promise(resolve => {
        let settled = false;
        let worker  = null;

        const finish = result => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try {
                worker?.terminate();
            } catch {}
            resolve(result);
        };

        const timer = setTimeout(() => finish({
            error : 'DedicatedWorker probe timeout',
            global: 'dedicatedWorker',
            ok    : false
        }), timeoutMs);

        try {
            worker = new Worker(workerUrl);
            worker.onmessage = event => finish(event.data);
            worker.onerror   = err => finish({
                error : err?.message || 'DedicatedWorker script/runtime error',
                global: 'dedicatedWorker',
                ok    : false
            });
            worker.postMessage({global: 'dedicatedWorker', type: 'probeOffline', url: probeUrl});
        } catch (error) {
            finish({
                error : error?.message || String(error),
                global: 'dedicatedWorker',
                ok    : false
            });
        }
    });
}

/**
 * @summary Executes an untimed negative uncached fetch probe inside a SharedWorker global.
 * @param {String} workerUrl
 * @param {String} probeUrl
 * @param {Number} [timeoutMs=10000]
 * @returns {Promise<Object>}
 */
function probeSharedWorker(workerUrl, probeUrl, timeoutMs = 10000) {
    return new Promise(resolve => {
        let settled = false;
        let port    = null;

        const finish = result => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try {
                port?.close();
            } catch {}
            resolve(result);
        };

        const timer = setTimeout(() => finish({
            error : 'SharedWorker probe timeout',
            global: 'sharedWorker',
            ok    : false
        }), timeoutMs);

        try {
            const worker = new SharedWorker(workerUrl, {name: 'local-first-offline-probe'});
            port = worker.port;
            port.onmessage = event => finish(event.data);
            worker.onerror = err => finish({
                error : err?.message || 'SharedWorker script/runtime error',
                global: 'sharedWorker',
                ok    : false
            });
            port.start();
            port.postMessage({global: 'sharedWorker', type: 'probeOffline', url: probeUrl});
        } catch (error) {
            finish({
                error : error?.message || String(error),
                global: 'sharedWorker',
                ok    : false
            });
        }
    });
}

/**
 * @summary Probes Document, ServiceWorker, DedicatedWorker, and SharedWorker globals against an uncached URL.
 * @param {Object} options
 * @param {String} options.baseProbeUrl
 * @param {String} options.probeWorkerUrl
 * @returns {Promise<Object[]>}
 */
export async function probeDocumentAndCommonWorkers({baseProbeUrl, probeWorkerUrl}) {
    const results = [];

    try {
        const res = await fetch(`${baseProbeUrl}&global=document`, {cache: 'no-store'});
        results.push({global: 'document', ok: true, status: res.status});
    } catch (error) {
        results.push({error: error?.message || String(error), global: 'document', ok: false});
    }

    results.push(await callServiceWorker({
        type: 'probeOffline',
        url : `${baseProbeUrl}&global=serviceWorker`
    }));

    results.push(await probeDedicatedWorker(probeWorkerUrl, `${baseProbeUrl}&global=dedicatedWorker`));
    results.push(await probeSharedWorker(probeWorkerUrl, `${baseProbeUrl}&global=sharedWorker`));

    return results;
}

/**
 * @summary Locates the exact rendered `notes` cell belonging to `editId` for either Neo.mjs or React with zero
 * loose fallback to other rows. Matches `.ag-row[row-id="<id>"] .ag-cell[col-id="notes"]` on React and
 * `.neo-grid-row[data-record-id="<id>"] .neo-grid-cell[data-field="notes"]` on Neo (or, when a Neo grid uses
 * internal record IDs such as `neo-record-1`, matches strictly the `.neo-grid-row` whose own
 * `.neo-grid-cell[data-field="id"]` equals `String(editId)`).
 * @param {Object} options
 * @param {'neo'|'react'} options.arm
 * @param {Number|String} options.editId
 * @param {ParentNode} options.root
 * @returns {Element|null}
 */
function findExactRowNotesCell({arm, editId, root}) {
    const expectedId = String(editId);

    if (arm === 'react') {
        return root.querySelector(`.ag-row[row-id="${expectedId}"] .ag-cell[col-id="notes"]`);
    }

    const directCell = root.querySelector(
        `.neo-grid-row[data-record-id="${expectedId}"] .neo-grid-cell[data-field="notes"]`
    );
    if (directCell) {
        return directCell;
    }

    const rows = root.querySelectorAll('.neo-grid-row');
    for (const row of rows) {
        const idCell = row.querySelector('.neo-grid-cell[data-field="id"]');
        if (idCell && (idCell.textContent || '').trim() === expectedId) {
            return row.querySelector('.neo-grid-cell[data-field="notes"]');
        }
    }

    return null;
}

/**
 * @summary Checks whether a committed edit value is rendered in the live DOM (the root data attributes,
 * the status bar, and — for rows in the initial viewport — the exact target row's `notes` cell with no loose fallback).
 * @param {Object} options
 * @param {'neo'|'react'} options.arm
 * @param {Object} options.edit
 * @param {Boolean} options.requireVisibleRowCell
 * @param {Document|Element} [options.doc=document]
 * @returns {Boolean}
 */
export function isEditRenderedInDom({arm, edit, requireVisibleRowCell, doc = document}) {
    const root = doc.querySelector(`[data-local-first-app="${arm}"]`);
    if (!root) {
        return false;
    }

    if (root.getAttribute('data-last-edit-id') !== String(edit.id)) {
        return false;
    }

    if (root.getAttribute('data-last-edit-note') !== edit.notes) {
        return false;
    }

    const statusMeta = root.querySelector('.localfirst-meta');
    if (!statusMeta || !(statusMeta.textContent || '').includes(edit.notes)) {
        return false;
    }

    if (!requireVisibleRowCell) {
        return true;
    }

    const cell = findExactRowNotesCell({arm, editId: edit.id, root});
    return Boolean(cell && (cell.textContent || '').includes(edit.notes));
}

/**
 * @summary Waits via `MutationObserver` until the committed edit is reflected in the exact live DOM nodes,
 * then immediately invokes `win.stampAfterPaint(domValidEpochMs)` synchronously inside the observer callback
 * so `wasInFrame` captures whether the DOM commit happened inside an animation frame and resolves strictly
 * after the frame paints.
 * @param {Object} options
 * @param {'neo'|'react'} options.arm
 * @param {Object} options.edit
 * @param {Boolean} options.requireVisibleRowCell
 * @param {Number} [options.timeoutMs=15000]
 * @param {Object} [options.win=globalThis]
 * @param {Document} [options.doc=win.document || document]
 * @returns {Promise<{domValidEpochMs: Number, paintEpochMs: Number, wasInFrame: Boolean}>}
 */
function waitForEditPaintedInDom({
    arm,
    edit,
    requireVisibleRowCell,
    timeoutMs = 15000,
    win       = globalThis,
    doc       = win.document || document
}) {
    if (typeof win.stampAfterPaint !== 'function') {
        return Promise.reject(
            new Error('Post-paint clock helper (window.stampAfterPaint) is not installed.')
        );
    }

    const perf = win.performance || performance;
    const ObserverCtor = win.MutationObserver || MutationObserver;

    if (isEditRenderedInDom({arm, edit, requireVisibleRowCell, doc})) {
        return win.stampAfterPaint(perf.timeOrigin + perf.now());
    }

    return new Promise((resolve, reject) => {
        let settled  = false;
        let observer = null;

        const cleanup = () => {
            clearTimeout(timer);
            observer?.disconnect();
        };

        const finishSuccess = () => {
            if (settled) return;
            settled = true;
            const domValidEpochMs = perf.timeOrigin + perf.now();
            cleanup();
            win.stampAfterPaint(domValidEpochMs).then(resolve, reject);
        };

        const finishError = err => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(err);
        };

        const check = () => {
            if (isEditRenderedInDom({arm, edit, requireVisibleRowCell, doc})) {
                finishSuccess();
            }
        };

        const timer = setTimeout(() => {
            const root = doc.querySelector(`[data-local-first-app="${arm}"]`);
            const meta = root?.querySelector('.localfirst-meta')?.textContent || '';
            const diag = {
                lastEditId  : root?.getAttribute('data-last-edit-id') ?? null,
                lastEditNote: root?.getAttribute('data-last-edit-note') ?? null,
                meta
            };
            finishError(new Error(`Timed out waiting for ${arm} DOM to render edit for row ${edit.id} (${edit.notes}); observed=${JSON.stringify(diag)}`));
        }, timeoutMs);

        observer = new ObserverCtor(check);
        observer.observe(doc.body || doc.documentElement, {
            attributeFilter: ['data-last-edit-id', 'data-last-edit-note', 'data-edit-count'],
            attributes     : true,
            characterData  : true,
            childList      : true,
            subtree        : true
        });

        check();
    });
}

/**
 * @summary Runs sequential keyed edits with a shared post-paint clock (`window.stampAfterPaint`) across both arms:
 * each edit arms a DOM `MutationObserver` before dispatch, awaits BOTH strict IndexedDB commit AND exact-row
 * live DOM + post-paint completion (`stampAfterPaint`) before dispatching the next edit so both Neo.mjs and React
 * paint every single edit state (25/25) instead of coalescing intermediate states into fewer frames.
 * @param {Object} options
 * @param {'neo'|'react'} options.arm
 * @param {Object[]} options.edits
 * @param {(edit: Object) => Promise<Object>} options.applySingleEdit
 * @param {Number} [options.visibleRowLimit=10]
 * @param {Object} [options.win=globalThis]
 * @param {Document} [options.doc=win.document || document]
 * @returns {Promise<{
 *   domValidPerEditMs: Number[],
 *   durability: String|null,
 *   inFrameCount: Number,
 *   offscreenPerEditMs: Number[],
 *   paintedStates: Number,
 *   perEditMs: Number[],
 *   totalMs: Number,
 *   visiblePerEditMs: Number[]
 * }>}
 */
export async function runSequentialPaintedEdits({
    arm,
    edits,
    applySingleEdit,
    visibleRowLimit = 10,
    win             = globalThis,
    doc             = win.document || document
}) {
    if (typeof win.stampAfterPaint !== 'function') {
        throw new Error('Post-paint clock helper (window.stampAfterPaint) is not installed.');
    }

    const perf                 = win.performance || performance;
    const perEditMs            = [];
    const domValidPerEditMs    = [];
    const visiblePerEditMs     = [];
    const offscreenPerEditMs   = [];
    let paintedStates          = 0;
    let inFrameCount           = 0;
    let durability             = null;
    const sequenceStartEpochMs = perf.timeOrigin + perf.now();
    let lastPaintEpochMs       = sequenceStartEpochMs;

    for (const edit of edits) {
        const isVisible  = edit.id <= visibleRowLimit;
        const paintReady = waitForEditPaintedInDom({
            arm,
            edit,
            requireVisibleRowCell: isVisible,
            win,
            doc
        });
        const editStartEpochMs = perf.timeOrigin + perf.now();

        const commitPromise = applySingleEdit(edit);
        const paintStamp    = await paintReady;
        const commitResult  = await commitPromise;

        if (commitResult?.durability) {
            durability = commitResult.durability;
        }

        const postPaintMs = Number(Math.max(0, paintStamp.paintEpochMs - editStartEpochMs).toFixed(2));
        const domValidMs  = Number(Math.max(0, paintStamp.domValidEpochMs - editStartEpochMs).toFixed(2));

        paintedStates++;
        if (paintStamp.wasInFrame) {
            inFrameCount++;
        }
        lastPaintEpochMs = paintStamp.paintEpochMs;

        perEditMs.push(postPaintMs);
        domValidPerEditMs.push(domValidMs);

        if (isVisible) {
            visiblePerEditMs.push(postPaintMs);
        } else {
            offscreenPerEditMs.push(postPaintMs);
        }
    }

    return {
        domValidPerEditMs,
        durability,
        inFrameCount,
        offscreenPerEditMs,
        paintedStates,
        perEditMs,
        totalMs         : Number(Math.max(0, lastPaintEpochMs - sequenceStartEpochMs).toFixed(2)),
        visiblePerEditMs
    };
}
