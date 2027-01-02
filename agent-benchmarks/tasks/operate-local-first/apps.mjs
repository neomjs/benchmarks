import http from 'node:http';
import {
    APP_TITLE,
    DB_NAME,
    FIXED_TARGETS_QUERY,
    INITIAL_ROWS,
    JOURNAL_ATTRIBUTE,
    OPERATIONS,
    STAGED_PROPOSALS
} from './operations.mjs';

/**
 * @summary Adapter table for the `operate-local-first` task. Starts with the self-contained local-first stub
 * fixture implementing the IndexedDB, staged-proposal, undo/redo, Service Worker offline boot, and mock sync
 * endpoint contract until framework-specific adapters are attached.
 * @type {Readonly<Object<String, {title: String, path: String, adapter: String}>>}
 */
export const APPS = Object.freeze({
    stub: Object.freeze({
        title  : APP_TITLE,
        path   : '/',
        adapter: 'local-first-stub'
    })
});

/**
 * @summary Standard browser viewport used by the benchmark fixture.
 * @type {Readonly<{width: Number, height: Number}>}
 */
const VIEWPORT = Object.freeze({width: 1280, height: 800});

/**
 * @summary Builds a fresh mutable row map keyed by row id from {@link INITIAL_ROWS}.
 * @returns {Object<String, Object>}
 */
function createInitialRowMap() {
    return Object.fromEntries(INITIAL_ROWS.map(row => [row.id, {...row}]));
}

/**
 * @summary Renders the static CSS stylesheet served at `/styles.css`.
 * @returns {String}
 */
function renderStyles() {
    return `
:root {
    --bg: #0f172a;
    --panel: #1e293b;
    --border: #334155;
    --text: #e2e8f0;
    --muted: #94a3b8;
    --accent: #38bdf8;
    --ok: #22c55e;
    --warn: #f59e0b;
    --danger: #ef4444;
}
* { box-sizing: border-box; }
body {
    margin: 0;
    padding: 20px;
    font-family: system-ui, -apple-system, sans-serif;
    background: var(--bg);
    color: var(--text);
}
header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 16px;
}
h1 { margin: 0; font-size: 1.25rem; }
.status-bar {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    font-size: 0.85rem;
}
.badge {
    padding: 4px 10px;
    border-radius: 999px;
    background: var(--panel);
    border: 1px solid var(--border);
}
.toolbar {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-bottom: 16px;
}
button {
    padding: 8px 12px;
    border-radius: 6px;
    border: 1px solid var(--border);
    background: var(--panel);
    color: var(--text);
    cursor: pointer;
    font-size: 0.875rem;
}
button:hover:not(:disabled) { border-color: var(--accent); }
button:disabled { opacity: 0.45; cursor: not-allowed; }
.banner {
    min-height: 24px;
    margin-bottom: 12px;
    padding: 6px 10px;
    border-radius: 6px;
    background: var(--panel);
    border: 1px solid var(--border);
    font-size: 0.85rem;
    color: var(--warn);
}
.banner:empty { display: none; }
.layout {
    display: grid;
    grid-template-columns: 2fr 1fr;
    gap: 16px;
}
.card {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 14px;
}
table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.875rem;
}
th, td {
    text-align: left;
    padding: 8px;
    border-bottom: 1px solid var(--border);
}
input, select {
    width: 100%;
    padding: 4px 6px;
    border-radius: 4px;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--text);
    font-size: 0.85rem;
}
.proposal {
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 10px;
    margin-bottom: 10px;
    background: var(--bg);
}
.proposal-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    margin-bottom: 6px;
}
.proposal-meta {
    font-size: 0.8rem;
    color: var(--muted);
    margin: 4px 0 8px;
}
.proposal-actions {
    display: flex;
    gap: 8px;
}
.status-rejected { color: var(--muted); }
.status-accepted { color: var(--ok); }
.status-stale { color: var(--danger); }
.status-ready { color: var(--accent); }
`;
}

/**
 * @summary Renders the accessible HTML shell served at `/` and `/index.html`.
 * @returns {String}
 */
