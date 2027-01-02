/**
 * @module tests/utils/cdp-heap-helpers
 * @summary Chromium CDP isolate-deduplicated JS heap measurement for multi-window and SharedWorker benchmarks.
 *
 * Enumerates page and relevant worker targets within the test `BrowserContext`, collects `Runtime.getIsolateId`
 * and `Runtime.getHeapUsage` (`usedSize`, `totalSize`), deduplicates by V8 isolate ID (never by target ID),
 * preserves raw per-target observations and timing skew, treats missing targets or isolate IDs as incomplete
 * rather than zero, and detaches every CDP worker session strictly before returning so SharedWorker teardown
 * never hangs when native clients close.
 */

const defaultCdpTimeoutMs = 5000;

/**
 * @summary Rounds a numeric value to a fixed decimal precision.
 * @param {Number} value
 * @param {Number} [digits=2]
 * @returns {Number}
 */
function roundTo(value, digits = 2) {
    const factor = 10 ** digits;
    return Math.round(value * factor) / factor
}

/**
 * @summary Converts bytes to mebibytes rounded to 2 decimal places.
 * @param {Number} bytes
 * @returns {Number}
 */
export function bytesToMiB(bytes) {
    return roundTo(bytes / (1024 * 1024), 2)
}

/**
 * @summary Resolves the CDP `browserContextId` and target IDs for a list of labeled Playwright pages,
 * detaching each short-lived page CDP session immediately after reading `Target.getTargetInfo`.
 * @param {Array<{role: String, page: import('@playwright/test').Page}>} labeledPages
 * @returns {Promise<{browserContextId: String|null, pageTargetRoles: Map<String, String>, contextIds: String[]}>}
 */
async function resolvePageTargetMetadata(labeledPages) {
    const pageTargetRoles = new Map(),
          contextIds      = [];

    for (const {role, page} of labeledPages) {
        const session = await page.context().newCDPSession(page);

        try {
            const {targetInfo} = await session.send('Target.getTargetInfo');

            if (targetInfo?.targetId) {
                pageTargetRoles.set(targetInfo.targetId, role)
            }

            if (targetInfo?.browserContextId) {
                contextIds.push(targetInfo.browserContextId)
            }
        } finally {
            await session.detach().catch(() => {})
        }
    }

    const uniqueContexts = [...new Set(contextIds)];

    return {
        browserContextId: uniqueContexts.length === 1 ? uniqueContexts[0] : null,
        contextIds      : uniqueContexts,
        pageTargetRoles
    }
}

/**
 * @summary Creates a multiplexed `Target.sendMessageToTarget` client over a browser-level CDP session.
 * Mirrors the `flatten: false` transport used by Neo Engine's `test/playwright/sharedWorkerAppWorker.mjs`
 * so `page`, `worker`, and `shared_worker` targets share one reliable request/response channel.
 * @param {import('@playwright/test').CDPSession} browserCdp
 * @returns {{attach: Function, detachAll: Function, dispose: Function}}
 */
