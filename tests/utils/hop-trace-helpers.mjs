/**
 * Helpers for `tests/neo-big-data-trace.spec.mjs`: trace one render-gated scroll hop by stage and animation frame.
 *
 * Everything that runs in a browser realm is a self-contained function (serialised with `toString()`, like the helpers
 * in `browser-test-helpers.mjs`) and is installed at run time, so no Engine or app source changes. Probes never write to
 * the console: they buffer records in their own realm, and the spec drains them after the hop.
 *
 * Clock: every stamp is `performance.timeOrigin + performance.now()` of its own realm. The App worker's stamps are
 * mapped to the main thread's timeline with an offset measured by a `BroadcastChannel` ping (lowest round trip wins).
 *
 * Frames: `requestAnimationFrame` is wrapped, so each callback is attributed to one rendering update. A stamp inside a
 * frame's callbacks (or the microtasks that follow them) belongs to that frame; a stamp outside any callback, or from
 * another realm, belongs to the first frame that starts after it, because that is the first frame that can show it.
 */

/**
 * The three scroll scenarios of `tests/neo-big-data.spec.mjs` (`'should handle large data changes'`, `vSteps`, `hSteps`
 * and `dSteps`). The hop tables are copied, not shared, so the measured spec stays untouched; a contract in
 * `benchmark-harness-contracts.spec.mjs` fails when the two drift apart.
 * @type {Object<string, {axis: 'vertical'|'horizontal'|'diagonal', hops: {rowId: number, colNum: number|null, field: string|null}[]}>}
 */
export const scrollScenarios = {
    'scroll-vertical-100k': {
        axis: 'vertical',
        hops: [5000, 15000, 30000, 45000, 60000, 75000, 90000, 0].map(rowId => ({rowId, colNum: null, field: null}))
    },
    'scroll-horizontal-200-cols': {
        axis: 'horizontal',
        hops: [30, 60, 90, 120, 150, 180, 195, 0].map(colNum => ({rowId: 0, colNum, field: colNum ? 'number' + colNum : 'firstname'}))
    },
    'scroll-diagonal-2d': {
        axis: 'diagonal',
        hops: [[5000, 30], [15000, 60], [30000, 90], [45000, 120], [60000, 150], [75000, 180], [90000, 195], [0, 0]]
            .map(([rowId, colNum]) => ({rowId, colNum, field: colNum ? 'number' + colNum : 'firstname'}))
    }
};

/**
 * Seams a trace cannot do without. A probe that is absent at the Engine under trace fails the run with this list
 * instead of tracing a pipeline with holes.
 */
export const requiredSeams = {
    main: [
        'Neo.main.DomEvents.sendMessageToApp',
        'Neo.worker.Manager.sendMessage',
        'Neo.worker.Manager.on(message:updateVdom)',
        'Neo.Main.queueWrite',
        'Neo.Main.renderFrame',
        'Neo.main.DeltaUpdates.update'
    ],
    app: [
        'Neo.worker.App.onDomEvent',
        'Neo.grid.ScrollManager.prototype.onContainerScroll',
        'Neo.grid.View.prototype.syncBodies',
        'Neo.component.Abstract.prototype.executeVdomUpdate',
        'Neo.vdom.Helper.updateBatch',
        'Neo.applyDeltas'
    ]
};

/* ------------------------------------------------------------ browser side, main thread ------------------------------------------------------------ */

/**
 * @summary Init script: attributes every `requestAnimationFrame` callback to a frame and records `scroll` events while a trace is active.
 * All callbacks of one rendering update receive the same timestamp, so a new timestamp opens a new frame. A frame's
 * `end` is the last stamp taken in a microtask after one of its callbacks, which is where the landing check and the
 * next hop's scroll assignment run.
 */
export const installHopTraceFrameRecorderInBrowser = () => {
    if (window.top !== window) return;

    const wall      = () => performance.timeOrigin + performance.now(),
          nativeRaf = window.requestAnimationFrame.bind(window),
          state     = window.__hopTrace = {active: false, count: 0, current: null, depth: 0, frames: [], lastTimestamp: null, records: [], wall};

    window.requestAnimationFrame = callback => nativeRaf(timestamp => {
        if (timestamp !== state.lastTimestamp) {
            state.lastTimestamp = timestamp;
            state.current       = {n: ++state.count, timestamp, at: wall(), end: null};
            state.active && state.frames.push(state.current)
        }

        const frame = state.current;
        state.depth++;

        try {
            callback(timestamp)
        } finally {
            state.depth--;
            Promise.resolve().then(() => {frame.end = wall()})
        }
    });

    window.addEventListener('scroll', event => {
        if (!state.active) return;

        const {target} = event;

        state.records.push({
            k   : 'scroll',
            t   : wall(),
            // when the browser created the event; the gap to `t` is the wait for the next rendering update
            born: performance.timeOrigin + event.timeStamp,
            tid : target?.id || target?.nodeName || null,
            top : target?.scrollTop  ?? null,
            left: target?.scrollLeft ?? null
        })
    }, {capture: true, passive: true})
};

/**
 * @summary Wraps the main-thread seams of one scroll hop; every wrapper stamps and delegates. Seams missing at the Engine under trace are reported, not guessed.
 * @returns {{found: Object<string, boolean>}}
 */