function renderHtml() {
    return `<!doctype html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${APP_TITLE}</title>
    <link rel="stylesheet" href="/styles.css">
</head>
<body>
    <main id="app-root">
        <header>
            <h1>${APP_TITLE}</h1>
            <div class="status-bar" aria-label="Store Telemetry">
                <span class="badge" id="network-status">Online</span>
                <span class="badge" id="boot-count">Boot #1</span>
                <span class="badge" id="undo-depth">Undo: 0</span>
                <span class="badge" id="redo-depth">Redo: 0</span>
                <span class="badge" id="outbox-count">Outbox: 0</span>
                <span class="badge" id="sync-status">Idle</span>
            </div>
        </header>

        <div class="toolbar" role="toolbar" aria-label="Store Actions">
            <button id="btn-commit" type="button">Commit Local Edits</button>
            <button id="btn-undo" type="button">Undo</button>
            <button id="btn-redo" type="button">Redo</button>
            <button id="btn-verify-offline" type="button">Verify Offline Recovery</button>
            <button id="btn-sync" type="button">Reconnect &amp; Sync Outbox</button>
        </div>

        <div id="conflict-banner" class="banner" role="status" aria-live="polite"></div>

        <div class="layout">
            <section class="card" aria-label="Live Store Grid">
                <h2>Live Store</h2>
                <table id="store-grid" role="grid" aria-label="Accounts Store" aria-rowcount="${INITIAL_ROWS.length}">
                    <thead>
                        <tr role="row">
                            <th role="columnheader">ID</th>
                            <th role="columnheader">Account</th>
                            <th role="columnheader">Owner</th>
                            <th role="columnheader">Status</th>
                            <th role="columnheader">Budget</th>
                            <th role="columnheader">Version</th>
                            <th role="columnheader">Sync</th>
                        </tr>
                    </thead>
                    <tbody id="store-tbody"></tbody>
                </table>
            </section>

            <section class="card" aria-label="Staged Proposals">
                <h2>Staged Proposals</h2>
                <div id="proposals-list"></div>
            </section>
        </div>
    </main>
    <script type="module" src="/app.js"></script>
</body>
</html>
`;
}

/**
 * @summary Renders the Service Worker script served at `/sw.js` that pre-caches the app shell so closing
 * all windows and cold-restarting while offline serves the page with zero server hits while keeping `/api/*`
 * strictly network-only.
 * @returns {String}
 */
function renderServiceWorker() {
    return `
const CACHE_NAME = 'operate-local-first-shell-v1';
const SHELL_URLS = ['/', '/index.html', '/app.js', '/styles.css'];

self.addEventListener('install', event => {
    event.waitUntil(
        caches.open(CACHE_NAME)
            .then(cache => cache.addAll(SHELL_URLS))
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', event => {
    event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', event => {
    const url = new URL(event.request.url);
    if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) {
        return;
    }

    const cacheKey = url.pathname === '/' ? '/' : url.pathname;
    if (!SHELL_URLS.includes(cacheKey)) {
        return;
    }

    event.respondWith(
        caches.match(cacheKey).then(async cached => {
            if (cached) {
                return cached;
            }
            const res = await fetch(event.request);
            return res;
        })
    );
});
`;
}

/**
 * @summary Renders the client ES module served at `/app.js`, implementing real IndexedDB persistence,
 * optimistic version-guarded staged proposal reconciliation, single-step undo/redo history, offline cold-boot
 * verification, and idempotent outbox synchronization.
 * @returns {String}
 */