function createTargetMessenger(browserCdp) {
    const pendingBySession = new Map(),
          attachedSessions = new Set();
    let nextMessageId = 0;

    const onMessageFromTarget = ({message, sessionId}) => {
        const sessionPending = pendingBySession.get(sessionId);
        if (!sessionPending) return;

        let parsed;
        try {
            parsed = JSON.parse(message)
        } catch {
            return
        }

        if (parsed.id !== undefined && sessionPending.has(parsed.id)) {
            const {reject, resolve, timer} = sessionPending.get(parsed.id);
            clearTimeout(timer);
            sessionPending.delete(parsed.id);

            if (parsed.error) {
                reject(new Error(parsed.error.message || JSON.stringify(parsed.error)))
            } else {
                resolve(parsed.result ?? {})
            }
        }
    };

    browserCdp.on('Target.receivedMessageFromTarget', onMessageFromTarget);

    const rejectPendingForSession = (sessionId, reason) => {
        const sessionPending = pendingBySession.get(sessionId);
        if (!sessionPending) return;

        for (const {reject, timer} of sessionPending.values()) {
            clearTimeout(timer);
            reject(new Error(reason))
        }
        sessionPending.clear();
        pendingBySession.delete(sessionId)
    };

    return {
        /**
         * @summary Attaches to a single target and exposes a scoped `send(method, params)` helper.
         * @param {String} targetId
         * @returns {Promise<{sessionId: String, send: Function, detach: Function}>}
         */
        async attach(targetId) {
            const {sessionId} = await browserCdp.send('Target.attachToTarget', {
                flatten: false,
                targetId
            });

            attachedSessions.add(sessionId);
            pendingBySession.set(sessionId, new Map());

            const send = (method, params = {}, timeoutMs = defaultCdpTimeoutMs) => new Promise((resolve, reject) => {
                const sessionPending = pendingBySession.get(sessionId);

                if (!sessionPending) {
                    reject(new Error(`Target session ${sessionId} is already detached.`));
                    return
                }

                const id    = ++nextMessageId,
                      timer = setTimeout(() => {
                          sessionPending.delete(id);
                          reject(new Error(`CDP timeout (${timeoutMs}ms) calling ${method} on target ${targetId}`))
                      }, timeoutMs);

                sessionPending.set(id, {reject, resolve, timer});

                browserCdp.send('Target.sendMessageToTarget', {
                    message: JSON.stringify({id, method, params}),
                    sessionId
                }).catch(error => {
                    clearTimeout(timer);
                    sessionPending.delete(id);
                    reject(error)
                })
            });

            const detach = async () => {
                if (!attachedSessions.has(sessionId)) return;
                attachedSessions.delete(sessionId);
                rejectPendingForSession(sessionId, `Detached target session ${sessionId}`);
                await browserCdp.send('Target.detachFromTarget', {sessionId}).catch(() => {})
            };

            return {detach, send, sessionId}
        },

        /**
         * @summary Detaches every currently attached target session before native clients close.
         * @returns {Promise<void>}
         */
        async detachAll() {
            const sessions = [...attachedSessions];

            for (const sessionId of sessions) {
                attachedSessions.delete(sessionId);
                rejectPendingForSession(sessionId, `Detached target session ${sessionId}`);
                await browserCdp.send('Target.detachFromTarget', {sessionId}).catch(() => {})
            }
        },

        /**
         * @summary Removes the CDP event listener after all target sessions are detached.
         */
        dispose() {
            browserCdp.off?.('Target.receivedMessageFromTarget', onMessageFromTarget)
        }
    }
}

/**
 * @summary Infers a semantic benchmark role for a CDP target within the test context.
 * @param {Object} info CDP `TargetInfo`
 * @param {Map<String, String>} pageTargetRoles
 * @returns {String}
 */
function classifyTargetRole(info, pageTargetRoles) {
    if (pageTargetRoles.has(info.targetId)) {
        return pageTargetRoles.get(info.targetId)
    }

    if (info.type === 'page') {
        return 'page-other'
    }

    if (info.type === 'shared_worker') {
        if (/appworker\.js|\/worker\/App\.mjs/i.test(info.url || '')) {
            return 'shared-app-worker'
        }
        if (/dataworker\.js|\/worker\/Data\.mjs/i.test(info.url || '')) {
            return 'shared-data-worker'
        }
        if (/vdomworker\.js|\/worker\/VDom\.mjs/i.test(info.url || '')) {
            return 'shared-vdom-worker'
        }
        if (/canvasworker\.js|\/worker\/Canvas\.mjs/i.test(info.url || '')) {
            return 'shared-canvas-worker'
        }
        return 'shared-worker'
    }

    if (info.type === 'worker') {
        if (/vdomworker\.js|\/worker\/VDom\.mjs/i.test(info.url || '')) {
            return 'dedicated-vdom-worker'
        }
        return 'dedicated-worker'
    }

    if (info.type === 'service_worker') {
        return 'service-worker'
    }

    return info.type
}

/**
 * @summary Aggregates raw per-target CDP heap observations by V8 `isolateId` (never by `targetId`),
 * marking the result incomplete (`null` totals, never `0`) when any observation lacks an isolate ID or size
 * or when required topology expectations are unmet.
 * @param {Object} options
 * @param {Object[]} options.rawObservations
 * @param {Map<String, {gcError: String|null, gcRuns: Number}>} [options.gcByIsolate]
 * @param {String[]} [options.initialIncompleteReasons=[]]
 * @param {Object} [options.expectedTopology={}]
 * @returns {Object}
 */
