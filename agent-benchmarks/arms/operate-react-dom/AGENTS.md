# AGENTS.md — Operate Arm (`operate-react-dom`)

## Task & Tooling Surface

- **Task Specification:** Follow [`../../tasks/operate-interactive-benchmark/PROMPT.md`](../../tasks/operate-interactive-benchmark/PROMPT.md).
- **Stack:** The Interactive Benchmark app in React 19 (a TanStack Table grid).
- **Tool Surface:** Playwright MCP (`@playwright/mcp`), attached to the browser that has the app open.

## The app is already open

The app is open in the browser your tools reach. Do not start servers, browsers or scripts, and do not open or reload pages: operate the open page with your tools only.