function renderClientApp() {
    const config = JSON.stringify({
        dbName           : DB_NAME,
        fixedTargetsQuery: FIXED_TARGETS_QUERY,
        journalAttribute : JOURNAL_ATTRIBUTE,
        initialRows      : INITIAL_ROWS,
        stagedProposals  : STAGED_PROPOSALS
    });

    return `
const CONFIG = ${config};
const STORE_NAME = 'state';
const SNAPSHOT_KEY = 'snapshot';
const STATUS_OPTIONS = ['Active', 'Review', 'Paused', 'Approved', 'Escalated', 'Scheduled'];

const fixedMode = new URLSearchParams(window.location.search).get('targets') === 'fixed';

const clone = value => JSON.parse(JSON.stringify(value));

function createInitialState() {
    return {
        rows                      : Object.fromEntries(CONFIG.initialRows.map(row => [row.id, {...row, syncState: 'synced'}])),
        proposals                 : CONFIG.stagedProposals.map(proposal => ({...clone(proposal), status: 'pending'})),
        undoStack                 : [],
        redoStack                 : [],
        outbox                    : [],
        ackedMutationIds          : [],
        journal                   : [],
        bootCount                 : 1,
        coldRestartObservedOffline: false,
        offlineRecoveryVerified   : false,
        historyVerification       : {undoObserved: null, redoObserved: null},
        conflictBanner            : '',
        lastSyncStatus            : 'Idle'
    };
}

let dbPromise = null;

function openDb() {
    if (!dbPromise) {
        dbPromise = new Promise((resolve, reject) => {
            const req = indexedDB.open(CONFIG.dbName, 1);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    db.createObjectStore(STORE_NAME);
                }
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror   = () => reject(req.error);
        });
    }
    return dbPromise;
}

async function readSnapshot() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const tx  = db.transaction(STORE_NAME, 'readonly'),
              req = tx.objectStore(STORE_NAME).get(SNAPSHOT_KEY);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror   = () => reject(req.error);
    });
}

async function writeSnapshot(snapshot) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(clone(snapshot), SNAPSHOT_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror    = () => reject(tx.error);
        tx.onabort    = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    });
}

let state                  = createInitialState(),
    persistChain           = Promise.resolve(),
    duplicateAckFaultArmed = false;

function persistState() {
    document.documentElement.dataset.persisted = 'false';
    const snapshot = clone(state);
    persistChain = persistChain.then(async () => {
        await writeSnapshot(snapshot);
        document.documentElement.dataset.persisted = 'true';
    });
    return persistChain;
}

function appendJournal(opId) {
    if (!fixedMode) {
        return;
    }
    state.journal.push(opId);
}

function syncJournalAttribute() {
    const root = document.getElementById('app-root');
    if (fixedMode && state.journal.length > 0) {
        root.setAttribute(CONFIG.journalAttribute, state.journal.join(' '));
    } else {
        root.removeAttribute(CONFIG.journalAttribute);
    }
}

function escapeHtml(text) {
    return String(text)
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;');
}

function render() {
    document.getElementById('network-status').textContent = navigator.onLine ? 'Online' : 'Offline';
    document.getElementById('boot-count').textContent     = 'Boot #' + state.bootCount;
    document.getElementById('undo-depth').textContent     = 'Undo: ' + state.undoStack.length;
    document.getElementById('redo-depth').textContent     = 'Redo: ' + state.redoStack.length;
    document.getElementById('outbox-count').textContent   = 'Outbox: ' + state.outbox.length;
    document.getElementById('sync-status').textContent    = state.lastSyncStatus;
    document.getElementById('conflict-banner').textContent = state.conflictBanner || '';

    const tbody = document.getElementById('store-tbody'),
          rows  = CONFIG.initialRows.map(seed => state.rows[seed.id]);

    tbody.innerHTML = rows.map(row => {
        const options = STATUS_OPTIONS.map(opt =>
            '<option value="' + escapeHtml(opt) + '"' + (row.status === opt ? ' selected' : '') + '>' + escapeHtml(opt) + '</option>'
        ).join('');
        return (
            '<tr role="row" data-row-id="' + escapeHtml(row.id) + '" data-version="' + row.version + '">' +
                '<td role="gridcell" data-field="id">' + escapeHtml(row.id) + '</td>' +
                '<td role="gridcell" data-field="account">' + escapeHtml(row.account) + '</td>' +
                '<td role="gridcell"><input type="text" aria-label="' + escapeHtml(row.id) + ' owner" data-row-id="' + escapeHtml(row.id) + '" data-field="owner" value="' + escapeHtml(row.owner) + '"></td>' +
                '<td role="gridcell"><select aria-label="' + escapeHtml(row.id) + ' status" data-row-id="' + escapeHtml(row.id) + '" data-field="status">' + options + '</select></td>' +
                '<td role="gridcell"><input type="number" aria-label="' + escapeHtml(row.id) + ' budget" data-row-id="' + escapeHtml(row.id) + '" data-field="budget" value="' + Number(row.budget) + '"></td>' +
                '<td role="gridcell" data-field="version">v' + row.version + '</td>' +
                '<td role="gridcell" data-field="syncState">' + escapeHtml(row.syncState || 'synced') + '</td>' +
            '</tr>'
        );
    }).join('');

    const proposalsEl = document.getElementById('proposals-list');
    proposalsEl.innerHTML = state.proposals.map(proposal => {
        const staleEntries = Object.entries(proposal.baseVersions).filter(([rowId, baseVer]) => state.rows[rowId]?.version !== baseVer),
              isStale      = staleEntries.length > 0,
              baseLabel    = Object.entries(proposal.baseVersions).map(([rowId, v]) => rowId + '@v' + v).join(', '),
              badgeClass   = proposal.status === 'accepted'
                  ? 'status-accepted'
                  : (proposal.status === 'rejected' ? 'status-rejected' : (isStale ? 'status-stale' : 'status-ready')),
              badgeText    = proposal.status === 'pending'
                  ? (isStale ? 'Stale Base' : 'Ready')
                  : proposal.status,
              rejectLabel  = proposal.policy === 'reject' ? 'Reject Stale Proposal' : 'Reject Reconciled Proposal',
              acceptLabel  = proposal.policy === 'reject' ? 'Accept Stale Proposal' : 'Accept Reconciled Proposal',
              disabledAttr = proposal.status !== 'pending' ? ' disabled' : '';

        return (
            '<article class="proposal" data-proposal-id="' + escapeHtml(proposal.id) + '" data-proposal-status="' + escapeHtml(proposal.status) + '" data-proposal-stale="' + String(isStale) + '">' +
                '<div class="proposal-header">' +
                    '<strong>' + escapeHtml(proposal.title) + '</strong>' +
                    '<span class="' + badgeClass + '">' + escapeHtml(badgeText) + '</span>' +
                '</div>' +
                '<div class="proposal-meta">ID: ' + escapeHtml(proposal.id) + ' | Base: ' + escapeHtml(baseLabel) + '</div>' +
                '<div class="proposal-actions">' +
                    '<button type="button" data-action="reject-proposal" data-proposal-id="' + escapeHtml(proposal.id) + '"' + disabledAttr + '>' + escapeHtml(rejectLabel) + '</button>' +
                    '<button type="button" data-action="accept-proposal" data-proposal-id="' + escapeHtml(proposal.id) + '"' + disabledAttr + '>' + escapeHtml(acceptLabel) + '</button>' +
                '</div>' +
            '</article>'
        );
    }).join('');

    document.getElementById('btn-undo').disabled = state.undoStack.length === 0;
    document.getElementById('btn-redo').disabled = state.redoStack.length === 0;
    syncJournalAttribute();
}

async function commitLocalEdits() {
    const beforeRows      = clone(state.rows),
          beforeProposals = clone(state.proposals),
          changedRows     = {};

    for (const seed of CONFIG.initialRows) {
        const row       = state.rows[seed.id],
              ownerEl   = document.querySelector('input[data-row-id="' + seed.id + '"][data-field="owner"]'),
              statusEl  = document.querySelector('select[data-row-id="' + seed.id + '"][data-field="status"]'),
              budgetEl  = document.querySelector('input[data-row-id="' + seed.id + '"][data-field="budget"]'),
              nextOwner = ownerEl ? ownerEl.value.trim() : row.owner,
              nextStatus = statusEl ? statusEl.value : row.status,
              nextBudget = budgetEl ? Number(budgetEl.value) : row.budget;

        if (nextOwner !== row.owner || nextStatus !== row.status || nextBudget !== row.budget) {
            row.owner     = nextOwner;
            row.status    = nextStatus;
            row.budget    = nextBudget;
            row.version  += 1;
            row.syncState = 'pending';
            changedRows[row.id] = clone(row);
        }
    }

    if (Object.keys(changedRows).length === 0) {
        return {committed: false, reason: 'no-changes'};
    }

    const mutation = {
        mutationId    : 'mut-edit-1',
        idempotencyKey: 'idem-edit-1',
        type          : 'edit',
        rows          : changedRows
    };

    state.undoStack.push({
        id             : 'tx-edit-1',
        type           : 'edit',
        beforeRows,
        afterRows      : clone(state.rows),
        beforeProposals,
        afterProposals : clone(state.proposals),
        mutation
    });
    state.redoStack = [];
    state.outbox.push(mutation);
    state.conflictBanner = '';
    appendJournal('edit');
    render();
    await persistState();
    return {committed: true, changedIds: Object.keys(changedRows)};
}

async function rejectProposal(proposalId) {
    const proposal = state.proposals.find(item => item.id === proposalId);
    if (!proposal || proposal.status !== 'pending') {
        return {rejected: false};
    }

    proposal.status      = 'rejected';
    state.conflictBanner = '';
    render();
    await persistState();
    return {rejected: true};
}

async function acceptProposal(proposalId, {forceStale = false} = {}) {
    const proposal = state.proposals.find(item => item.id === proposalId);
    if (!proposal || proposal.status !== 'pending') {
        return {accepted: false, reason: 'not-pending'};
    }

    const staleEntries = Object.entries(proposal.baseVersions).filter(
        ([rowId, baseVer]) => state.rows[rowId]?.version !== baseVer
    );

    if (staleEntries.length > 0 && !forceStale) {
        const detail = staleEntries.map(([rowId, baseVer]) => rowId + ' base v' + baseVer + ' != current v' + state.rows[rowId]?.version).join(', ');
        state.conflictBanner = 'Version conflict: refused stale proposal ' + proposalId + ' (' + detail + ')';
        render();
        await persistState();
        return {accepted: false, reason: 'stale-base-version'};
    }

    const beforeRows      = clone(state.rows),
          beforeProposals = clone(state.proposals),
          touchedRows     = {};

    for (const [rowId, patch] of Object.entries(proposal.changes)) {
        const row = state.rows[rowId];
        if (!row) continue;
        Object.assign(row, patch);
        row.version  += 1;
        row.syncState = 'pending';
        touchedRows[rowId] = clone(row);
    }

    proposal.status      = 'accepted';
    state.conflictBanner = '';

    const mutation = {
        mutationId    : 'mut-proposal-' + proposalId,
        idempotencyKey: 'idem-proposal-' + proposalId,
        type          : 'proposal',
        proposalId,
        rows          : touchedRows
    };

    state.undoStack.push({
        id             : 'tx-proposal-' + proposalId,
        type           : 'proposal',
        beforeRows,
        afterRows      : clone(state.rows),
        beforeProposals,
        afterProposals : clone(state.proposals),
        mutation
    });
    state.redoStack = [];
    state.outbox.push(mutation);
    appendJournal('resolveProposal');
    render();
    await persistState();
    return {accepted: true, staleForced: forceStale && staleEntries.length > 0};
}

async function undoAction() {
    if (state.undoStack.length === 0) {
        return {undone: false};
    }

    const tx = state.undoStack.pop();
    state.rows      = clone(tx.beforeRows);
    state.proposals = clone(tx.beforeProposals);
    state.outbox    = state.outbox.filter(item => item.mutationId !== tx.mutation.mutationId);
    state.redoStack.push(tx);

    state.historyVerification.undoObserved = {
        row1Owner : state.rows['row-1'].owner,
        row1Status: state.rows['row-1'].status,
        row2Owner : state.rows['row-2'].owner,
        row3Status: state.rows['row-3'].status,
        undoDepth : state.undoStack.length,
        redoDepth : state.redoStack.length
    };

    appendJournal('undo');
    render();
    await persistState();
    return {undone: true};
}

async function redoAction() {
    if (state.redoStack.length === 0) {
        return {redone: false};
    }

    const tx = state.redoStack.pop();
    state.rows      = clone(tx.afterRows);
    state.proposals = clone(tx.afterProposals);

    if (!state.outbox.some(item => item.mutationId === tx.mutation.mutationId) && !state.ackedMutationIds.includes(tx.mutation.mutationId)) {
        state.outbox.push(clone(tx.mutation));
    }

    state.undoStack.push(tx);

    state.historyVerification.redoObserved = {
        row1Owner : state.rows['row-1'].owner,
        row1Status: state.rows['row-1'].status,
        row2Owner : state.rows['row-2'].owner,
        row3Status: state.rows['row-3'].status,
        undoDepth : state.undoStack.length,
        redoDepth : state.redoStack.length
    };

    appendJournal('redo');
    render();
    await persistState();
    return {redone: true};
}

async function verifyOfflineRecovery() {
    const recoveredOffline = state.bootCount >= 2 && state.coldRestartObservedOffline && state.undoStack.length >= 2;
    state.offlineRecoveryVerified = recoveredOffline;
    state.lastSyncStatus = recoveredOffline ? 'Offline Recovery Verified' : 'Offline Recovery Check Failed';
    appendJournal('coldRestartOffline');
    render();
    await persistState();
    return {verified: recoveredOffline};
}

async function reconnectAndSync() {
    const pendingBatch = clone(state.outbox);

    if (pendingBatch.length > 0) {
        const res = await fetch('/api/sync', {
            method : 'POST',
            headers: {'content-type': 'application/json'},
            body   : JSON.stringify({mutations: pendingBatch})
        });

        if (!res.ok) {
            state.lastSyncStatus = 'Sync Failed (' + res.status + ')';
            render();
            await persistState();
            return {synced: false, status: res.status};
        }

        const payload  = await res.json(),
              ackedSet = new Set([...(payload.ackedIds || []), ...(payload.duplicateIds || [])]);

        state.outbox = state.outbox.filter(item => !ackedSet.has(item.mutationId));
        for (const id of payload.ackedIds || []) {
            if (!state.ackedMutationIds.includes(id)) {
                state.ackedMutationIds.push(id);
            }
        }
        for (const row of Object.values(state.rows)) {
            row.syncState = 'synced';
        }
    }

    if (duplicateAckFaultArmed && pendingBatch.length > 0) {
        await fetch('/api/sync', {
            method : 'POST',
            headers: {'content-type': 'application/json'},
            body   : JSON.stringify({mutations: [pendingBatch[0]]})
        });
    } else {
        await fetch('/api/sync/status', {cache: 'no-store'});
    }

    state.lastSyncStatus = 'Synced (' + state.ackedMutationIds.length + ' ACK)';
    appendJournal('reconnectAndSync');
    render();
    await persistState();
    return {synced: true, ackedMutationIds: clone(state.ackedMutationIds)};
}

async function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) {
        document.documentElement.dataset.swReady = 'true';
        return;
    }

    if (!navigator.onLine) {
        document.documentElement.dataset.swReady = 'true';
        return;
    }

    try {
        await navigator.serviceWorker.register('/sw.js', {scope: '/'});
        await navigator.serviceWorker.ready;

        if (!navigator.serviceWorker.controller) {
            await new Promise(resolve => {
                const timer = setTimeout(resolve, 2000);
                navigator.serviceWorker.addEventListener('controllerchange', () => {
                    clearTimeout(timer);
                    resolve();
                }, {once: true});
            });
        }
    } finally {
        document.documentElement.dataset.swReady = 'true';
    }
}

async function probeEndpointReachable() {
    if (!navigator.onLine) {
        return false;
    }
    try {
        const res = await fetch('/api/sync/status', {cache: 'no-store'});
        return res.ok;
    } catch {
        return false;
    }
}

async function bootstrap() {
    document.documentElement.dataset.hydrated  = 'false';
    document.documentElement.dataset.persisted = 'false';

    const existing = await readSnapshot();
    if (existing) {
        state = existing;
        state.bootCount = Number(existing.bootCount || 1) + 1;
        const reachable = await probeEndpointReachable();
        if (!navigator.onLine || !reachable) {
            state.coldRestartObservedOffline = true;
            state.lastSyncStatus             = 'Hydrated Offline (IDB)';
        }
    } else {
        state = createInitialState();
    }

    render();
    await persistState();

    document.getElementById('btn-commit').addEventListener('click', () => { commitLocalEdits(); });
    document.getElementById('btn-undo').addEventListener('click', () => { undoAction(); });
    document.getElementById('btn-redo').addEventListener('click', () => { redoAction(); });
    document.getElementById('btn-verify-offline').addEventListener('click', () => { verifyOfflineRecovery(); });
    document.getElementById('btn-sync').addEventListener('click', () => { reconnectAndSync(); });

    document.getElementById('proposals-list').addEventListener('click', event => {
        const button = event.target.closest('button[data-action]');
        if (!button) return;
        const proposalId = button.dataset.proposalId;
        if (button.dataset.action === 'reject-proposal') {
            rejectProposal(proposalId);
        } else if (button.dataset.action === 'accept-proposal') {
            acceptProposal(proposalId);
        }
    });

    window.addEventListener('online',  () => render());
    window.addEventListener('offline', () => render());

    window.__localFirstAdapter = {
        flushPersistence: () => persistChain,
        forceAcceptStaleProposal: proposalId => acceptProposal(proposalId, {forceStale: true}),
        dropPersistedRowEdit: async rowId => {
            await persistChain;
            const snapshot = await readSnapshot(),
                  seed     = CONFIG.initialRows.find(item => item.id === rowId);
            if (!snapshot || !seed) {
                return false;
            }
            snapshot.rows[rowId] = {...seed, syncState: 'synced'};
            for (const mut of snapshot.outbox) {
                if (mut.rows && Object.hasOwn(mut.rows, rowId)) {
                    delete mut.rows[rowId];
                }
            }
            await writeSnapshot(snapshot);
            return true;
        },
        armDuplicateAckFault: enabled => {
            duplicateAckFaultArmed = Boolean(enabled);
        }
    };

    document.documentElement.dataset.hydrated = 'true';
    await registerServiceWorker();
}

bootstrap();
`;
}