export function aggregateIsolateHeapObservations({
    expectedTopology = {},
    gcByIsolate = new Map(),
    initialIncompleteReasons = [],
    rawObservations = []
}) {
    const {
        minPages               = 2,
        minSharedWorkers       = 0,
        requireSharedAppWorker = false
    } = expectedTopology;

    const incompleteReasons = [...initialIncompleteReasons],
          pageObsAll        = rawObservations.filter(obs => obs.targetType === 'page'),
          sharedWorkerAll   = rawObservations.filter(obs => obs.targetType === 'shared_worker');

    if (pageObsAll.length < minPages) {
        incompleteReasons.push(`Expected at least ${minPages} page target(s), observed ${pageObsAll.length}`)
    }

    if (sharedWorkerAll.length < minSharedWorkers) {
        incompleteReasons.push(
            `Expected at least ${minSharedWorkers} shared_worker target(s), observed ${sharedWorkerAll.length}`
        )
    }

    if (requireSharedAppWorker && !sharedWorkerAll.some(obs => obs.role === 'shared-app-worker')) {
        incompleteReasons.push('Missing expected shared-app-worker target in test BrowserContext')
    }

    const isolateGroups = new Map();

    for (const obs of rawObservations) {
        if (obs.error) {
            incompleteReasons.push(`Target ${obs.targetId} (${obs.role}): ${obs.error}`);
            continue
        }
        if (!obs.isolateId) {
            incompleteReasons.push(`Target ${obs.targetId} (${obs.role}) is missing isolateId`);
            continue
        }
        if (typeof obs.usedSizeBytes !== 'number' || typeof obs.totalSizeBytes !== 'number') {
            incompleteReasons.push(`Target ${obs.targetId} (${obs.role}) is missing numeric heap usage`);
            continue
        }

        if (!isolateGroups.has(obs.isolateId)) {
            isolateGroups.set(obs.isolateId, [])
        }
        isolateGroups.get(obs.isolateId).push(obs)
    }

    const isolates = [];

    for (const [isolateId, group] of isolateGroups.entries()) {
        const usedValues  = group.map(item => item.usedSizeBytes),
              totalValues = group.map(item => item.totalSizeBytes),
              usedMax     = Math.max(...usedValues),
              usedMin     = Math.min(...usedValues),
              totalMax    = Math.max(...totalValues),
              totalMin    = Math.min(...totalValues),
              gcInfo      = gcByIsolate.get(isolateId) || {gcError: null, gcRuns: 0};

        isolates.push({
            gcError         : gcInfo.gcError,
            gcRuns          : gcInfo.gcRuns,
            isolateId,
            observationCount: group.length,
            roles           : group.map(item => item.role),
            targetIds       : group.map(item => item.targetId),
            targetTypes     : [...new Set(group.map(item => item.targetType))],
            totalSizeBytes  : totalMax,
            totalSizeMiB    : bytesToMiB(totalMax),
            totalSpreadBytes: totalMax - totalMin,
            usedSizeBytes   : usedMax,
            usedSizeMiB     : bytesToMiB(usedMax),
            usedSpreadBytes : usedMax - usedMin
        })
    }

    const dedupedIncomplete      = [...new Set(incompleteReasons)],
          complete               = dedupedIncomplete.length === 0 && isolates.length > 0,
          deduplicatedUsedBytes  = complete ? isolates.reduce((sum, iso) => sum + iso.usedSizeBytes, 0) : null,
          deduplicatedTotalBytes = complete ? isolates.reduce((sum, iso) => sum + iso.totalSizeBytes, 0) : null;

    const validPageObs  = pageObsAll.filter(obs => typeof obs.usedSizeBytes === 'number'),
          masterObs     = rawObservations.find(obs => obs.role === 'page-master'),
          detailObs     = rawObservations.find(obs => obs.role === 'page-detail'),
          pagesShareIso = Boolean(masterObs?.isolateId && detailObs?.isolateId && masterObs.isolateId === detailObs.isolateId),
          naivePageSum  = validPageObs.length > 0 ? validPageObs.reduce((sum, obs) => sum + obs.usedSizeBytes, 0) : null;

    return {
        complete,
        deduplicatedTotalBytes,
        deduplicatedTotalMiB: deduplicatedTotalBytes !== null ? bytesToMiB(deduplicatedTotalBytes) : null,
        deduplicatedUsedBytes,
        deduplicatedUsedMiB : deduplicatedUsedBytes !== null ? bytesToMiB(deduplicatedUsedBytes) : null,
        diagnostics         : {
            distinctIsolateCount           : isolates.length,
            naivePageSumDiagnosticOnlyBytes: naivePageSum,
            naivePageSumDiagnosticOnlyMiB  : naivePageSum !== null ? bytesToMiB(naivePageSum) : null,
            pagesShareIsolate              : pagesShareIso,
            targetCount                    : rawObservations.length
        },
        incompleteReasons   : dedupedIncomplete,
        isolates
    }
}

