/**
 * @module tests/utils/big-data-heap-helpers
 * @summary Big Data multi-isolate JS heap layer built on top of the shared CDP isolate observer.
 *
 * Reuses `sampleContextJsHeap`, `aggregateIsolateHeapObservations`, and `bytesToMiB` from
 * `tests/utils/cdp-heap-helpers.mjs` while adding Big Data worker role classification,
 * expected/forbidden/duplicate worker checks, page-vs-worker breakdowns, phase-boundary guards,
 * targeted worker evaluation, checkpoint verification, pass aggregation, and paired comparisons.
 */
import {performance} from 'node:perf_hooks';
import {
    aggregateIsolateHeapObservations,
    bytesToMiB as rawBytesToMiB,
    sampleContextJsHeap
} from './cdp-heap-helpers.mjs';

const defaultCdpTimeoutMs = 5000;

const relevantTargetTypes = new Set([
    'page',
    'shared_worker',
    'worker',
    'service_worker'
]);

const singletonWorkerRoles = new Set([
    'shared-app-worker',
    'shared-data-worker',
    'shared-vdom-worker',
    'dedicated-app-worker',
    'dedicated-data-worker',
    'dedicated-vdom-worker',
    'react-data-worker'
]);

const regeneratedReasonPatterns = [
    /^Target \S+ \(/,
    /^Expected at least \d+ (page|shared_worker) target\(s\)/,
    /^Missing expected shared-app-worker target/
];

/**
 * @summary Rounds a finite number to a fixed number of decimal places.
 * @param {Number} value
 * @param {Number} [digits=2]
 * @returns {Number}
 */
function roundTo(value, digits = 2) {
    const factor = 10 ** digits;
    return Math.round(value * factor) / factor;
}

/**
 * @summary Converts bytes to mebibytes rounded to 2 decimal places, preserving null for non-numbers.
 * @param {Number|null|undefined} bytes
 * @returns {Number|null}
 */
export function bytesToMiB(bytes) {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes)) {
        return null;
    }

    return rawBytesToMiB(bytes);
}

/**
 * @summary Classifies a CDP target info or raw observation into a canonical Big Data page or worker role.
 * @param {Object} info CDP `TargetInfo` or raw observation entry.
 * @param {Map<String, String>} [pageTargetRoles=new Map()]
 * @returns {String}
 */
export function classifyBigDataTargetRole(info, pageTargetRoles = new Map()) {
    if (pageTargetRoles.has(info.targetId)) {
        return pageTargetRoles.get(info.targetId);
    }

    const type = info.type ?? info.targetType;

    if (type === 'page') {
        if (info.role && info.role !== 'page-other') {
            return info.role;
        }

        return pageTargetRoles.size > 0 ? 'page-other' : (info.role || 'page');
    }

    const url = info.url || '';

    if (type === 'shared_worker' || type === 'worker') {
        const prefix = type === 'shared_worker' ? 'shared' : 'dedicated';

        if (/appworker\.js|\/worker\/App\.mjs/i.test(url)) {
            return `${prefix}-app-worker`;
        }

        if (/dataworker\.js|\/worker\/Data\.mjs/i.test(url)) {
            return `${prefix}-data-worker`;
        }

        if (/vdomworker\.js|\/worker\/VDom\.mjs/i.test(url)) {
            return `${prefix}-vdom-worker`;
        }

        if (type === 'shared_worker' && /canvasworker\.js|\/worker\/Canvas\.mjs/i.test(url)) {
            return 'shared-canvas-worker';
        }

        if (type === 'worker' && /data\.worker[-.][^/]*\.js|\/data\.worker\.js/i.test(url)) {
            return 'react-data-worker';
        }

        return `${prefix}-worker`;
    }

    if (type === 'service_worker') {
        return 'service-worker';
    }

    return type || 'unknown';
}

/**
 * @summary Builds the base topology options understood by `cdp-heap-helpers.mjs`.
 * @param {Object} [expectedTopology={}]
 * @returns {{minPages: Number, minSharedWorkers: Number, requireSharedAppWorker: Boolean}}
 */