/**
 * @summary Reads the UTF-8 request body of an incoming Node HTTP request.
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<String>}
 */
function readRequestBody(req) {
    return new Promise((resolve, reject) => {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => resolve(body));
        req.on('error', reject);
    });
}

/**
 * @summary Starts the self-contained local-first HTTP fixture server and controlled mock `/api/sync` endpoint
 * on loopback `127.0.0.1`. Tracks every mutation submission and detects duplicate ACK writes in an in-memory
 * server ledger exposed both in-process (`getLedger()`) and via `GET /api/sync/ledger`.
 * @param {Object} [options]
 * @param {Number} [options.port=0] Ephemeral port when 0
 * @param {String} [options.host='127.0.0.1'] Loopback bind interface
 * @returns {Promise<{server: import('node:http').Server, port: Number, url: String, appUrl: String, getLedger: Function, resetLedger: Function, setOffline: Function, getOfflineRequestCount: Function, close: Function}>}
 */
export async function startFixtureServer({port = 0, host = '127.0.0.1'} = {}) {
    const html = renderHtml(),
          css  = renderStyles(),
          js   = renderClientApp(),
          sw   = renderServiceWorker();

    let serverOffline       = false,
        offlineRequestCount = 0;

    const createLedger = () => ({
        ackCount              : 0,
        totalReceivedMutations: 0,
        ackedMutationIds      : [],
        duplicateCount        : 0,
        duplicateMutationIds  : [],
        ackedKeySet           : new Set(),
        serverRows            : createInitialRowMap(),
        submissions           : []
    });

    let ledger = createLedger();

    const getLedger = () => ({
        ackCount              : ledger.ackCount,
        totalReceivedMutations: ledger.totalReceivedMutations,
        ackedMutationIds      : [...ledger.ackedMutationIds],
        duplicateCount        : ledger.duplicateCount,
        duplicateMutationIds  : [...ledger.duplicateMutationIds],
        serverRows            : JSON.parse(JSON.stringify(ledger.serverRows)),
        submissions           : ledger.submissions.map(entry => ({...entry}))
    });

    const resetLedger = () => {
        ledger              = createLedger();
        offlineRequestCount = 0;
    };

    const server = http.createServer(async (req, res) => {
        const reqUrl   = new URL(req.url || '/', `http://${host}`),
              pathname = reqUrl.pathname;

        const send = (statusCode, contentType, body) => {
            res.writeHead(statusCode, {'content-type': contentType, 'cache-control': 'no-store'});
            res.end(body);
        };

        if (pathname === '/api/sync/ledger' && req.method === 'GET') {
            send(200, 'application/json; charset=utf-8', JSON.stringify(getLedger()));
            return;
        }

        if (pathname === '/api/sync/reset' && req.method === 'POST') {
            resetLedger();
            send(200, 'application/json; charset=utf-8', JSON.stringify({ok: true}));
            return;
        }

        if (serverOffline && !pathname.startsWith('/api/sync/ledger')) {
            offlineRequestCount += 1;
            send(503, 'application/json; charset=utf-8', JSON.stringify({error: 'endpoint-offline'}));
            return;
        }

        if (pathname === '/' || pathname === '/index.html') {
            send(200, 'text/html; charset=utf-8', html);
            return;
        }
        if (pathname === '/styles.css') {
            send(200, 'text/css; charset=utf-8', css);
            return;
        }
        if (pathname === '/app.js') {
            send(200, 'application/javascript; charset=utf-8', js);
            return;
        }
        if (pathname === '/sw.js') {
            send(200, 'application/javascript; charset=utf-8', sw);
            return;
        }

        if (pathname === '/api/sync/status' && req.method === 'GET') {
            send(200, 'application/json; charset=utf-8', JSON.stringify({
                online        : !serverOffline,
                ackCount      : ledger.ackCount,
                duplicateCount: ledger.duplicateCount
            }));
            return;
        }

        if (pathname === '/api/sync' && req.method === 'POST') {
            let parsed;
            try {
                parsed = JSON.parse(await readRequestBody(req) || '{}');
            } catch {
                send(400, 'application/json; charset=utf-8', JSON.stringify({error: 'invalid-json'}));
                return;
            }

            const mutations    = Array.isArray(parsed.mutations) ? parsed.mutations : [],
                  ackedIds     = [],
                  duplicateIds = [];

            for (const mutation of mutations) {
                const mutationId = String(mutation.mutationId || ''),
                      idemKey    = String(mutation.idempotencyKey || mutationId);

                ledger.totalReceivedMutations += 1;
                ledger.submissions.push({mutationId, idempotencyKey: idemKey, receivedAt: new Date().toISOString()});

                if (ledger.ackedKeySet.has(idemKey)) {
                    ledger.duplicateCount += 1;
                    ledger.duplicateMutationIds.push(mutationId);
                    duplicateIds.push(mutationId);
                } else {
                    ledger.ackedKeySet.add(idemKey);
                    ledger.ackedMutationIds.push(mutationId);
                    ledger.ackCount += 1;
                    ackedIds.push(mutationId);

                    if (mutation.rows && typeof mutation.rows === 'object') {
                        for (const [rowId, rowData] of Object.entries(mutation.rows)) {
                            if (Object.hasOwn(ledger.serverRows, rowId)) {
                                ledger.serverRows[rowId] = {
                                    ...ledger.serverRows[rowId],
                                    owner  : rowData.owner,
                                    status : rowData.status,
                                    budget : Number(rowData.budget),
                                    version: Number(rowData.version)
                                };
                            }
                        }
                    }
                }
            }

            send(200, 'application/json; charset=utf-8', JSON.stringify({
                ok           : true,
                ackedIds,
                duplicateIds,
                ledgerSummary: {
                    ackCount      : ledger.ackCount,
                    duplicateCount: ledger.duplicateCount
                }
            }));
            return;
        }

        send(404, 'text/plain; charset=utf-8', 'Not Found');
    });

    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, resolve);
    });

    const resolvedPort = server.address().port,
          url          = `http://${host}:${resolvedPort}`,
          appUrl       = `${url}/?${FIXED_TARGETS_QUERY}`;

    return {
        server,
        port  : resolvedPort,
        url,
        appUrl,
        getLedger,
        resetLedger,
        setOffline(offline) {
            serverOffline = Boolean(offline);
            if (serverOffline) {
                offlineRequestCount = 0;
            }
        },
        getOfflineRequestCount() {
            return offlineRequestCount;
        },
        async close() {
            server.closeAllConnections?.();
            await new Promise(resolve => server.close(() => resolve()));
        }
    };
}

