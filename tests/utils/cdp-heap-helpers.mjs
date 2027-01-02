/**
 * @module tests/utils/cdp-heap-helpers
 * @summary Chromium CDP isolate-deduplicated JS heap measurement shared across multi-window and Big Data benchmarks.
 */
import {performance} from 'node:perf_hooks';

const defaultCdpTimeoutMs = 5000;
const relevantTypes = new Set(['page', 'shared_worker', 'worker', 'service_worker']);
const singletonWorkers = new Set([
    'shared-app-worker', 'shared-data-worker', 'shared-vdom-worker',
    'dedicated-app-worker', 'dedicated-data-worker', 'dedicated-vdom-worker', 'react-data-worker'
]);
const roundTo = (v, d = 2) => Math.round(v * (10 ** d)) / (10 ** d);

/** @summary Converts bytes to mebibytes rounded to 2 decimal places, preserving null. */
export const bytesToMiB = bytes => typeof bytes === 'number' && Number.isFinite(bytes) ? roundTo(bytes / 1048576, 2) : null;

/** @summary Classifies a CDP target into a canonical page or worker role. */
export function classifyTargetRole(info, pageTargetRoles = new Map()) {
    if (pageTargetRoles.has(info.targetId)) return pageTargetRoles.get(info.targetId);
    if (info.type === 'page') return pageTargetRoles.size ? 'page-other' : 'page';
    const url = info.url || '';
    if (info.type === 'shared_worker' || info.type === 'worker') {
        const prefix = info.type === 'shared_worker' ? 'shared' : 'dedicated';
        if (/appworker\.js|\/worker\/App\.mjs/i.test(url)) return `${prefix}-app-worker`;
        if (/dataworker\.js|\/worker\/Data\.mjs/i.test(url)) return `${prefix}-data-worker`;
        if (/vdomworker\.js|\/worker\/VDom\.mjs/i.test(url)) return `${prefix}-vdom-worker`;
        if (info.type === 'shared_worker' && /canvasworker\.js|\/worker\/Canvas\.mjs/i.test(url)) return 'shared-canvas-worker';
        if (info.type === 'worker' && /data\.worker[-.][^/]*\.js|\/data\.worker\.js/i.test(url)) return 'react-data-worker';
        return `${prefix}-worker`;
    }
    return info.type === 'service_worker' ? 'service-worker' : (info.type || 'unknown');
}