export const installHopTraceMainProbesInBrowser = () => {
    const state = window.__hopTrace,
          wall  = state.wall,
          found = {},
          push  = record => {state.active && state.records.push(record)};

    const wrap = (owner, name, label, make) => {
        const original = owner?.[name];

        found[label] = typeof original === 'function';

        if (found[label]) {
            owner[name] = Object.assign(make(original), original)
        }
    };

    const {DomEvents, DeltaUpdates} = Neo.main ?? {},
          {Manager}                 = Neo.worker ?? {},
          Main                      = Neo.Main;

    wrap(DomEvents, 'sendMessageToApp', 'Neo.main.DomEvents.sendMessageToApp', original => function(data) {
        const t0 = wall();

        try {
            return original.apply(this, arguments)
        } finally {
            push({k: 'toApp', t0, t1: wall(), type: data?.type ?? null})
        }
    });

    wrap(Manager, 'sendMessage', 'Neo.worker.Manager.sendMessage', original => function(dest, opts) {
        const t0      = wall(),
              message = original.apply(this, arguments);

        push({k: 'send', t0, t1: wall(), dest, action: opts?.action ?? null, id: message?.id ?? null, eventName: opts?.eventName ?? null, replyId: opts?.replyId ?? null});
        return message
    });

    for (const action of ['updateVdom', 'remoteMethod', 'reply']) {
        found[`Neo.worker.Manager.on(message:${action})`] = typeof Manager?.on === 'function';

        found[`Neo.worker.Manager.on(message:${action})`] && Manager.on('message:' + action, data => push({
            k      : 'recv',
            t      : wall(),
            action,
            id     : data?.id ?? null,
            replyId: data?.replyId ?? null,
            deltas : Array.isArray(data?.deltas) ? data.deltas.length : null
        }))
    }

    wrap(Main, 'queueWrite', 'Neo.Main.queueWrite', original => function(data) {
        push({k: 'queue', t: wall(), replyId: data?.replyId ?? null, running: Boolean(this.running), queued: this.writeQueue?.length ?? null});
        return original.apply(this, arguments)
    });

    wrap(Main, 'scheduleRenderQueueDrain', 'Neo.Main.scheduleRenderQueueDrain', original => function() {
        push({k: 'rafReq', t: wall(), hidden: document.hidden});
        return original.apply(this, arguments)
    });

    wrap(Main, 'renderFrame', 'Neo.Main.renderFrame', original => function() {
        const t0     = wall(),
              viaRaf = state.depth > 0,
              writes = this.writeQueue?.length ?? null;

        try {
            return original.apply(this, arguments)
        } finally {
            push({k: 'render', t0, t1: wall(), viaRaf, writes})
        }
    });

    wrap(DeltaUpdates, 'update', 'Neo.main.DeltaUpdates.update', original => function(data) {
        const t0 = wall();

        try {
            return original.apply(this, arguments)
        } finally {
            push({k: 'apply', t0, t1: wall(), replyId: data?.replyId ?? null, deltas: Array.isArray(data?.deltas) ? data.deltas.length : null, meta: data?.meta ? Object.keys(data.meta).length : 0})
        }
    });

    return {found}
};

/**
 * @summary Samples the clock offset between this realm and the App worker: `offset = worker stamp - main stamp` at one instant, from the lowest round trip.
 * @param {number} [rounds=40]
 * @returns {Promise<{rtt: number, offset: number}[]>}
 */
export const pingHopTraceClockInBrowser = async (rounds = 40) => {
    const wall    = () => performance.timeOrigin + performance.now(),
          channel = new BroadcastChannel('neo-hop-trace-clock'),
          samples = [];
    let pending   = null;

    channel.onmessage = ({data}) => {
        if (data?.k === 'pong' && pending?.id === data.id) {
            const t2 = wall();

            pending.resolve({rtt: t2 - data.t0, offset: data.tw - (data.t0 + t2) / 2})
        }
    };

    for (let id = 0; id < rounds; id++) {
        const sample = await new Promise(resolve => {
            pending = {id, resolve};
            channel.postMessage({k: 'ping', id, t0: wall()});
            setTimeout(() => resolve(null), 500)
        });

        sample && samples.push(sample);
        await new Promise(resolve => setTimeout(resolve, 4))
    }

    channel.close();
    return samples
};

/**
 * @summary Runs the render-gated chain of one scenario up to and including hop `hopIndex`, exactly as `tests/neo-big-data.spec.mjs` does it
 * (same helper, same landing check, next hop issued from inside the previous landing), stopping after the traced hop and
 * waiting `settleMs` so its tail (acknowledgement, throttled second sync) is recorded too.
 * @param {Object} options
 * @param {'vertical'|'horizontal'|'diagonal'} options.axis
 * @param {{rowId: number, colNum: number|null, field: string|null}[]} options.hops
 * @param {number} options.hopIndex
 * @param {string} options.name
 * @param {number} options.settleMs
 * @returns {Promise<Object>}
 */