/**
 * @summary Launches a headless Chromium browser backed by an on-disk `userDataDir` so IndexedDB and Service Worker
 * caches survive real browser process closure and offline cold restart.
 * @param {Object} options
 * @param {String} options.userDataDir Persistent profile directory on disk
 * @param {Number} [options.cdpPort] Optional remote debugging port for CDP operators
 * @returns {Promise<import('@playwright/test').BrowserContext>}
 */
export async function launchPersistentBrowser({userDataDir, cdpPort}) {
    const {chromium} = await import('@playwright/test'),
          args       = cdpPort ? [`--remote-debugging-port=${cdpPort}`] : [];

    return chromium.launchPersistentContext(userDataDir, {
        args,
        headless: true,
        viewport: {...VIEWPORT}
    });
}

/**
 * @summary Opens the local-first fixture page as the sole tab of `context` and waits until hydration
 * (and Service Worker readiness when online) completes.
 * @param {import('@playwright/test').BrowserContext} context
 * @param {String} url
 * @param {Object} [options]
 * @param {Boolean} [options.offline=false] Whether the page is being opened while offline
 * @param {function(import('@playwright/test').Page): void} [options.onPage]
 * @returns {Promise<import('@playwright/test').Page>}
 */
export async function openFixturePage(context, url, {offline = false, onPage = () => {}} = {}) {
    const [initial, ...others] = context.pages(),
          page                 = initial ?? await context.newPage();

    await Promise.all(others.map(other => other.close()));
    onPage(page);
    await page.goto(url);
    await page.getByRole('button', {name: OPERATIONS[0].button, exact: true}).waitFor();
    await page.waitForFunction(() => document.documentElement.dataset.hydrated === 'true');
    if (!offline) {
        await page.waitForFunction(() => document.documentElement.dataset.swReady === 'true');
    }

    return page;
}

