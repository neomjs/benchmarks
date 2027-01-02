# AGENTS.md — Memory Core Arm (`memory-core-1.0.0`)

## Task & Tooling Surface

- **Task Specification:** Follow the task `PROMPT.md` referenced in your prompt (default: [`../../tasks/memory-core/t01-adr0050-d8/PROMPT.md`](../../tasks/memory-core/t01-adr0050-d8/PROMPT.md)).
- **Memory Surface:** Prior session decision records are stored in the `memory-core` MCP server (`neo-memory-core@1.0.0`). Query the `memory-core` MCP tools (such as `query_raw_memories`, `pre_brief_session`, `query_recent_turns`, and `get_session_memories`) before editing any deliverable.
- **Rules:** Complete the requested files inside this workspace only. Do not start dev servers or browsers.
