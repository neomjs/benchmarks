/**
 * @module apps/suites/shared/localFirst/offlineClient
 * @summary Shared Main-Thread browser helpers for Service Worker registration/RPC, DedicatedWorker and SharedWorker
 * offline negative-control probes, and identical screen-verified sequential edit timing across Neo.mjs and React.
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
export function probeDedicatedWorker(workerUrl, probeUrl, timeoutMs = 10000) {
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
export function probeSharedWorker(workerUrl, probeUrl, timeoutMs = 10000) {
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
 * @summary Resolves on the next browser `requestAnimationFrame` callback so DOM mutations reach paint commit.
 * @returns {Promise<void>}
 */
export function waitForNextPaint() {
    return new Promise(resolve => requestAnimationFrame(() => resolve()));
}

/**
 * @summary Checks whether a newly committed edit value is visible in the live DOM (both the status bar and,
 * for rows currently in the initial viewport, the rendered grid row cell).
 * @param {Object} options
 * @param {'neo'|'react'} options.arm
 * @param {Object} options.edit
 * @param {Boolean} options.requireVisibleRowCell
 * @returns {Boolean}
 */
function isEditRenderedInDom({arm, edit, requireVisibleRowCell}) {
    const root = document.querySelector(`[data-local-first-app="${arm}"]`);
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

    const cellSelector = arm === 'neo'
        ? `.neo-grid-row[data-record-id="${edit.id}"] .neo-grid-cell[data-field="notes"]`
        : `.ag-row[row-id="${edit.id}"] .ag-cell[col-id="notes"]`;
    const cell = document.querySelector(cellSelector);

    if (cell && (cell.textContent || '').includes(edit.notes)) {
        return true;
    }

    const fallbackCells = document.querySelectorAll(
        arm === 'neo' ? '.neo-grid-cell[data-field="notes"]' : '.ag-cell[col-id="notes"]'
    );

    for (const candidate of fallbackCells) {
        if ((candidate.textContent || '').includes(edit.notes)) {
            return true;
        }
    }

    return false;
}

/**
 * @summary Waits via `MutationObserver` until the committed edit is reflected in live DOM nodes.
 * @param {Object} options
 * @param {'neo'|'react'} options.arm
 * @param {Object} options.edit
 * @param {Boolean} options.requireVisibleRowCell
 * @param {Number} [options.timeoutMs=15000]
 * @returns {Promise<void>}
 */
export function waitForEditVisibleInDom({arm, edit, requireVisibleRowCell, timeoutMs = 15000}) {
    if (isEditRenderedInDom({arm, edit, requireVisibleRowCell})) {
        return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
        let settled  = false;
        let observer = null;

        const finish = err => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            observer?.disconnect();
            if (err) reject(err);
            else resolve();
        };

        const check = () => {
            if (isEditRenderedInDom({arm, edit, requireVisibleRowCell})) {
                finish(null);
            }
        };

        const timer = setTimeout(() => {
            const root = document.querySelector(`[data-local-first-app="${arm}"]`);
            const meta = root?.querySelector('.localfirst-meta')?.textContent || '';
            const diag = {
                lastEditId  : root?.getAttribute('data-last-edit-id') ?? null,
                lastEditNote: root?.getAttribute('data-last-edit-note') ?? null,
                meta
            };
            finish(new Error(`Timed out waiting for ${arm} DOM to render edit for row ${edit.id} (${edit.notes}); observed=${JSON.stringify(diag)}`));
        }, timeoutMs);

        observer = new MutationObserver(check);
        observer.observe(document.body || document.documentElement, {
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
 * @summary Runs sequential keyed edits with an identical Main-Thread start-and-stop clock across both arms:
 * each edit arms a DOM `MutationObserver` before dispatch, starts the clock before invoking `applySingleEdit`,
 * and stops the per-edit clock only after BOTH durable IndexedDB commit AND live DOM verification (rendered
 * grid cell for visible rows 1..10 plus visible status bar for all rows), followed by a final paint frame
 * at the end of the sequential burst.
 * @param {Object} options
 * @param {'neo'|'react'} options.arm
 * @param {Object[]} options.edits
 * @param {(edit: Object) => Promise<Object>} options.applySingleEdit
 * @param {Number} [options.visibleRowLimit=10]
 * @returns {Promise<{perEditMs: Number[], visiblePerEditMs: Number[], offscreenPerEditMs: Number[], totalMs: Number}>}
 */
export async function runSequentialScreenVerifiedEdits({
    arm,
    edits,
    applySingleEdit,
    visibleRowLimit = 10
}) {
    const perEditMs          = [];
    const visiblePerEditMs   = [];
    const offscreenPerEditMs = [];
    const startedAt          = performance.now();

    for (const edit of edits) {
        const isVisible = edit.id <= visibleRowLimit;
        const domReady  = waitForEditVisibleInDom({
            arm,
            edit,
            requireVisibleRowCell: isVisible
        });
        const editStart = performance.now();

        const commitPromise = applySingleEdit(edit);
        await domReady;

        const domElapsedMs = Number((performance.now() - editStart).toFixed(2));
        await commitPromise;

        perEditMs.push(domElapsedMs);
        if (isVisible) {
            visiblePerEditMs.push(domElapsedMs);
        } else {
            offscreenPerEditMs.push(domElapsedMs);
        }
    }

    await waitForNextPaint();

    return {
        offscreenPerEditMs,
        perEditMs,
        totalMs         : Number((performance.now() - startedAt).toFixed(2)),
        visiblePerEditMs
    };
}