/**
 * @summary Samples V8 JS heap usage across all relevant page and worker targets in one test `BrowserContext`,
 * deduplicating strictly by `Runtime.getIsolateId` and preserving raw per-target observations and timing skew.
 *
 * Guarantees that every attached CDP target session and the browser CDP session are detached in `finally`
 * before returning, preventing Chromium from keeping a SharedWorker alive past native client teardown.
 *
 * @param {Object} options
 * @param {import('@playwright/test').Browser} options.browser
 * @param {Array<{role: String, page: import('@playwright/test').Page}>} options.labeledPages
 * @param {String} options.expectedOrigin Origin prefix (`http://127.0.0.1:<port>`) scoping relevant targets.
 * @param {String} options.phase Descriptive checkpoint label (e.g. `'post_workload_unforced'`, `'post_workload_settled_gc'`).
 * @param {Boolean} [options.forceGc=false] When true, executes 2x `HeapProfiler.collectGarbage` per distinct isolate before reading heap usage.
 * @param {Number} [options.gcSettleMs=50] Pause after forced GC before sampling `Runtime.getHeapUsage`.
 * @param {Object} [options.expectedTopology]
 * @param {Number} [options.expectedTopology.minPages=2]
 * @param {Number} [options.expectedTopology.minSharedWorkers=0]
 * @param {Boolean} [options.expectedTopology.requireSharedAppWorker=false]
 * @returns {Promise<Object>} Structured isolate-deduplicated JS heap observation receipt.
 */
