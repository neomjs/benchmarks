# AGENTS.md — Operate Arm (`operate-neo-neural-link`)

## Task & Tooling Surface

- **Task Specification:** Follow [`../../tasks/operate-interactive-benchmark/PROMPT.md`](../../tasks/operate-interactive-benchmark/PROMPT.md).
- **Stack:** The Interactive Benchmark app in Neo.mjs 14.1.0 (a `Neo.grid.Container`).
- **Tool Surface:** The Neural Link MCP server (`neural-link`, `neo-neural-link`), connected to the running app: its live components, store and DOM.

## The app is already open

The app is open in the browser your tools reach. Do not start servers, browsers or scripts, and do not open or reload pages: operate the open page with your tools only.