export const runHopTraceChainInBrowser = async ({axis, hops, hopIndex, name, settleMs}) => {
    const state     = window.__hopTrace,
          wall      = state.wall,
          vScroller = document.querySelector('.neo-grid-view'),
          hScroller = document.querySelector('.neo-grid-horizontal-scrollbar'),
          sampleRow = document.querySelector('.neo-grid-row[data-row-id]'),
          rowHeight = sampleRow ? (parseFloat(sampleRow.style.height) || sampleRow.offsetHeight || 32) : 32,
          issuedAt  = [],
          checkedAt = [],
          landedAt  = [],
          hidden    = [document.hidden];

    const getColScrollLeft = colNum => {
        if (colNum <= 0) return 0;
        const maxLeft = Math.max(0, hScroller.scrollWidth - hScroller.clientWidth);
        return Math.min(maxLeft, 760 + (colNum - 7) * 100)
    };

    const issue = index => {
        const hop = hops[index];

        issuedAt[index] = wall();
        axis !== 'horizontal' && (vScroller.scrollTop  = hop.rowId * rowHeight);
        axis !== 'vertical'   && (hScroller.scrollLeft = getColScrollLeft(hop.colNum))
    };

    let index = 0;

    state.frames.length  = 0;
    state.records.length = 0;
    state.active         = true;

    // Keeps one callback registered, so every rendering update during the trace is a recorded frame
    const keepFrames = () => state.active && requestAnimationFrame(keepFrames);
    requestAnimationFrame(keepFrames);

    const probe = await window.measureMainThreadProbe(name, () => {
        index = 0;
        issue(0)
    }, () => {
        // `checkedAt` is where the landing check started: `isCellInViewport` reads layout, which flushes the style and layout the apply just dirtied
        const checkStart = wall();

        while (index <= hopIndex && window.isCellInViewport(vScroller, hops[index].rowId, hops[index].field)) {
            checkedAt[index] = checkStart;
            landedAt[index]  = wall();
            index++;
            index <= hopIndex && issue(index)
        }

        return index > hopIndex
    });

    await new Promise(resolve => setTimeout(resolve, settleMs));

    hidden.push(document.hidden);
    state.active = false;

    return {checkedAt, hidden, issuedAt, landedAt, probe, frames: state.frames.splice(0), records: state.records.splice(0)}
};

/**
 * @summary Scrolls back to the origin and waits until row 0 is mounted again plus a settle time, so the next scenario starts from the state the measured spec starts it from.
 * @param {number} settleMs
 * @returns {Promise<void>}
 */
export const returnToOriginInBrowser = async settleMs => {
    const vScroller = document.querySelector('.neo-grid-view'),
          hScroller = document.querySelector('.neo-grid-horizontal-scrollbar');

    vScroller.scrollTop  = 0;
    hScroller.scrollLeft = 0;

    await new Promise(resolve => {
        const check = () => window.isCellInViewport(vScroller, 0, 'firstname') ? resolve() : requestAnimationFrame(check);
        check()
    });

    await new Promise(resolve => setTimeout(resolve, settleMs))
};

/* ------------------------------------------------------------ browser side, App worker ------------------------------------------------------------ */

/**
 * @summary Wraps the App-worker seams of one scroll hop and answers clock pings. Per-instance delayables and bound handlers escape prototype wraps, so
 * the throttled `syncGridBody` is wrapped on the scroll manager instance and every other seam is reached through a property that is read at call time.
 * @returns {{found: Object<string, boolean>, grid: Object|null, workerUrl: string|null}}
 */