export async function sampleContextJsHeap({
    browser,
    expectedOrigin,
    expectedTopology = {},
    forceGc = false,
    gcSettleMs = 50,
    labeledPages,
    phase
}) {
    const {
        minPages               = 2,
        minSharedWorkers       = 0,
        requireSharedAppWorker = false
    } = expectedTopology;

    const incompleteReasons = [];

    if (typeof browser?.newBrowserCDPSession !== 'function') {
        return {
            complete              : false,
            deduplicatedTotalBytes: null,
            deduplicatedTotalMiB  : null,
            deduplicatedUsedBytes : null,
            deduplicatedUsedMiB   : null,
            diagnostics           : {sampleSpanMs: 0},
            forceGc,
            incompleteReasons     : ['browser.newBrowserCDPSession is unavailable (Chromium CDP required)'],
            isolates              : [],
            metricScope           : 'V8 JS heap only (Runtime.getHeapUsage); excludes external backing stores, Blink DOM native memory, and OS RSS.',
            phase,
            rawObservations       : []
        }
    }

    const {browserContextId, contextIds, pageTargetRoles} = await resolvePageTargetMetadata(labeledPages);

    if (!browserContextId) {
        incompleteReasons.push(
            `Expected all pages in one browserContextId, observed ${JSON.stringify(contextIds)}`
        )
    }

    const browserCdp = await browser.newBrowserCDPSession(),
          messenger  = createTargetMessenger(browserCdp);

    const attachedHandles = [];

    try {
        const {targetInfos} = await browserCdp.send('Target.getTargets'),
              relevantTypes = new Set(['page', 'shared_worker', 'worker', 'service_worker']);

        const matchedTargets = targetInfos.filter(info => {
            if (!relevantTypes.has(info.type)) return false;
            if (pageTargetRoles.has(info.targetId)) return true;
            if (browserContextId && info.browserContextId !== browserContextId) return false;
            return typeof info.url === 'string' && info.url.startsWith(expectedOrigin)
        });

        const observedPages         = matchedTargets.filter(t => t.type === 'page'),
              observedSharedWorkers = matchedTargets.filter(t => t.type === 'shared_worker');

        if (observedPages.length < minPages) {
            incompleteReasons.push(`Expected at least ${minPages} page target(s), observed ${observedPages.length}`)
        }

        if (observedSharedWorkers.length < minSharedWorkers) {
            incompleteReasons.push(
                `Expected at least ${minSharedWorkers} shared_worker target(s), observed ${observedSharedWorkers.length}`
            )
        }

        if (requireSharedAppWorker) {
            const hasAppWorker = observedSharedWorkers.some(t => classifyTargetRole(t, pageTargetRoles) === 'shared-app-worker');

            if (!hasAppWorker) {
                incompleteReasons.push('Missing expected shared-app-worker target in test BrowserContext')
            }
        }

        // Attach to all matched targets and read each target's V8 isolate ID first
        const targetEntries = [];

        for (const info of matchedTargets) {
            const role = classifyTargetRole(info, pageTargetRoles);

            try {
                const handle = await messenger.attach(info.targetId);
                attachedHandles.push(handle);

                let isolateId = null,
                    error     = null;

                try {
                    const res = await handle.send('Runtime.getIsolateId');
                    isolateId = res?.id ? String(res.id) : null;

                    if (!isolateId) {
                        error = 'Runtime.getIsolateId returned empty id';
                        incompleteReasons.push(`Target ${info.targetId} (${role}) returned no isolateId`)
                    }
                } catch (err) {
                    error = `Runtime.getIsolateId failed: ${err.message}`;
                    incompleteReasons.push(`Target ${info.targetId} (${role}): ${error}`)
                }

                targetEntries.push({error, handle, info, isolateId, role})
            } catch (err) {
                const error = `Target.attachToTarget failed: ${err.message}`;
                incompleteReasons.push(`Target ${info.targetId} (${role}): ${error}`);
                targetEntries.push({error, handle: null, info, isolateId: null, role})
            }
        }

        // Optional settled-GC checkpoint: collect garbage twice per distinct V8 isolate before reading heap usage
        const gcByIsolate = new Map();

        if (forceGc) {
            for (const entry of targetEntries) {
                if (!entry.handle || !entry.isolateId || gcByIsolate.has(entry.isolateId)) {
                    continue
                }

                let gcRuns  = 0,
                    gcError = null;

                try {
                    await entry.handle.send('HeapProfiler.enable').catch(() => {});
                    await entry.handle.send('HeapProfiler.collectGarbage');
                    gcRuns++;
                    await entry.handle.send('HeapProfiler.collectGarbage');
                    gcRuns++
                } catch (err) {
                    gcError = err.message
                }

                gcByIsolate.set(entry.isolateId, {gcError, gcRuns})
            }

            if (gcSettleMs > 0) {
                await new Promise(resolve => setTimeout(resolve, gcSettleMs))
            }
        }

        // Read Runtime.getHeapUsage across all attached targets, recording exact read skew
        const spanStartMs     = performance.now(),
              rawObservations = [];

        for (const entry of targetEntries) {
            const {handle, info, isolateId, role} = entry,
                  readStartMs                     = performance.now();

            let usedSizeBytes  = null,
                totalSizeBytes = null,
                error          = entry.error;

            if (handle) {
                try {
                    const usage = await handle.send('Runtime.getHeapUsage');

                    if (typeof usage?.usedSize === 'number' && typeof usage?.totalSize === 'number') {
                        usedSizeBytes  = usage.usedSize;
                        totalSizeBytes = usage.totalSize
                    } else {
                        error = error || 'Runtime.getHeapUsage returned non-numeric sizes';
                        incompleteReasons.push(`Target ${info.targetId} (${role}) returned non-numeric heap sizes`)
                    }
                } catch (err) {
                    error = error ? `${error}; Runtime.getHeapUsage failed: ${err.message}` : `Runtime.getHeapUsage failed: ${err.message}`;
                    incompleteReasons.push(`Target ${info.targetId} (${role}): Runtime.getHeapUsage failed: ${err.message}`)
                }
            }

            const readEndMs = performance.now();

            rawObservations.push({
                error            : error || null,
                isolateId,
                readDurationMs   : roundTo(readEndMs - readStartMs, 2),
                role,
                sampledAtOffsetMs: roundTo(readStartMs - spanStartMs, 2),
                targetId         : info.targetId,
                targetType       : info.type,
                totalSizeBytes,
                url              : info.url,
                usedSizeBytes
            })
        }

        const sampleSpanMs = roundTo(performance.now() - spanStartMs, 2),
              aggregated   = aggregateIsolateHeapObservations({
                  expectedTopology,
                  gcByIsolate,
                  initialIncompleteReasons: incompleteReasons,
                  rawObservations
              });

        return {
            browserContextId,
            complete              : aggregated.complete,
            deduplicatedTotalBytes: aggregated.deduplicatedTotalBytes,
            deduplicatedTotalMiB  : aggregated.deduplicatedTotalMiB,
            deduplicatedUsedBytes : aggregated.deduplicatedUsedBytes,
            deduplicatedUsedMiB   : aggregated.deduplicatedUsedMiB,
            diagnostics           : {
                ...aggregated.diagnostics,
                sampleSpanMs
            },
            forceGc,
            incompleteReasons     : aggregated.incompleteReasons,
            isolates              : aggregated.isolates,
            metricScope           : 'V8 JS heap only (Runtime.getHeapUsage), deduplicated by Runtime.getIsolateId across all page and worker targets in the test BrowserContext; distinct from TypedArray/ArrayBuffer/Wasm backing stores, Blink DOM native memory, and OS process RSS.',
            phase,
            rawObservations
        }
    } finally {
        // Detach every attached target session BEFORE detaching browserCdp and BEFORE callers close pages
        for (const handle of attachedHandles) {
            await handle.detach().catch(() => {})
        }
        await messenger.detachAll();
        messenger.dispose();
        await browserCdp.detach().catch(() => {})
    }
}