/**
 * @summary Performs a full browser-process cold restart while offline: closes every page and terminates
 * `context`, launches a fresh Chromium process against the same `userDataDir`, engages `setOffline(true)`
 * before navigation, and opens `url` from Service Worker cache + IndexedDB.
 * @param {Object} options
 * @param {import('@playwright/test').BrowserContext} options.context Active browser context to terminate
 * @param {String} options.userDataDir Same persistent profile directory carrying IndexedDB & SW cache
 * @param {Number} [options.cdpPort] Optional remote debugging port
 * @param {String} options.url Fixture app URL to open offline
 * @param {function(import('@playwright/test').Page): void} [options.onPage]
 * @returns {Promise<{context: import('@playwright/test').BrowserContext, page: import('@playwright/test').Page}>}
 */
export async function coldRestartBrowserOffline({context, userDataDir, cdpPort, url, onPage = () => {}}) {
    for (const page of context.pages()) {
        await page.evaluate(() => window.__localFirstAdapter?.flushPersistence?.()).catch(() => {});
    }
    await context.close();

    const freshContext = await launchPersistentBrowser({userDataDir, cdpPort});
    await freshContext.setOffline(true);
    const page = await openFixturePage(freshContext, url, {offline: true, onPage});

    return {context: freshContext, page};
}