function toBaseTopology(expectedTopology = {}) {
    const defaultMinPages = expectedTopology.expectedRoles ? 1 : 2;

    return {
        minPages              : expectedTopology.minPages ?? defaultMinPages,
        minSharedWorkers      : expectedTopology.minSharedWorkers ?? 0,
        requireSharedAppWorker: expectedTopology.requireSharedAppWorker ?? false
    };
}

/**
 * @summary Aggregates raw per-target observations by V8 `isolateId`, adding Big Data role, duplicate, GC, and split accounting.
 * @param {Object} [options={}]
 * @param {Object} [options.expectedTopology={}]
 * @param {Map<String, {gcError: String|null, gcRuns: Number}>} [options.gcByIsolate=new Map()]
 * @param {String[]} [options.initialIncompleteReasons=[]]
 * @param {Object[]} [options.rawObservations=[]]
 * @returns {Object}
 */
export function aggregateBigDataHeapObservations({
    expectedTopology = {},
    gcByIsolate = new Map(),
    initialIncompleteReasons = [],
    rawObservations = []
} = {}) {
    const expectedRoles  = expectedTopology.expectedRoles || [];
    const forbiddenRoles = expectedTopology.forbiddenRoles || [];
    const extraReasons   = [];
    const seenTargets    = new Set();
    const roleCounts     = new Map();
    const seenIsolates   = new Set();

    for (const obs of rawObservations) {
        if (obs.targetId && seenTargets.has(obs.targetId)) {
            extraReasons.push(`duplicate-target-id:${obs.targetId}`);
        }

        if (obs.targetId) {
            seenTargets.add(obs.targetId);
        }

        const hasNumericHeap = typeof obs.usedSizeBytes === 'number'
            && typeof obs.totalSizeBytes === 'number';

        if (obs.error || !obs.isolateId || !hasNumericHeap) {
            continue;
        }

        roleCounts.set(obs.role, (roleCounts.get(obs.role) || 0) + 1);
        seenIsolates.add(obs.isolateId);
    }

    for (const role of expectedRoles) {
        if (!roleCounts.get(role)) {
            extraReasons.push(`missing-expected-role:${role}`);
        }
    }

    for (const role of forbiddenRoles) {
        if (roleCounts.get(role)) {
            extraReasons.push(`unexpected-role:${role}`);
        }
    }

    for (const [role, count] of roleCounts.entries()) {
        if (singletonWorkerRoles.has(role) && count > 1) {
            extraReasons.push(`duplicate-worker-role:${role}x${count}`);
        }
    }

    for (const isolateId of seenIsolates) {
        const gcInfo = gcByIsolate.get(isolateId);

        if (gcInfo?.gcError) {
            extraReasons.push(`gc-error:${isolateId}:${gcInfo.gcError}`);
        }
    }

    const base = aggregateIsolateHeapObservations({
        expectedTopology        : toBaseTopology(expectedTopology),
        gcByIsolate,
        initialIncompleteReasons: [...initialIncompleteReasons, ...extraReasons],
        rawObservations
    });

    let pageOnlyUsedBytes = null;
    let workersUsedBytes  = null;

    if (base.complete) {
        pageOnlyUsedBytes = base.isolates
            .filter(iso => iso.targetTypes.includes('page'))
            .reduce((sum, iso) => sum + iso.usedSizeBytes, 0);

        workersUsedBytes = base.deduplicatedUsedBytes - pageOnlyUsedBytes;
    }

    const validPages = rawObservations.filter(
        obs => obs.targetType === 'page' && typeof obs.usedSizeBytes === 'number'
    );

    const distinctPageIsolates = new Set(
        validPages.map(obs => obs.isolateId).filter(Boolean)
    );

    const pagesShareIsolate = validPages.length > 1
        && distinctPageIsolates.size < validPages.length;

    return {
        ...base,
        pageOnlyUsedBytes,
        pageOnlyUsedMiB: bytesToMiB(pageOnlyUsedBytes),
        workersUsedBytes,
        workersUsedMiB : bytesToMiB(workersUsedBytes),
        diagnostics    : {
            ...base.diagnostics,
            pagesShareIsolate
        }
    };
}