async function withContextCdp(browser, labeledPages, fn) {
    const pageTargetRoles = new Map(), contextIds = [];
    for (const {role, page} of labeledPages) {
        const session = await page.context().newCDPSession(page);
        try {
            const {targetInfo} = await session.send('Target.getTargetInfo');
            if (targetInfo?.targetId) pageTargetRoles.set(targetInfo.targetId, role);
            if (targetInfo?.browserContextId) contextIds.push(targetInfo.browserContextId);
        } finally { await session.detach().catch(() => {}); }
    }
    const uniqueContexts = [...new Set(contextIds)];
    const browserContextId = uniqueContexts.length === 1 ? uniqueContexts[0] : null;
    const browserCdp = await browser.newBrowserCDPSession();
    const pendingBySession = new Map(), attachedSessions = new Set();
    let nextId = 0;

    const onMessage = ({message, sessionId}) => {
        const pending = pendingBySession.get(sessionId);
        if (!pending) return;
        let parsed; try { parsed = JSON.parse(message); } catch { return; }
        const entry = parsed.id !== undefined ? pending.get(parsed.id) : null;
        if (!entry) return;
        clearTimeout(entry.timer); pending.delete(parsed.id);
        parsed.error ? entry.reject(new Error(parsed.error.message || JSON.stringify(parsed.error))) : entry.resolve(parsed.result ?? {});
    };
    browserCdp.on('Target.receivedMessageFromTarget', onMessage);

    const detachSession = async sessionId => {
        if (!attachedSessions.delete(sessionId)) return;
        for (const {reject, timer} of (pendingBySession.get(sessionId)?.values() || [])) { clearTimeout(timer); reject(new Error(`Detached ${sessionId}`)); }
        pendingBySession.delete(sessionId);
        await browserCdp.send('Target.detachFromTarget', {sessionId}).catch(() => {});
    };

    const attach = async targetId => {
        const {sessionId} = await browserCdp.send('Target.attachToTarget', {flatten: false, targetId});
        attachedSessions.add(sessionId); pendingBySession.set(sessionId, new Map());
        const send = (method, params = {}, timeoutMs = defaultCdpTimeoutMs) => new Promise((resolve, reject) => {
            const pending = pendingBySession.get(sessionId);
            if (!pending) return reject(new Error(`Session ${sessionId} detached`));
            const id = ++nextId;
            const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout (${timeoutMs}ms) on ${method}`)); }, timeoutMs);
            pending.set(id, {reject, resolve, timer});
            browserCdp.send('Target.sendMessageToTarget', {message: JSON.stringify({id, method, params}), sessionId})
                .catch(err => { clearTimeout(timer); pending.delete(id); reject(err); });
        });
        return {sessionId, send, detach: () => detachSession(sessionId)};
    };

    try { return await fn({browserCdp, browserContextId, contextIds: uniqueContexts, pageTargetRoles, attach}); }
    finally {
        for (const sid of [...attachedSessions]) await detachSession(sid);
        browserCdp.off?.('Target.receivedMessageFromTarget', onMessage);
        await browserCdp.detach().catch(() => {});
    }
}

/** @summary Aggregates raw per-target observations by V8 `isolateId`, rejecting missing, duplicate, or unexpected workers. */
export function aggregateIsolateHeapObservations({expectedTopology = {}, gcByIsolate = new Map(), initialIncompleteReasons = [], rawObservations = []} = {}) {
    const {minPages = expectedTopology.expectedRoles ? 1 : 2, minSharedWorkers = 0, requireSharedAppWorker = false, expectedRoles = [], forbiddenRoles = []} = expectedTopology;
    const reasons = [...initialIncompleteReasons];
    const pageObs = rawObservations.filter(o => o.targetType === 'page'), sharedObs = rawObservations.filter(o => o.targetType === 'shared_worker');
    if (pageObs.length < minPages) reasons.push(`Expected at least ${minPages} page target(s), observed ${pageObs.length}`);
    if (sharedObs.length < minSharedWorkers) reasons.push(`Expected at least ${minSharedWorkers} shared_worker target(s), observed ${sharedObs.length}`);
    if (requireSharedAppWorker && !sharedObs.some(o => o.role === 'shared-app-worker')) reasons.push('Missing expected shared-app-worker target');

    const seenTargets = new Set(), roleCounts = new Map(), groups = new Map();
    for (const obs of rawObservations) {
        if (obs.targetId && seenTargets.has(obs.targetId)) reasons.push(`duplicate-target-id:${obs.targetId}`);
        if (obs.targetId) seenTargets.add(obs.targetId);
        if (obs.error) { reasons.push(`Target ${obs.targetId} (${obs.role}): ${obs.error}`); continue; }
        if (!obs.isolateId) { reasons.push(`Target ${obs.targetId} (${obs.role}) missing isolateId`); continue; }
        if (typeof obs.usedSizeBytes !== 'number' || typeof obs.totalSizeBytes !== 'number') { reasons.push(`Target ${obs.targetId} (${obs.role}) missing numeric heap usage`); continue; }
        roleCounts.set(obs.role, (roleCounts.get(obs.role) || 0) + 1);
        (groups.get(obs.isolateId) || groups.set(obs.isolateId, []).get(obs.isolateId)).push(obs);
    }
    for (const role of expectedRoles) if (!roleCounts.get(role)) reasons.push(`missing-expected-role:${role}`);
    for (const role of forbiddenRoles) if (roleCounts.get(role)) reasons.push(`unexpected-role:${role}`);
    for (const [role, count] of roleCounts) if (singletonWorkers.has(role) && count > 1) reasons.push(`duplicate-worker-role:${role}x${count}`);

    const isolates = [...groups.entries()].map(([isolateId, group]) => {
        const used = group.map(i => i.usedSizeBytes), total = group.map(i => i.totalSizeBytes);
        const usedMax = Math.max(...used), totalMax = Math.max(...total), gc = gcByIsolate.get(isolateId) || {gcError: null, gcRuns: 0};
        if (gc.gcError) reasons.push(`gc-error:${isolateId}:${gc.gcError}`);
        return {
            gcError: gc.gcError, gcRuns: gc.gcRuns, isolateId, observationCount: group.length,
            roles: group.map(i => i.role), targetIds: group.map(i => i.targetId), targetTypes: [...new Set(group.map(i => i.targetType))],
            totalSizeBytes: totalMax, totalSizeMiB: bytesToMiB(totalMax), totalSpreadBytes: totalMax - Math.min(...total),
            usedSizeBytes: usedMax, usedSizeMiB: bytesToMiB(usedMax), usedSpreadBytes: usedMax - Math.min(...used)
        };
    });

    const incompleteReasons = [...new Set(reasons)], complete = incompleteReasons.length === 0 && isolates.length > 0;
    const deduplicatedUsedBytes = complete ? isolates.reduce((s, i) => s + i.usedSizeBytes, 0) : null;
    const deduplicatedTotalBytes = complete ? isolates.reduce((s, i) => s + i.totalSizeBytes, 0) : null;
    const pageOnlyUsedBytes = complete ? isolates.filter(i => i.targetTypes.includes('page')).reduce((s, i) => s + i.usedSizeBytes, 0) : null;
    const workersUsedBytes = complete ? deduplicatedUsedBytes - pageOnlyUsedBytes : null;
    const validPages = pageObs.filter(o => typeof o.usedSizeBytes === 'number');
    const naivePageSum = validPages.length ? validPages.reduce((s, o) => s + o.usedSizeBytes, 0) : null;
    return {
        complete, deduplicatedTotalBytes, deduplicatedTotalMiB: bytesToMiB(deduplicatedTotalBytes),
        deduplicatedUsedBytes, deduplicatedUsedMiB: bytesToMiB(deduplicatedUsedBytes),
        pageOnlyUsedBytes, pageOnlyUsedMiB: bytesToMiB(pageOnlyUsedBytes), workersUsedBytes, workersUsedMiB: bytesToMiB(workersUsedBytes),
        diagnostics: {distinctIsolateCount: isolates.length, naivePageSumDiagnosticOnlyBytes: naivePageSum, naivePageSumDiagnosticOnlyMiB: bytesToMiB(naivePageSum), pagesShareIsolate: validPages.length > 1 && new Set(validPages.map(o => o.isolateId).filter(Boolean)).size < validPages.length, targetCount: rawObservations.length},
        incompleteReasons, isolates
    };
}

/** @summary Samples V8 JS heap across all same-context page and worker targets, deduplicated by V8 isolate ID. */
export async function sampleContextJsHeap({browser, expectedOrigin, expectedTopology = {}, forceGc = false, gcSettleMs = 50, labeledPages, phase, getPhase}) {
    return withContextCdp(browser, labeledPages, async ({browserCdp, browserContextId, contextIds, pageTargetRoles, attach}) => {
        const initialReasons = browserContextId ? [] : [`Expected one browserContextId, got ${JSON.stringify(contextIds)}`];
        const startPhaseObj = getPhase ? getPhase() : {phase, seq: 0}, startedAtMs = performance.now();
        const {targetInfos} = await browserCdp.send('Target.getTargets');
        const matched = targetInfos.filter(info => relevantTypes.has(info.type) && (
            pageTargetRoles.has(info.targetId) || ((!browserContextId || info.browserContextId === browserContextId)
                && ((typeof info.url === 'string' && info.url.startsWith(expectedOrigin)) || (info.type === 'worker' && !info.url && Boolean(browserContextId))))
        ));

        const entries = [];
        for (const info of matched) {
            let role = classifyTargetRole(info, pageTargetRoles), url = info.url || '';
            try {
                const handle = await attach(info.targetId);
                if (!url && info.type === 'worker') {
                    const r = await handle.send('Runtime.evaluate', {expression: 'globalThis.location?.href || ""', returnByValue: true}).catch(() => null);
                    if (r?.result?.value) { url = r.result.value; role = classifyTargetRole({...info, url}, pageTargetRoles); }
                }
                let isolateId = null, error = null;
                try { const res = await handle.send('Runtime.getIsolateId'); isolateId = res?.id ? String(res.id) : null; }
                catch (err) { error = `Runtime.getIsolateId failed: ${err.message}`; }
                if (!isolateId && !error) error = 'Runtime.getIsolateId returned empty id';
                entries.push({error, handle, info: {...info, url}, isolateId, role});
            } catch (err) { entries.push({error: `Target.attachToTarget failed: ${err.message}`, handle: null, info, isolateId: null, role}); }
        }

        const gcByIsolate = new Map();
        if (forceGc) {
            for (const e of entries) {
                if (!e.handle || !e.isolateId || gcByIsolate.has(e.isolateId)) continue;
                let gcRuns = 0, gcError = null;
                try {
                    await e.handle.send('HeapProfiler.enable').catch(() => {});
                    await e.handle.send('HeapProfiler.collectGarbage'); gcRuns++;
                    await e.handle.send('HeapProfiler.collectGarbage'); gcRuns++;
                } catch (err) { gcError = err.message; }
                gcByIsolate.set(e.isolateId, {gcError, gcRuns});
            }
            if (gcSettleMs > 0) await new Promise(r => setTimeout(r, gcSettleMs));
        }

        const spanStartMs = performance.now();
        const rawObservations = await Promise.all(entries.map(async e => {
            const sendAtMs = performance.now();
            let usedSizeBytes = null, totalSizeBytes = null, error = e.error;
            if (e.handle) {
                try {
                    const u = await e.handle.send('Runtime.getHeapUsage');
                    if (typeof u?.usedSize === 'number' && typeof u?.totalSize === 'number') { usedSizeBytes = u.usedSize; totalSizeBytes = u.totalSize; }
                    else error = error || 'Runtime.getHeapUsage returned non-numeric sizes';
                } catch (err) { error = error ? `${error}; ${err.message}` : `Runtime.getHeapUsage failed: ${err.message}`; }
            }
            const replyAtMs = performance.now();
            return {error: error || null, isolateId: e.isolateId, readDurationMs: roundTo(replyAtMs - sendAtMs, 2), role: e.role, sampledAtOffsetMs: roundTo(sendAtMs - spanStartMs, 2), sendAtMs: roundTo(sendAtMs, 2), replyAtMs: roundTo(replyAtMs, 2), targetId: e.info.targetId, targetType: e.info.type, totalSizeBytes, url: e.info.url, usedSizeBytes};
        }));

        const endedAtMs = performance.now(), endPhaseObj = getPhase ? getPhase() : startPhaseObj;
        const mixedPhase = endPhaseObj.phase !== startPhaseObj.phase || endPhaseObj.seq !== startPhaseObj.seq;
        if (mixedPhase) initialReasons.push(`mixed-phase-boundary:${startPhaseObj.phase}->${endPhaseObj.phase}`);
        const aggregated = aggregateIsolateHeapObservations({expectedTopology, gcByIsolate, initialIncompleteReasons: initialReasons, rawObservations});
        return {
            browserContextId, ...aggregated, diagnostics: {...aggregated.diagnostics, sampleSpanMs: roundTo(endedAtMs - spanStartMs, 2)},
            endedAtMs: roundTo(endedAtMs, 2), endPhase: endPhaseObj.phase, forceGc, mixedPhase,
            metricScope: 'V8 JS heap only (Runtime.getHeapUsage), deduplicated by Runtime.getIsolateId across same-context page and worker targets; excludes backing stores, Blink DOM, and OS RSS.',
            phase: startPhaseObj.phase, rawObservations, startedAtMs: roundTo(startedAtMs, 2), startPhase: startPhaseObj.phase
        };
    });
}

/** @summary Evaluates an expression inside a same-context target matching `role` and detaches strictly in `finally`. */
export async function evaluateInTargetRole({browser, expectedOrigin, labeledPages, role, expression}) {
    return withContextCdp(browser, labeledPages, async ({browserCdp, browserContextId, pageTargetRoles, attach}) => {
        const target = (await browserCdp.send('Target.getTargets')).targetInfos.find(info =>
            relevantTypes.has(info.type) && (!browserContextId || info.browserContextId === browserContextId)
            && typeof info.url === 'string' && info.url.startsWith(expectedOrigin) && classifyTargetRole(info, pageTargetRoles) === role
        );
        if (!target) throw new Error(`Target role "${role}" not found in test BrowserContext`);
        const res = await (await attach(target.targetId)).send('Runtime.evaluate', {expression, returnByValue: true, awaitPromise: true});
        if (res?.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
        return res?.result?.value;
    });
}

/** @summary Validates bounded scalar checkpoint fields (ARIA dimensions, owning row count, settled visible row, Turbo tail). */
export function verifyCheckpointScalars(v) {
    const reasons = [];
    if (!v || typeof v !== 'object') return {ok: false, reasons: ['missing-verification'], details: {}};
    if (v.expectUnmounted) {
        if (v.mounted !== false) reasons.push('expected-unmounted');
        if (v.hasViewport === false) reasons.push('surviving-shell-lost');
        return {ok: !reasons.length, reasons, details: v};
    }
    if (!v.mounted) reasons.push('grid-not-mounted');
    if (v.ariaRowCount !== v.expectedRows + 1) reasons.push(`aria-rowcount-mismatch:expected=${v.expectedRows + 1},actual=${v.ariaRowCount}`);
    if (v.ariaColCount !== v.expectedCols) reasons.push(`aria-colcount-mismatch:expected=${v.expectedCols},actual=${v.ariaColCount}`);
    if (v.heldRowCount !== v.expectedRows) reasons.push(`held-row-count-mismatch:expected=${v.expectedRows},actual=${v.heldRowCount}`);
    if (v.heldColCount !== v.expectedCols) reasons.push(`held-col-count-mismatch:expected=${v.expectedCols},actual=${v.heldColCount}`);
    if (!v.visibleRowMatch) reasons.push('settled-visible-row-mismatch');
    if (v.requireLazyTail && v.tailIsRecord !== false) reasons.push(`turbo-mode-tail-hydrated:tailIsRecord=${v.tailIsRecord}`);
    return {ok: !reasons.length, reasons, details: v};
}

/** @summary Deterministically recomputes pass aggregates from raw samples; lost worker samples (including mid-poll) mark the pass inconclusive. */
export function summarizeHeapPass({passType, samples = [], checkpoints = [], requestedIntervalMs = 40, skewFilterMs = 100}) {
    const inconclusiveReasons = [];
    const hasNonMixedFailure = s => (s.incompleteReasons || []).some(r => !r.startsWith('mixed-phase-boundary:'));
    const mixedPhaseSamples = samples.filter(s => s.mixedPhase && !hasNonMixedFailure(s));
    const lostSamples = samples.filter(s => !s.complete && (hasNonMixedFailure(s) || !s.mixedPhase));
    const validSamples = samples.filter(s => s.complete);
    if (passType === 'unforced' && samples.some(s => s.forceGc)) inconclusiveReasons.push('forced-gc-in-unforced-pass');
    if (lostSamples.length) inconclusiveReasons.push(`lost-samples:${lostSamples.length}/${samples.length}:${[...new Set(lostSamples.flatMap(s => s.incompleteReasons || ['incomplete']))].join('|')}`);
    if (!validSamples.length) inconclusiveReasons.push('no-valid-samples');

    const pickMax = (list, fn) => list.reduce((b, s) => (!b || fn(s) > fn(b) ? s : b), null);
    const shapeMax = s => s ? {phase: s.phase, spanMs: s.diagnostics?.sampleSpanMs ?? null, allIsolatesBytes: s.deduplicatedUsedBytes, allIsolatesMiB: s.deduplicatedUsedMiB, pageOnlyBytes: s.pageOnlyUsedBytes, pageOnlyMiB: s.pageOnlyUsedMiB, workersBytes: s.workersUsedBytes, workersMiB: s.workersUsedMiB} : null;
    const starts = samples.map(s => s.startedAtMs).filter(Number.isFinite), spacings = starts.slice(1).map((t, i) => roundTo(t - starts[i], 2));
    const spans = samples.map(s => s.diagnostics?.sampleSpanMs).filter(Number.isFinite);
    const med = arr => { const s = [...arr].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };

    const checkpointMap = {};
    for (const cp of checkpoints) {
        const ver = verifyCheckpointScalars(cp.verification), s = cp.rawSample;
        const cpReasons = [...(s?.complete ? [] : (s?.incompleteReasons || ['missing-sample'])), ...ver.reasons], ok = !cpReasons.length;
        if (!ok && !cp.isLifecycleControl) inconclusiveReasons.push(`checkpoint:${cp.checkpointId}:${cpReasons.join('|')}`);
        checkpointMap[cp.checkpointId] = {status: ok ? 'complete' : 'inconclusive', mounted: cp.mounted, dataOwner: cp.dataOwner, allIsolatesUsedBytes: ok ? s.deduplicatedUsedBytes : null, allIsolatesUsedMiB: ok ? s.deduplicatedUsedMiB : null, pageOnlyUsedBytes: ok ? s.pageOnlyUsedBytes : null, pageOnlyUsedMiB: ok ? s.pageOnlyUsedMiB : null, workersUsedBytes: ok ? s.workersUsedBytes : null, workersUsedMiB: ok ? s.workersUsedMiB : null, isolates: ok ? s.isolates : [], verification: ver, reasons: cpReasons};
    }

    const delta = (a, b) => (typeof a === 'number' && typeof b === 'number') ? roundTo(a - b, 2) : null;
    const [base, r1, r2] = ['establish-1k-200', 'cycle1-return-1k-200', 'cycle2-return-1k-200'].map(k => checkpointMap[k]?.allIsolatesUsedMiB);
    const status = !inconclusiveReasons.length ? 'complete' : 'inconclusive';
    return {
        passType, status, inconclusiveReasons,
        sampleCounts: {total: samples.length, valid: validSamples.length, mixedPhaseRejected: mixedPhaseSamples.length, lostSamples: lostSamples.length},
        samplingUncertainty: {requestedIntervalMs: passType === 'unforced' ? requestedIntervalMs : null, skewFilterMs, observedSpacingMedianMs: med(spacings), observedSpacingMaxMs: spacings.length ? Math.max(...spacings) : null, sampleSpanMedianMs: med(spans), sampleSpanMaxMs: spans.length ? Math.max(...spans) : null, spansExceedingFilterCount: spans.filter(x => x > skewFilterMs).length, peakClaimSupported: false},
        maxObservedAllIsolates: status === 'complete' ? shapeMax(pickMax(validSamples, s => s.deduplicatedUsedBytes)) : null,
        maxObservedFilteredAllIsolates: status === 'complete' ? shapeMax(pickMax(validSamples.filter(s => (s.diagnostics?.sampleSpanMs ?? Infinity) <= skewFilterMs), s => s.deduplicatedUsedBytes)) : null,
        maxObservedPageOnly: status === 'complete' ? shapeMax(pickMax(validSamples, s => s.pageOnlyUsedBytes)) : null,
        checkpoints: checkpointMap,
        replacementDeltas: {cycle1VsBaselineSmallMiB: delta(r1, base), cycle2VsBaselineSmallMiB: delta(r2, base), cycle2VsCycle1SmallMiB: delta(r2, r1)}
    };
}

/** @summary Builds a paired Neo vs React comparison exposing how page-only numbers reverse rankings. */
export function buildPairedComparison(neoAgg, reactAgg, checkpointIds = Object.keys(neoAgg?.checkpoints || {})) {
    const byCheckpoint = {}, bothComplete = neoAgg?.status === 'complete' && reactAgg?.status === 'complete';
    let anyExcludingWorkersReversal = false;
    for (const id of checkpointIds) {
        const n = neoAgg?.checkpoints?.[id], r = reactAgg?.checkpoints?.[id], ok = bothComplete && n?.status === 'complete' && r?.status === 'complete';
        const lower = (a, b) => !ok ? null : (a < b ? 'neo' : (b < a ? 'react' : 'tie'));
        const allLower = lower(n?.allIsolatesUsedBytes, r?.allIsolatesUsedBytes), pageLower = lower(n?.pageOnlyUsedBytes, r?.pageOnlyUsedBytes);
        const reverses = Boolean(ok && allLower && pageLower && allLower !== pageLower);
        if (reverses) anyExcludingWorkersReversal = true;
        byCheckpoint[id] = {status: ok ? 'complete' : 'inconclusive', allIsolates: {neoMiB: ok ? n.allIsolatesUsedMiB : null, reactMiB: ok ? r.allIsolatesUsedMiB : null, lowerArm: allLower}, pageOnly: {neoMiB: ok ? n.pageOnlyUsedMiB : null, reactMiB: ok ? r.pageOnlyUsedMiB : null, lowerArm: pageLower}, excludingWorkersReversesRanking: reverses, neoOmittedWorkersMiB: ok ? n.workersUsedMiB : null};
    }
    return {status: bothComplete && Object.values(byCheckpoint).every(c => c.status === 'complete') ? 'complete' : 'inconclusive', anyExcludingWorkersReversal, byCheckpoint};
}
