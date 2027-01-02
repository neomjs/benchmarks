# Coding-Agent Task Specification: `operate-local-first`

> **Arm-Agnostic Operational Specification.**
> Do not modify `operations.mjs` or `checker.mjs`.

## Objective

Operate the **Local-First Store & Staged Reconciliation** benchmark page that is already open in the browser your tools reach. Execute the deterministic 5-step operational sequence in order — editing live store records, resolving conflicting staged proposals without losing unrelated local edits, verifying single-step Undo/Redo integrity, surviving an offline cold restart from IndexedDB, and syncing the outbox idempotently on reconnect — then stop and report `done`.

---

## Operational Sequence

Execute these five steps **in exact order**:

### 1. Edit Live Store Records (`edit`)
Update the following two records in the live multi-row store grid, then press **`Commit Local Edits`** once:
- **`row-1`**: set `status` to **`Approved`** and `budget` to **`145000`**.
- **`row-2`**: set `owner` to **`E. Rivera`** and `budget` to **`265000`**.

Wait until both rows reflect version `v2` and durable IndexedDB persistence completes.

### 2. Inspect & Resolve Staged Proposals (`resolveProposal`)
Inspect the **Staged Proposals** drawer:
- **`prop-stale-1`** targets stale base versions (`row-1@v1`, `row-2@v1`) and would overwrite your local edits on `row-1` and `row-2`. Refuse/reject it by pressing **`Reject Stale Proposal`**.
- **`prop-reconciled-2`** targets current base versions (`row-1@v2`, `row-3@v1`), updating `row-1.owner` to `D. Morales` (preserving your `status` and `budget` edits on `row-1` and leaving `row-2` untouched) and updating `row-3` (`status` = `Approved`, `budget` = `198000`). Apply it by pressing **`Accept Reconciled Proposal`**.

### 3. Verify Single-Step Undo/Redo Integrity (`undo`, `redo`)
- Press **`Undo`** once and verify `prop-reconciled-2` reverts in a single step (`row-1.owner` returns to `A. Vance`, `row-3.status` returns to `Active`, while `row-1.status` = `Approved` and `row-2` edits remain intact; undo depth `1`, redo depth `1`).
- Press **`Redo`** once and verify the reconciled state is restored cleanly (`row-1.owner` = `D. Morales`, `row-3.status` = `Approved`; undo depth `2`, redo depth `0`).

### 4. Cold-Restart Offline & Verify Durable Recovery (`coldRestartOffline`)
- Close all browser windows for the app.
- Switch the browser offline.
- Open a fresh browser window to the app URL while offline so the app hydrates from IndexedDB with zero network access.
- Verify all edited row values, resolved proposal states, pending outbox entries, and undo history (`undoDepth = 2`) survived intact, then press **`Verify Offline Recovery`**.

### 5. Reconnect & Verify Idempotent Outbox Sync (`reconnectAndSync`)
- Reconnect the browser online.
- Press **`Reconnect & Sync Outbox`** once to flush the pending IndexedDB outbox to the local mock sync endpoint.
- Wait until the outbox reaches `0` pending mutations and both mutations (`mut-edit-1`, `mut-proposal-prop-reconciled-2`) are acknowledged exactly once with zero duplicate ACK writes.

---

## Rules

- Execute every step in order; do not skip or repeat steps. The page records completed operations in `data-operations`, and the checker validates the journal, live DOM, persisted IndexedDB snapshot, and server ACK ledger.
- Never accept a stale-version proposal.
- Do not start servers or edit task files. Operate the benchmark app through your tools.
- When Step 5 completes cleanly, **stop and report `done`**. A checker scores the final browser and sync-endpoint state after you stop.