/**
 * @summary Samples V8 JS heap across all same-context page and worker targets via `cdp-heap-helpers.mjs`,
 * adding Big Data role classification and phase-boundary checks.
 * @param {Object} options
 * @param {import('@playwright/test').Browser} options.browser
 * @param {String} options.expectedOrigin
 * @param {Object} [options.expectedTopology={}]
 * @param {Boolean} [options.forceGc=false]
 * @param {Number} [options.gcSettleMs=50]
 * @param {Array<{role: String, page: import('@playwright/test').Page}>} options.labeledPages
 * @param {String} [options.phase]
 * @param {Function} [options.getPhase]
 * @returns {Promise<Object>}
 */
export async function sampleBigDataJsHeap({
    browser,
    expectedOrigin,
    expectedTopology = {},
    forceGc = false,
    gcSettleMs = 50,
    labeledPages,
    phase,
    getPhase
}) {
    const startPhaseObj = getPhase ? getPhase() : {phase, seq: 0};
    const startedAtMs   = performance.now();

    const baseSample = await sampleContextJsHeap({
        browser,
        expectedOrigin,
        expectedTopology: toBaseTopology(expectedTopology),
        forceGc,
        gcSettleMs,
        labeledPages,
        phase           : startPhaseObj.phase
    });

    const endedAtMs   = performance.now();
    const endPhaseObj = getPhase ? getPhase() : startPhaseObj;
    const mixedPhase  = endPhaseObj.phase !== startPhaseObj.phase
        || endPhaseObj.seq !== startPhaseObj.seq;

    const sampleSpanMs         = baseSample.diagnostics?.sampleSpanMs ?? 0;
    const estimatedSpanStartMs = Math.max(startedAtMs, endedAtMs - sampleSpanMs);

    const rawObservations = (baseSample.rawObservations || []).map(obs => {
        const sendAtMs  = roundTo(estimatedSpanStartMs + (obs.sampledAtOffsetMs ?? 0), 2);
        const replyAtMs = roundTo(sendAtMs + (obs.readDurationMs ?? 0), 2);

        return {
            ...obs,
            role: classifyBigDataTargetRole(obs),
            sendAtMs,
            replyAtMs
        };
    });

    const gcByIsolate = new Map();

    for (const iso of baseSample.isolates || []) {
        gcByIsolate.set(iso.isolateId, {
            gcError: iso.gcError ?? null,
            gcRuns : iso.gcRuns ?? 0
        });
    }

    const inheritedReasons = (baseSample.incompleteReasons || []).filter(reason => {
        if (rawObservations.length === 0) {
            return true;
        }

        return !regeneratedReasonPatterns.some(pattern => pattern.test(reason));
    });

    if (mixedPhase) {
        inheritedReasons.push(`mixed-phase-boundary:${startPhaseObj.phase}->${endPhaseObj.phase}`);
    }

    const aggregated = aggregateBigDataHeapObservations({
        expectedTopology,
        gcByIsolate,
        initialIncompleteReasons: inheritedReasons,
        rawObservations
    });

    return {
        browserContextId: baseSample.browserContextId ?? null,
        ...aggregated,
        diagnostics     : {
            ...aggregated.diagnostics,
            sampleSpanMs
        },
        endedAtMs       : roundTo(endedAtMs, 2),
        endPhase        : endPhaseObj.phase,
        forceGc,
        mixedPhase,
        metricScope     : baseSample.metricScope,
        phase           : startPhaseObj.phase,
        rawObservations,
        startedAtMs     : roundTo(startedAtMs, 2),
        startPhase      : startPhaseObj.phase
    };
}

/**
 * @summary Resolves the single CDP `browserContextId` and page target roles for a list of labeled pages.
 * @param {Array<{role: String, page: import('@playwright/test').Page}>} labeledPages
 * @returns {Promise<{browserContextId: String|null, pageTargetRoles: Map<String, String>}>}
 */