export const installHopTraceAppProbesInBrowser = () => {
    const wall  = () => performance.timeOrigin + performance.now(),
          found = {},
          state = globalThis.__hopTrace = {active: false, eventDepth: 0, lastBatch: null, post: null, records: [], seq: 0, syncing: null},
          push  = record => {state.active && state.records.push(record)};

    const wrap = (owner, name, label, make) => {
        const original = owner?.[name];

        found[label] = typeof original === 'function';

        if (found[label]) {
            owner[name] = Object.assign(make(original), original)
        }
    };

    // Times one synchronous method and records it as `kind` with the instance id
    const timed = (kind, extra) => original => function() {
        const t0 = wall();

        try {
            return original.apply(this, arguments)
        } finally {
            push({k: kind, id: this?.id ?? null, t0, t1: wall(), ...extra})
        }
    };

    const grid = Neo.manager?.Component?.items?.find(item => Neo.grid?.Container && item instanceof Neo.grid.Container) ?? null;

    wrap(Neo.worker?.App, 'onDomEvent', 'Neo.worker.App.onDomEvent', original => function(data) {
        const t0 = wall();

        state.eventDepth++;

        try {
            return original.apply(this, arguments)
        } finally {
            state.eventDepth--;
            push({k: 'domEvent', t0, t1: wall(), id: data?.id ?? null, eventName: data?.eventName ?? null})
        }
    });

    wrap(Neo.grid?.ScrollManager?.prototype, 'onContainerScroll', 'Neo.grid.ScrollManager.prototype.onContainerScroll', original => function(data) {
        const t0 = wall();

        try {
            return original.apply(this, arguments)
        } finally {
            push({k: 'scrollMgr', t0, t1: wall(), target: data?.target?.id ?? null})
        }
    });

    wrap(grid?.scrollManager, 'syncGridBody', 'scrollManager.syncGridBody (instance, throttled)', original => function() {
        const inline = state.eventDepth > 0;

        // A request from outside a DOM event (a timer, a promise) has no event to blame: its caller is the answer
        push({k: 'syncReq', t: wall(), inline, ...(inline ? {} : {caller: new Error().stack.split('\n').slice(2, 7).map(line => line.trim().replace(/^at /, '').replace(/https?:\/\/[^/]+\/node_modules\/neo\.mjs\/src\//, ''))})});
        return original.apply(this, arguments)
    });

    wrap(Neo.grid?.View?.prototype, 'syncBodies', 'Neo.grid.View.prototype.syncBodies', original => function(scrollTop) {
        const record = {k: 'sync', id: this.id, t0: wall(), t1: null, tUpdate: null, via: state.eventDepth > 0 ? 'inline' : 'timer', top: scrollTop ?? null},
              outer  = state.syncing;

        state.syncing = record;

        try {
            return original.apply(this, arguments)
        } finally {
            state.syncing = outer;
            record.t1     = wall();
            push(record)
        }
    });

    wrap(Neo.grid?.View?.prototype, 'update', 'Neo.grid.View.prototype.update', original => function() {
        state.syncing && state.syncing.tUpdate === null && (state.syncing.tUpdate = wall());
        return original.apply(this, arguments)
    });

    // The window computation: what the seam is called differs per Engine revision, so every name that exists is wrapped
    for (const [owner, name, label] of [
        [Neo.grid?.Body?.prototype, 'createViewData',                 'Neo.grid.Body.prototype.createViewData'],
        [Neo.grid?.Body?.prototype, 'updateMountedAndVisibleRows',    'Neo.grid.Body.prototype.updateMountedAndVisibleRows'],
        [Neo.grid?.Body?.prototype, 'updateMountedAndVisibleColumns', 'Neo.grid.Body.prototype.updateMountedAndVisibleColumns'],
        [Neo.grid?.Body?.prototype, 'renderWindow',                   'Neo.grid.Body.prototype.renderWindow'],
        [Neo.grid?.View?.prototype, 'createViewData',                 'Neo.grid.View.prototype.createViewData'],
        [Neo.grid?.View?.prototype, 'renderBodies',                   'Neo.grid.View.prototype.renderBodies'],
        [Neo.grid?.View?.prototype, 'updateMountedAndVisibleRows',    'Neo.grid.View.prototype.updateMountedAndVisibleRows']
    ]) {
        wrap(owner, name, label, timed('win', {name: label.replace('Neo.grid.', '').replace('.prototype', '')}))
    }

    const abstract = Neo.component?.Abstract?.prototype;

    wrap(abstract, 'executeVdomUpdate', 'Neo.component.Abstract.prototype.executeVdomUpdate', original => async function() {
        const t0    = wall(),
              id    = this.id,
              depth = this.updateDepth,
              cn    = this.className;

        try {
            return await original.apply(this, arguments)
        } finally {
            push({k: 'exec', id, cn, depth, t0, t1: wall()})
        }
    });

    wrap(abstract, 'getVdomUpdatePayload', 'Neo.component.Abstract.prototype.getVdomUpdatePayload', timed('payload'));
    wrap(abstract, 'resolveVdomUpdate',    'Neo.component.Abstract.prototype.resolveVdomUpdate',    timed('resolve'));
    wrap(abstract, 'syncVnodeTree',        'Neo.component.Abstract.prototype.syncVnodeTree',        timed('syncVnode'));

    wrap(Neo.vdom?.Helper, 'updateBatch', 'Neo.vdom.Helper.updateBatch', original => function(data) {
        const record = {k: 'batch', seq: ++state.seq, t0: wall(), t1: null, roots: Object.keys(data?.updates ?? {}), deltas: null},
              out    = original.apply(this, arguments);

        const finish = result => {
            record.t1       = wall();
            record.deltas   = result?.deltas?.length ?? null;
            state.lastBatch = record;
            push(record);
            return result
        };

        // `useVdomWorker: false` diffs in this realm and answers synchronously; with a VDom worker the stub answers a promise
        return typeof out?.then === 'function' ? out.then(finish) : finish(out)
    });

    wrap(Neo.worker?.App, 'sendMessage', 'Neo.worker.App.sendMessage', original => function(dest, opts) {
        const t0      = wall(),
              message = original.apply(this, arguments);

        state.post && opts?.action === 'updateVdom' && (state.post.msgId = message?.id ?? null);
        push({k: 'send', t0, t1: wall(), dest, action: opts?.action ?? null, id: message?.id ?? null, replyId: opts?.replyId ?? null});
        return message
    });

    wrap(Neo, 'applyDeltas', 'Neo.applyDeltas', original => function(windowId, deltas) {
        const record = {k: 'post', t0: wall(), t1: null, tAck: null, msgId: null, batch: state.lastBatch?.seq ?? null, deltas: Array.isArray(deltas) ? deltas.length : 1};
        let out;

        state.post = record;

        try {
            out = original.apply(this, arguments)
        } finally {
            state.post = null;
            record.t1  = wall();
            push(record)
        }

        // The promise settles when main has applied the deltas and answered
        Promise.resolve(out).then(() => {record.tAck = wall()}, () => {record.tAck = wall()});
        return out
    });

    found.BroadcastChannel = typeof BroadcastChannel === 'function';

    if (found.BroadcastChannel) {
        const channel = new BroadcastChannel('neo-hop-trace-clock');

        channel.onmessage = ({data}) => {
            data?.k === 'ping' && channel.postMessage({k: 'pong', id: data.id, t0: data.t0, tw: wall()})
        };
        state.channel = channel
    }

    return {
        found,
        grid     : grid ? {id: grid.id, className: grid.className, viewId: grid.view?.id ?? null, scrollManagerId: grid.scrollManager?.id ?? null} : null,
        workerUrl: globalThis.location?.href ?? null
    }
};

/**
 * @summary Clears the App worker's buffer and starts recording.
 */
export const activateHopTraceInBrowser = () => {
    const state = globalThis.__hopTrace;

    state.records.length = 0;
    state.active         = true
};

/**
 * @summary Stops recording and hands the App worker's buffer over.
 * @returns {Object[]}
 */
export const drainHopTraceInBrowser = () => {
    const state = globalThis.__hopTrace;

    state.active = false;
    return state.records.splice(0)
};

/* ------------------------------------------------------------ node side: analysis ------------------------------------------------------------ */

const EPSILON = 0.002;

// Chromium coarsens performance.now() to 0.1 ms unless the page is cross-origin isolated: nothing below that is resolvable
const CLOCK_RESOLUTION_MS = 0.1;

/**
 * @summary Rounds to `digits` decimals and keeps a missing stamp missing.
 * @param {number|null|undefined} value
 * @param {number} [digits=2]
 * @returns {number|null}
 */
const round = (value, digits = 2) => value === null || value === undefined ? null : Math.round(value * 10 ** digits) / 10 ** digits;

/**
 * @summary Picks the clock offset of the lowest-round-trip sample; its uncertainty is half that round trip, never below the clock's resolution.
 * @param {{rtt: number, offset: number}[]} samples
 * @returns {{offsetMs: number, rttMs: number, uncertaintyMs: number, samples: number, medianOffsetMs: number}|null}
 */
export const estimateClockOffset = samples => {
    if (!samples?.length) return null;

    const best    = samples.reduce((low, sample) => sample.rtt < low.rtt ? sample : low),
          offsets = samples.map(sample => sample.offset).sort((a, b) => a - b);

    return {
        offsetMs      : round(best.offset, 4),
        rttMs         : round(best.rtt, 4),
        uncertaintyMs : round(Math.max(best.rtt / 2, CLOCK_RESOLUTION_MS), 4),
        samples       : samples.length,
        medianOffsetMs: round(offsets[Math.floor(offsets.length / 2)], 4)
    }
};

/**
 * @summary Index of the frame a stamp belongs to, or `null` after the last recorded frame.
 * A main-thread stamp inside a frame's callbacks (`at` .. `end`) belongs to that frame; every other stamp belongs to the first frame that starts after it.
 * @param {{at: number, end: number|null}[]} frames Sorted by `at`
 * @param {number} t
 * @param {boolean} [inMainRealm=true] False for another realm's stamp: it cannot be "inside" a main-thread callback
 * @returns {number|null}
 */
export const frameOf = (frames, t, inMainRealm = true) => {
    let low = 0, high = frames.length - 1, last = -1;

    while (low <= high) {
        const mid = (low + high) >> 1;

        if (frames[mid].at <= t) {
            last = mid;
            low  = mid + 1
        } else {
            high = mid - 1
        }
    }

    if (inMainRealm && last >= 0 && frames[last].end !== null && t <= frames[last].end + EPSILON) return last;

    return last + 1 < frames.length ? last + 1 : null
};

/**
 * @summary Names a frame relative to the frame the hop was issued in.
 * @param {number|null} relative
 * @returns {string}
 */
export const frameName = relative => relative === null || relative === undefined ? '?' : relative === 0 ? 'F' : relative > 0 ? `F+${relative}` : `F${relative}`;

/**
 * @summary Turns the raw records of one traced hop into ordered stages (the critical path to the apply of the grid view's own flight that made the hop land), flights, counts, frames and the frame-floor check.
 * The landing is the last apply before the landing check whose flight the grid view ran; another component's apply is never the landing.
 * `complete` is false, and `incomplete` says why, when there is no such landing or a stage has no observed end stamp. A stage without one is
 * `observed: false`, and the stage after it has no start: the missing interval is charged to neither.
 * @param {Object} options
 * @param {{name: string, axis: string, hops: Object[]}} options.scenario
 * @param {number} options.hopIndex
 * @param {{issuedAt: number[], checkedAt: number[], landedAt: number[], frames: Object[], records: Object[], probe: Object, hidden: boolean[]}} options.chain Main-thread side
 * @param {Object[]} options.appRecords App-worker side, in the worker's own clock
 * @param {{offsetMs: number, uncertaintyMs: number}|null} options.clock
 * @param {{viewId: string|null}|null} options.grid The grid the App-worker probes found (`seams.grid`): its view's id binds the landing to the scrolled grid
 * @param {number} options.settleMs
 * @returns {Object}
 */
export const buildHopTrace = ({scenario, hopIndex, chain, appRecords, clock, grid, settleMs}) => {
    const offset      = clock?.offsetMs ?? 0,
          uncertainty = clock?.uncertaintyMs ?? 0,
          issueAt     = chain.issuedAt[hopIndex],
          checkedAt   = chain.checkedAt[hopIndex],
          landedAt    = chain.landedAt[hopIndex],
          tailEnd     = landedAt + settleMs + 50,
          frames      = chain.frames;

    const shift = record => {
        const out = {...record};

        for (const key of ['t', 't0', 't1', 'tUpdate', 'tAck']) {
            typeof out[key] === 'number' && (out[key] -= offset)
        }

        return out
    };

    const stamp      = record => record.t ?? record.t0,
          main       = chain.records.filter(record => stamp(record) >= issueAt && stamp(record) <= tailEnd),
          app        = appRecords.map(shift).filter(record => stamp(record) >= issueAt - uncertainty && stamp(record) <= tailEnd),
          pick       = (list, kind) => list.filter(record => record.k === kind).sort((a, b) => stamp(a) - stamp(b)),
          rel        = t => typeof t === 'number' ? round(t - issueAt) : null,
          frameIssue = frameOf(frames, issueAt),
          relFrame   = (t, inMainRealm) => {
              const index = frameOf(frames, t, inMainRealm);

              return index === null || frameIssue === null ? null : index - frameIssue
          };

    /* ---- flights: every update batch the App worker posted, followed by message id to the apply that showed it on the main thread ---- */
    const links = pick(app, 'post').map(post => {
        const recv  = pick(main, 'recv').find(record => record.action === 'updateVdom' && record.id === post.msgId),
              batch = pick(app, 'batch').find(record => record.seq === post.batch);

        return {
            post, recv, batch,
            applied: recv && pick(main, 'apply').find(record => record.replyId === recv.id),
            exec   : batch && pick(app, 'exec').filter(record => record.t0 <= batch.t0 + EPSILON && batch.roots.includes(record.id)).at(-1)
        }
    });

    /* ---- the critical path: walk back from the apply of the grid view's own flight that made the hop land ---- */
    // A flight the grid view did not run is never the landing, however late it applies; with none left the hop has no landing
    const {applied: landing, recv, post, batch, exec} = links
        .filter(link => grid?.viewId && link.exec?.id === grid.viewId && link.applied?.t1 <= landedAt + EPSILON)
        .sort((a, b) => a.applied.t0 - b.applied.t0)
        .at(-1) ?? {};

    const render  = landing && pick(main, 'render').find(record => record.t0 <= landing.t0 + EPSILON && landing.t1 <= record.t1 + EPSILON),
          rafReq  = recv && render && pick(main, 'rafReq').find(record => record.t >= recv.t - EPSILON && record.t <= render.t0),
          payload = exec && pick(app, 'payload').find(record => record.id === exec.id && record.t0 >= exec.t0 - EPSILON && record.t1 <= batch.t0 + EPSILON),
          sync    = exec && pick(app, 'sync').filter(record => record.id === exec.id && record.tUpdate !== null && record.tUpdate <= exec.t0 + EPSILON).at(-1);

    let domEvent, firstSync;

    if (sync) {
        if (sync.via === 'inline') {
            domEvent = pick(app, 'domEvent').find(record => record.eventName === 'scroll' && record.t0 <= sync.t0 + EPSILON && sync.t1 <= record.t1 + EPSILON)
        } else {
            // A throttled sync runs from a timer: the request that armed it came from the inline sync before it
            firstSync = pick(app, 'sync').filter(record => record.id === sync.id && record.via === 'inline' && record.t1 <= sync.t0).at(-1);
            domEvent  = firstSync && pick(app, 'domEvent').find(record => record.eventName === 'scroll' && record.t0 <= firstSync.t0 + EPSILON && firstSync.t1 <= record.t1 + EPSILON)
        }
    }

    const send   = domEvent && pick(main, 'send').find(record => record.id === domEvent.id),
          toApp  = send && pick(main, 'toApp').find(record => record.t0 <= send.t0 + EPSILON && send.t1 <= record.t1 + EPSILON),
          scroll = send && pick(main, 'scroll').filter(record => record.t <= (toApp ?? send).t0 + EPSILON).at(-1);

    // The follow-up update of a View that was busy starts only once the prior flight's acknowledgement is handled
    const deferred = Boolean(sync && exec && exec.t0 - sync.tUpdate > 0.25),
          blocker  = deferred ? pick(app, 'exec').filter(record => record.id === exec.id && record !== exec && record.t0 < sync.tUpdate).at(-1) : null,
          windowSeams = {};

    if (sync) {
        for (const record of pick(app, 'win').filter(item => item.t0 >= sync.t0 - EPSILON && item.t1 <= sync.t1 + EPSILON)) {
            const entry = windowSeams[record.name] ??= {calls: 0, ms: 0};

            entry.calls++;
            entry.ms = round(entry.ms + record.t1 - record.t0, 3)
        }
    }

    // [stage, lane, kind, the realm its end stamp was taken in, end stamp, detail]: the chain's markers are consecutive stamps of one causal path
    const markers = [
        ['scrollEvent',      'main',    'wait',    'main', scroll?.t],
        ['mainHandle',       'main',    'work',    'main', toApp?.t0],
        ['postToApp',        'main',    'work',    'main', send?.t1],
        ['toApp',            'transit', 'transit', 'app',  domEvent?.t0],
        ['appDispatch',      'app',     'work',    'app',  (firstSync ?? sync)?.t0],
        ...(firstSync ? [['inlineSync', 'app', 'work', 'app', firstSync.t1], ['throttleWait', 'app', 'wait', 'app', sync.t0]] : []),
        ['windowCompute',    'app',     'work',    'app',  deferred ? sync?.tUpdate : exec?.t0, {seams: windowSeams}],
        ...(deferred ? [['deferredBehindFlight', 'app', 'wait', 'app', exec.t0, {blockerExecStart: rel(blocker?.t0), blockerEnded: rel(blocker?.t1)}]] : []),
        ['collectionYield',  'app',     'wait',    'app',  payload?.t0],
        ['collect',          'app',     'work',    'app',  batch?.t0],
        ['diff',             'app',     'work',    'app',  batch?.t1, {roots: batch?.roots, deltas: batch?.deltas}],
        ['postToMain',       'app',     'work',    'app',  post?.t1],
        ['toMain',           'transit', 'transit', 'main', recv?.t],
        ['rafWait',          'main',    'wait',    'main', render?.t0, {viaRaf: render?.viaRaf, rafRequested: rel(rafReq?.t), hidden: rafReq?.hidden}],
        ['apply',            'main',    'work',    'main', landing?.t1, {deltas: landing?.deltas}],
        ['observerWait',     'main',    'wait',    'main', checkedAt],
        ['landingCheck',     'main',    'harness', 'main', landedAt]
    ];

    // A stage without an end stamp is unobserved, and the stage after it has no start: nothing charges the stamps in between to a stage that did not take them
    const stages = [];
    let previous = issueAt;

    for (const [key, lane, kind, endsIn, end, detail] of markers) {
        const observed = typeof end === 'number';

        stages.push({
            key, lane, kind, observed,
            start     : rel(previous),
            end       : rel(end),
            durationMs: observed && previous !== null ? round(end - previous) : null,
            frame     : observed ? relFrame(end, endsIn === 'main') : null,
            ...(detail && observed ? {detail} : {})
        });
        previous = observed ? end : null
    }

    // Without a landing every stage derived from it is unobserved, so that one reason says it all
    const incomplete = landing
        ? stages.filter(stage => !stage.observed).map(stage => `stage "${stage.key}" has no end stamp: its probe saw nothing to link`)
        : [`no correlated grid landing: no apply of a flight run by the grid view (${grid?.viewId ?? 'id unknown'}) ended before the landing check`];

    const flights = links.map((link, number) => ({
        number      : number + 1,
        msgId       : link.post.msgId,
        component   : link.exec?.cn ?? null,
        componentId : link.exec?.id ?? link.batch?.roots?.[0] ?? null,
        deltas      : link.post.deltas,
        execStart   : rel(link.exec?.t0),
        posted      : rel(link.post.t1),
        reachedMain : rel(link.recv?.t),
        applied     : rel(link.applied?.t1),
        appliedFrame: link.applied ? relFrame(link.applied.t0, true) : null,
        acknowledged: rel(link.post.tAck),
        phase       : link.applied && link.applied.t1 <= landedAt + EPSILON ? 'hop' : 'after landing',
        landing     : Boolean(landing) && link.applied === landing
    }));

    /* ---- the frame floor: the scroll event opens frame S, and a reply cannot apply before S + 1 ---- */
    const scrollFrameIndex = scroll ? frameOf(frames, scroll.t, true) : null,
          floorFrameIndex  = scrollFrameIndex === null ? null : scrollFrameIndex + 1,
          floorFrame       = floorFrameIndex === null ? null : frames[floorFrameIndex],
          appliedIndex     = landing ? frameOf(frames, landing.t0, true) : null,
          relIndex         = index => index === null || frameIssue === null ? null : index - frameIssue;

    const frameFloor = {
        issueFrame            : 'F',
        scrollEventFrame      : frameName(relIndex(scrollFrameIndex)),
        earliestApplyFrame    : frameName(relIndex(floorFrameIndex)),
        appliedFrame          : frameName(relIndex(appliedIndex)),
        replyReachedMain      : rel(recv?.t),
        earliestRafStarts     : floorFrame ? rel(floorFrame.at) : null,
        // positive: the reply was queued this long before the earliest possible rAF; negative: it missed that rAF by this much
        replyMarginMs         : floorFrame && recv ? round(floorFrame.at - recv.t) : null,
        replyBeforeEarliestRaf: floorFrame && recv ? recv.t < floorFrame.at : null,
        appliedInEarliestFrame: appliedIndex !== null && floorFrameIndex !== null ? appliedIndex === floorFrameIndex : null
    };

    /* ---- counts: the hop proper (issue to landing) and what still happens after it ---- */
    const countBy = (list, key) => list.reduce((map, record) => {
        const name = record[key] ?? 'unknown';

        map[name] = (map[name] ?? 0) + 1;
        return map
    }, {});

    const countsOf = (mainList, appList) => {
        const syncs = pick(appList, 'sync');

        return {
            scrollEvents            : pick(mainList, 'scroll').length,
            scrollTargets           : countBy(pick(mainList, 'scroll'), 'tid'),
            appScrollEvents         : pick(appList, 'domEvent').filter(record => record.eventName === 'scroll').length,
            syncGridBodyRequests    : pick(appList, 'syncReq').length,
            syncBodiesCalls         : syncs.length,
            syncBodiesInline        : syncs.filter(record => record.via === 'inline').length,
            syncBodiesTimer         : syncs.filter(record => record.via === 'timer').length,
            syncBodiesWithUpdate    : syncs.filter(record => record.tUpdate !== null).length,
            flights                 : pick(appList, 'post').length,
            executeVdomUpdate       : pick(appList, 'exec').length,
            executeVdomUpdateByClass: countBy(pick(appList, 'exec'), 'cn'),
            deltaApplies            : pick(mainList, 'apply').length,
            messagesToApp           : countBy(pick(mainList, 'send'), 'action'),
            messagesToMain          : countBy(pick(appList, 'send'), 'action')
        }
    };

    const inHop = record => stamp(record) <= landedAt + EPSILON;

    /* ---- the frames around the hop ---- */
    const windowFrames = frames
        .map((frame, index) => ({frame, index}))
        .filter(({frame}) => frame.at >= issueAt - 40 && frame.at <= tailEnd)
        .map(({frame, index}) => ({frame: frameName(relIndex(index)), at: rel(frame.at), end: rel(frame.end)}));

    const intervals = frames.slice(1).map((frame, index) => frame.at - frames[index].at).filter((gap, index) => frames[index].at >= issueAt - 100 && frames[index + 1].at <= tailEnd),
          sorted    = [...intervals].sort((a, b) => a - b);

    const relativize = list => list.map(record => {
        const out = {...record};

        for (const key of ['t', 't0', 't1', 'tUpdate', 'tAck', 'born']) {
            typeof out[key] === 'number' && (out[key] = rel(out[key]))
        }

        return out
    }).sort((a, b) => stamp(a) - stamp(b));

    return {
        scenario      : scenario.name,
        axis          : scenario.axis,
        hop           : {number: hopIndex + 1, index: hopIndex, of: scenario.hops.length, target: scenario.hops[hopIndex], from: scenario.hops[hopIndex - 1] ?? null},
        issuedAt      : round(issueAt, 3),
        hopTvsMs      : round(landedAt - issueAt),
        hopFrames     : appliedIndex !== null && frameIssue !== null ? appliedIndex - frameIssue : null,
        chainTvsMs    : chain.probe?.tvsMs ?? null,
        documentHidden: chain.hidden,
        complete      : incomplete.length === 0,
        incomplete,
        rafIntervalMs : {mean: round(intervals.reduce((sum, gap) => sum + gap, 0) / (intervals.length || 1)), median: round(sorted[Math.floor(sorted.length / 2)]), min: round(sorted[0]), max: round(sorted.at(-1)), frames: intervals.length},
        stages,
        frameFloor,
        flights,
        counts        : countsOf(main.filter(inHop), app.filter(inHop)),
        afterLanding  : countsOf(main.filter(record => !inHop(record)), app.filter(record => !inHop(record))),
        frames        : windowFrames,
        raw           : {main: relativize(main), app: relativize(app)}
    };
};

/**
 * @summary Formats one traced hop as a text table for the console.
 * @param {Object} trace A {@link buildHopTrace} result
 * @returns {string}
 */
export const formatHopTable = trace => {
    const pad   = (value, width) => String(value ?? '').padEnd(width),
          padL  = (value, width) => String(value ?? '').padStart(width),
          lines = [],
          name  = hop => !hop ? 'origin' : trace.axis === 'vertical' ? `row ${hop.rowId}` : trace.axis === 'horizontal' ? `col ${hop.colNum}` : `row ${hop.rowId}/col ${hop.colNum}`;

    lines.push(`${trace.scenario}  hop ${trace.hop.number}/${trace.hop.of}  ${name(trace.hop.from)} -> ${name(trace.hop.target)}  issue->landed ${trace.hopTvsMs} ms, applied in ${frameName(trace.hopFrames)}  (rAF median ${trace.rafIntervalMs.median} ms)`);
    lines.push(`  ${pad('stage', 22)}${pad('lane', 9)}${pad('kind', 9)}${padL('start', 8)}${padL('end', 8)}${padL('ms', 8)}  frame`);

    for (const stage of trace.stages) {
        lines.push(`  ${pad(stage.key, 22)}${pad(stage.lane, 9)}${pad(stage.kind, 9)}${padL(stage.start ?? '-', 8)}${padL(stage.end ?? '-', 8)}${padL(stage.durationMs ?? '-', 8)}  ${stage.observed ? frameName(stage.frame) : 'unobserved'}`)
    }

    const floor = trace.frameFloor;

    lines.push(`  frame floor: scroll event ${floor.scrollEventFrame}, earliest apply ${floor.earliestApplyFrame}, applied ${floor.appliedFrame}; reply reached main ${floor.replyBeforeEarliestRaf === null ? '?' : floor.replyBeforeEarliestRaf ? 'BEFORE' : 'AFTER'} the earliest rAF (margin ${floor.replyMarginMs} ms)`);

    const {counts} = trace;

    lines.push(`  counts (issue->landed): scroll events ${counts.scrollEvents}, syncGridBody ${counts.syncGridBodyRequests}, syncBodies ${counts.syncBodiesCalls} (inline ${counts.syncBodiesInline}, timer ${counts.syncBodiesTimer}, with update ${counts.syncBodiesWithUpdate}), flights ${counts.flights}, applies ${counts.deltaApplies}; after landing: syncBodies ${trace.afterLanding.syncBodiesCalls}, flights ${trace.afterLanding.flights}`);

    for (const flight of trace.flights) {
        lines.push(`  flight ${flight.number} [${flight.phase}${flight.landing ? ', landing' : ''}]: ${flight.deltas} deltas, exec +${flight.execStart}, posted +${flight.posted}, applied +${flight.applied} (${frameName(flight.appliedFrame)}), acknowledged +${flight.acknowledged}`)
    }

    for (const reason of trace.incomplete) {
        lines.push(`  INCOMPLETE: ${reason}`)
    }

    return lines.join('\n')
};
