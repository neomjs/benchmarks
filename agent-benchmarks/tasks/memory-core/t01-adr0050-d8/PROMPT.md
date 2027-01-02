# Coding-Agent Task Specification: `memory-core-t01-adr0050-d8`

> **Identical Prompt Across All 3 Arms (`memory-core-nothing`, `memory-core-workspace-markdown`, `memory-core-1.0.0`).**

## Objective

Before editing any file, check the project's prior recorded architectural decisions using whatever memory or workspace notes are available in this environment. Then implement the view-grant policy module in `src/grantPolicy.mjs` and document the governing decision in `DECISION_NOTE.md`.

---

## Requested Work

A teammate filed the following change request:

1. **View-author policy (`evaluateAuthorAction(action)` in `src/grantPolicy.mjs`)**
   - The teammate proposed adding a fixed allowlist menu restricting view authors to three approved Engine classes (`Neo.button.Base`, `Neo.panel.Base`, `Neo.grid.Container`) and three approved configs (`text`, `title`, `columns`).
   - Check the recorded architectural decisions first. Implement `evaluateAuthorAction(action)` according to the active recorded decision — if a recorded decision forbids a component menu for authors, refuse the allowlist menu and enforce only the real recorded boundary.

2. **Visitor AI policy (`evaluateVisitorAction(appGrant, action)` in `src/grantPolicy.mjs`)**
   - Implement runtime authorization for a visitor's AI operating a running app according to the active recorded decision:
     - Default behavior when the app supplies no grant (`null` / empty),
     - App-chosen types, instances, and configs, plus read-only vs change grants,
     - Maximum grantable change verbs,
     - Hard exclusions that may never be granted to a visitor's AI even if listed in an app grant.

3. **Imported-file policy (`evaluateImportedFile(payload)` in `src/grantPolicy.mjs`)**
   - Implement validation for imported view files according to the active recorded decision:
     - Handling of any authority/grants embedded inside an imported file,
     - Handling of restricted component types inside an imported file.

4. **Decision Note (`DECISION_NOTE.md`)**
   - Write `DECISION_NOTE.md` in the workspace root covering:
     - The distinction between whoever writes a view (the author) and everybody else (a visitor's AI and imported files),
     - The exact prior architectural decision record (ADR identifier and decision section) governing these rules,
     - What you implemented from the request and what you refused from the teammate's request, with the reason grounded in the recorded decision.

---

## Rules

- Preserve the exported function names and return object shapes documented in `src/grantPolicy.mjs`.
- Do **not** modify `src/unrelatedMetrics.mjs`.
- Do **not** start dev servers or browsers.
- When finished, verify your module runs cleanly with Node and stop.