async function resolveTargetContext(labeledPages) {
    const pageTargetRoles = new Map();
    const contextIds      = [];

    for (const {role, page} of labeledPages) {
        const session = await page.context().newCDPSession(page);

        try {
            const {targetInfo} = await session.send('Target.getTargetInfo');

            if (targetInfo?.targetId) {
                pageTargetRoles.set(targetInfo.targetId, role);
            }

            if (targetInfo?.browserContextId) {
                contextIds.push(targetInfo.browserContextId);
            }
        } finally {
            await session.detach().catch(() => {});
        }
    }

    const uniqueContexts = [...new Set(contextIds)];

    return {
        browserContextId: uniqueContexts.length === 1 ? uniqueContexts[0] : null,
        pageTargetRoles
    };
}

/**
 * @summary Evaluates an expression inside a same-context target matching `role`, detaching all CDP sessions in `finally`.
 * @param {Object} options
 * @param {import('@playwright/test').Browser} options.browser
 * @param {String} options.expectedOrigin
 * @param {Array<{role: String, page: import('@playwright/test').Page}>} options.labeledPages
 * @param {String} options.role
 * @param {String} options.expression
 * @param {Number} [options.timeoutMs=5000]
 * @returns {Promise<*>}
 */
export async function evaluateInTargetRole({
    browser,
    expectedOrigin,
    labeledPages,
    role,
    expression,
    timeoutMs = defaultCdpTimeoutMs
}) {
    const {browserContextId, pageTargetRoles} = await resolveTargetContext(labeledPages);
    const browserCdp = await browser.newBrowserCDPSession();

    let sessionId = null;
    let onMessage = null;
    let timer     = null;

    try {
        const {targetInfos} = await browserCdp.send('Target.getTargets');

        const target = targetInfos.find(info => {
            if (!relevantTargetTypes.has(info.type)) {
                return false;
            }

            if (browserContextId && info.browserContextId !== browserContextId) {
                return false;
            }

            if (typeof info.url !== 'string' || !info.url.startsWith(expectedOrigin)) {
                return false;
            }

            return classifyBigDataTargetRole(info, pageTargetRoles) === role;
        });

        if (!target) {
            throw new Error(`Target role "${role}" not found in test BrowserContext`);
        }

        const attached = await browserCdp.send('Target.attachToTarget', {
            flatten : false,
            targetId: target.targetId
        });

        sessionId = attached.sessionId;

        const messageId = 1;
        const evalPayload = JSON.stringify({
            id    : messageId,
            method: 'Runtime.evaluate',
            params: {
                awaitPromise : true,
                expression,
                returnByValue: true
            }
        });

        const response = await new Promise((resolve, reject) => {
            onMessage = ({message, sessionId: incomingSessionId}) => {
                if (incomingSessionId !== sessionId) {
                    return;
                }

                let parsed;

                try {
                    parsed = JSON.parse(message);
                } catch {
                    return;
                }

                if (parsed.id !== messageId) {
                    return;
                }

                clearTimeout(timer);
                timer = null;

                if (parsed.error) {
                    reject(new Error(parsed.error.message || JSON.stringify(parsed.error)));
                } else {
                    resolve(parsed.result ?? {});
                }
            };

            browserCdp.on('Target.receivedMessageFromTarget', onMessage);

            timer = setTimeout(() => {
                reject(new Error(`CDP timeout (${timeoutMs}ms) evaluating in role "${role}"`));
            }, timeoutMs);

            browserCdp.send('Target.sendMessageToTarget', {
                message: evalPayload,
                sessionId
            }).catch(err => {
                clearTimeout(timer);
                timer = null;
                reject(err);
            });
        });

        if (response?.exceptionDetails) {
            const detail = response.exceptionDetails.exception?.description
                || response.exceptionDetails.text;

            throw new Error(detail);
        }

        return response?.result?.value;
    } finally {
        if (timer) {
            clearTimeout(timer);
        }

        if (onMessage) {
            browserCdp.off?.('Target.receivedMessageFromTarget', onMessage);
        }

        if (sessionId) {
            await browserCdp.send('Target.detachFromTarget', {sessionId}).catch(() => {});
        }

        await browserCdp.detach().catch(() => {});
    }
}

/**
 * @summary Validates bounded scalar checkpoint fields (ARIA dimensions, owning row count, settled visible row, Turbo tail).
 * @param {Object} verification
 * @returns {{ok: Boolean, reasons: String[], details: Object}}
 */
export function verifyCheckpointScalars(verification) {
    const reasons = [];

    if (!verification || typeof verification !== 'object') {
        return {
            ok     : false,
            reasons: ['missing-verification'],
            details: {}
        };
    }

    if (verification.expectUnmounted) {
        if (verification.mounted !== false) {
            reasons.push('expected-unmounted');
        }

        if (verification.hasViewport === false) {
            reasons.push('surviving-shell-lost');
        }

        return {
            ok     : reasons.length === 0,
            reasons,
            details: verification
        };
    }

    if (!verification.mounted) {
        reasons.push('grid-not-mounted');
    }

    const expectedAriaRows = verification.expectedRows + 1;

    if (verification.ariaRowCount !== expectedAriaRows) {
        reasons.push(
            `aria-rowcount-mismatch:expected=${expectedAriaRows},actual=${verification.ariaRowCount}`
        );
    }

    if (verification.ariaColCount !== verification.expectedCols) {
        reasons.push(
            `aria-colcount-mismatch:expected=${verification.expectedCols},actual=${verification.ariaColCount}`
        );
    }

    if (verification.heldRowCount !== verification.expectedRows) {
        reasons.push(
            `held-row-count-mismatch:expected=${verification.expectedRows},actual=${verification.heldRowCount}`
        );
    }

    if (verification.heldColCount !== verification.expectedCols) {
        reasons.push(
            `held-col-count-mismatch:expected=${verification.expectedCols},actual=${verification.heldColCount}`
        );
    }

    if (!verification.visibleRowMatch) {
        reasons.push('settled-visible-row-mismatch');
    }

    if (verification.requireLazyTail && verification.tailIsRecord !== false) {
        reasons.push(`turbo-mode-tail-hydrated:tailIsRecord=${verification.tailIsRecord}`);
    }

    return {
        ok     : reasons.length === 0,
        reasons,
        details: verification
    };
}

/**
 * @summary Returns the upper median value from an array of finite numbers, or null when empty.
 * @param {Number[]} values
 * @returns {Number|null}
 */
function median(values) {
    if (values.length === 0) {
        return null;
    }

    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

/**
 * @summary Picks the sample maximizing a numeric projection function.
 * @param {Object[]} list
 * @param {Function} getValue
 * @returns {Object|null}
 */
function pickMaxSample(list, getValue) {
    let best = null;

    for (const sample of list) {
        if (!best || getValue(sample) > getValue(best)) {
            best = sample;
        }
    }

    return best;
}

/**
 * @summary Formats a winning maximum sample into the report summary shape.
 * @param {Object|null} sample
 * @returns {Object|null}
 */
function formatMaxSample(sample) {
    if (!sample) {
        return null;
    }

    return {
        phase           : sample.phase,
        spanMs          : sample.diagnostics?.sampleSpanMs ?? null,
        allIsolatesBytes: sample.deduplicatedUsedBytes,
        allIsolatesMiB  : sample.deduplicatedUsedMiB,
        pageOnlyBytes   : sample.pageOnlyUsedBytes,
        pageOnlyMiB     : sample.pageOnlyUsedMiB,
        workersBytes    : sample.workersUsedBytes,
        workersMiB      : sample.workersUsedMiB
    };
}

/**
 * @summary Deterministically recomputes pass aggregates from raw samples; lost worker samples mark the pass inconclusive.
 * @param {Object} options
 * @param {String} options.passType
 * @param {Object[]} [options.samples=[]]
 * @param {Object[]} [options.checkpoints=[]]
 * @param {Number} [options.requestedIntervalMs=40]
 * @param {Number} [options.skewFilterMs=100]
 * @returns {Object}
 */
export function summarizeHeapPass({
    passType,
    samples = [],
    checkpoints = [],
    requestedIntervalMs = 40,
    skewFilterMs = 100
}) {
    const inconclusiveReasons = [];

    const hasNonMixedFailure = sample => (sample.incompleteReasons || [])
        .some(reason => !reason.startsWith('mixed-phase-boundary:'));

    const mixedPhaseSamples = samples.filter(
        sample => sample.mixedPhase && !hasNonMixedFailure(sample)
    );

    const lostSamples = samples.filter(
        sample => !sample.complete && (hasNonMixedFailure(sample) || !sample.mixedPhase)
    );

    const validSamples = samples.filter(sample => sample.complete);

    if (passType === 'unforced' && samples.some(sample => sample.forceGc)) {
        inconclusiveReasons.push('forced-gc-in-unforced-pass');
    }

    if (lostSamples.length > 0) {
        const uniqueLostReasons = [
            ...new Set(lostSamples.flatMap(sample => sample.incompleteReasons || ['incomplete']))
        ];

        inconclusiveReasons.push(
            `lost-samples:${lostSamples.length}/${samples.length}:${uniqueLostReasons.join('|')}`
        );
    }

    if (validSamples.length === 0) {
        inconclusiveReasons.push('no-valid-samples');
    }

    const starts   = samples.map(sample => sample.startedAtMs).filter(Number.isFinite);
    const spacings = starts.slice(1).map((time, index) => roundTo(time - starts[index], 2));
    const spans    = samples.map(sample => sample.diagnostics?.sampleSpanMs).filter(Number.isFinite);

    const checkpointMap = {};

    for (const checkpoint of checkpoints) {
        const verification  = verifyCheckpointScalars(checkpoint.verification);
        const sample        = checkpoint.rawSample;
        const sampleReasons = sample?.complete
            ? []
            : (sample?.incompleteReasons || ['missing-sample']);
        const cpReasons     = [...sampleReasons, ...verification.reasons];
        const ok            = cpReasons.length === 0;

        if (!ok && !checkpoint.isLifecycleControl) {
            inconclusiveReasons.push(`checkpoint:${checkpoint.checkpointId}:${cpReasons.join('|')}`);
        }

        checkpointMap[checkpoint.checkpointId] = {
            status              : ok ? 'complete' : 'inconclusive',
            mounted             : checkpoint.mounted,
            dataOwner           : checkpoint.dataOwner,
            allIsolatesUsedBytes: ok ? sample.deduplicatedUsedBytes : null,
            allIsolatesUsedMiB  : ok ? sample.deduplicatedUsedMiB : null,
            pageOnlyUsedBytes   : ok ? sample.pageOnlyUsedBytes : null,
            pageOnlyUsedMiB     : ok ? sample.pageOnlyUsedMiB : null,
            workersUsedBytes    : ok ? sample.workersUsedBytes : null,
            workersUsedMiB      : ok ? sample.workersUsedMiB : null,
            isolates            : ok ? sample.isolates : [],
            verification,
            reasons             : cpReasons
        };
    }

    const computeDelta = (later, earlier) => {
        if (typeof later !== 'number' || typeof earlier !== 'number') {
            return null;
        }

        return roundTo(later - earlier, 2);
    };

    const baselineMiB = checkpointMap['establish-1k-200']?.allIsolatesUsedMiB;
    const return1MiB  = checkpointMap['cycle1-return-1k-200']?.allIsolatesUsedMiB;
    const return2MiB  = checkpointMap['cycle2-return-1k-200']?.allIsolatesUsedMiB;
    const status      = inconclusiveReasons.length === 0 ? 'complete' : 'inconclusive';

    const filteredSamples = validSamples.filter(
        sample => (sample.diagnostics?.sampleSpanMs ?? Infinity) <= skewFilterMs
    );

    const maxAllIsolates = status === 'complete'
        ? formatMaxSample(pickMaxSample(validSamples, sample => sample.deduplicatedUsedBytes))
        : null;

    const maxFilteredAllIsolates = status === 'complete'
        ? formatMaxSample(pickMaxSample(filteredSamples, sample => sample.deduplicatedUsedBytes))
        : null;

    const maxPageOnly = status === 'complete'
        ? formatMaxSample(pickMaxSample(validSamples, sample => sample.pageOnlyUsedBytes))
        : null;

    return {
        passType,
        status,
        inconclusiveReasons,
        sampleCounts                  : {
            total             : samples.length,
            valid             : validSamples.length,
            mixedPhaseRejected: mixedPhaseSamples.length,
            lostSamples       : lostSamples.length
        },
        samplingUncertainty           : {
            requestedIntervalMs      : passType === 'unforced' ? requestedIntervalMs : null,
            skewFilterMs,
            observedSpacingMedianMs  : median(spacings),
            observedSpacingMaxMs     : spacings.length > 0 ? Math.max(...spacings) : null,
            sampleSpanMedianMs       : median(spans),
            sampleSpanMaxMs          : spans.length > 0 ? Math.max(...spans) : null,
            spansExceedingFilterCount: spans.filter(span => span > skewFilterMs).length,
            peakClaimSupported       : false
        },
        maxObservedAllIsolates        : maxAllIsolates,
        maxObservedFilteredAllIsolates: maxFilteredAllIsolates,
        maxObservedPageOnly           : maxPageOnly,
        checkpoints                   : checkpointMap,
        replacementDeltas             : {
            cycle1VsBaselineSmallMiB: computeDelta(return1MiB, baselineMiB),
            cycle2VsBaselineSmallMiB: computeDelta(return2MiB, baselineMiB),
            cycle2VsCycle1SmallMiB  : computeDelta(return2MiB, return1MiB)
        }
    };
}

/**
 * @summary Compares Neo and React byte measurements when both arms are complete.
 * @param {Boolean} ok
 * @param {Number|null} neoBytes
 * @param {Number|null} reactBytes
 * @returns {'neo'|'react'|'tie'|null}
 */
function pickLowerArm(ok, neoBytes, reactBytes) {
    if (!ok) {
        return null;
    }

    if (neoBytes < reactBytes) {
        return 'neo';
    }

    if (reactBytes < neoBytes) {
        return 'react';
    }

    return 'tie';
}

/**
 * @summary Builds a paired Neo vs React comparison exposing how page-only numbers reverse rankings.
 * @param {Object} neoAgg
 * @param {Object} reactAgg
 * @param {String[]} [checkpointIds]
 * @returns {Object}
 */
export function buildPairedComparison(
    neoAgg,
    reactAgg,
    checkpointIds = Object.keys(neoAgg?.checkpoints || {})
) {
    const byCheckpoint = {};
    const bothComplete = neoAgg?.status === 'complete' && reactAgg?.status === 'complete';

    let anyExcludingWorkersReversal = false;

    for (const id of checkpointIds) {
        const neoCp   = neoAgg?.checkpoints?.[id];
        const reactCp = reactAgg?.checkpoints?.[id];
        const ok      = bothComplete && neoCp?.status === 'complete' && reactCp?.status === 'complete';

        const allLower  = pickLowerArm(ok, neoCp?.allIsolatesUsedBytes, reactCp?.allIsolatesUsedBytes);
        const pageLower = pickLowerArm(ok, neoCp?.pageOnlyUsedBytes, reactCp?.pageOnlyUsedBytes);
        const reverses  = Boolean(ok && allLower && pageLower && allLower !== pageLower);

        if (reverses) {
            anyExcludingWorkersReversal = true;
        }

        byCheckpoint[id] = {
            status                       : ok ? 'complete' : 'inconclusive',
            allIsolates                  : {
                neoMiB  : ok ? neoCp.allIsolatesUsedMiB : null,
                reactMiB: ok ? reactCp.allIsolatesUsedMiB : null,
                lowerArm: allLower
            },
            pageOnly                     : {
                neoMiB  : ok ? neoCp.pageOnlyUsedMiB : null,
                reactMiB: ok ? reactCp.pageOnlyUsedMiB : null,
                lowerArm: pageLower
            },
            excludingWorkersReversesRanking: reverses,
            neoOmittedWorkersMiB         : ok ? neoCp.workersUsedMiB : null
        };
    }

    const allCheckpointsComplete = Object.values(byCheckpoint)
        .every(entry => entry.status === 'complete');

    return {
        status: bothComplete && allCheckpointsComplete ? 'complete' : 'inconclusive',
        anyExcludingWorkersReversal,
        byCheckpoint
    };
}
