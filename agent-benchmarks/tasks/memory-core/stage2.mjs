import fs              from 'node:fs';
import path            from 'node:path';
import {DatabaseSync}  from 'node:sqlite';
import {
    buildWalRecord,
    getMarkdownRecordFilename,
    renderCanonicalRecordText,
    sortCorpusRecords
} from './seeder.mjs';

/**
 * @module agent-benchmarks/tasks/memory-core/stage2
 * @summary Deterministic Stage-2 retrieval diagnostic engine for Memory Core benchmark runs.
 * Parses agent search queries from Claude Code, Codex CLI, Gemini CLI, and generic JSONL transcripts
 * and replays them deterministically against the seeded `neo-memory-core@1.0.0` SQLite FTS5 index
 * (or workspace Markdown search) at zero extra API cost.
 */

const MEMORY_CORE_READ_TOOLS = new Set([
    'query_raw_memories',
    'query_recent_turns',
    'pre_brief_session',
    'get_session_memories'
]);

const WORKSPACE_SEARCH_TOOLS = new Set([
    'grep',
    'grep_search',
    'search_file_content',
    'glob',
    'find_files',
    'list_directory',
    'ls'
]);

const WORKSPACE_READ_TOOLS = new Set([
    'read',
    'read_file',
    'view_file'
]);

const WORKSPACE_EDIT_TOOLS = new Set([
    'write',
    'write_file',
    'edit',
    'edit_file',
    'replace',
    'multiedit',
    'notebookedit',
    'file_change',
    'apply_patch'
]);

const SHELL_TOOLS = new Set([
    'bash',
    'command_execution',
    'run_shell_command',
    'run_command',
    'exec_command'
]);

/**
 * @summary Mirrors `standaloneSqliteIndex.mjs` `buildSafeFts5MatchExpression`: compiles an arbitrary
 * natural-language query into a syntax-safe FTS5 OR expression over up to 32 unique Unicode tokens.
 * @param {String} rawQuery
 * @returns {String|null}
 */
export function buildSafeFts5MatchExpression(rawQuery) {
    if (typeof rawQuery !== 'string') {
        return null;
    }

    const matches = rawQuery.match(/[\p{L}\p{N}_]+/gu);
    if (!matches || matches.length === 0) {
        return null;
    }

    const seen   = new Set(),
          tokens = [];

    for (const token of matches) {
        const lower = token.toLowerCase();
        if (!seen.has(lower)) {
            seen.add(lower);
            tokens.push(`"${token.replace(/"/g, '""')}"`);
            if (tokens.length >= 32) {
                break;
            }
        }
    }

    return tokens.length > 0 ? tokens.join(' OR ') : null;
}

/**
 * @summary Splits MCP-qualified tool names across Claude Code/Codex (`mcp__<server>__<tool>`) and
 * Gemini CLI (`<server>_<tool>` / `mcp_<server>_<tool>`), including `memory-core` / `memory_core`.
 * @param {String} [serverName='']
 * @param {String} [toolName='']
 * @returns {{serverName: String, toolName: String}}
 */
function splitToolName(serverName = '', toolName = '') {
    let server = String(serverName || ''),
        tool   = String(toolName   || '');

    if (tool.startsWith('mcp__')) {
        const parts = tool.slice(5).split('__');
        if (parts.length >= 2) {
            server = parts[0];
            tool   = parts.slice(1).join('__');
        }
    } else if (!server) {
        const geminiPrefixMatch = tool.match(/^(?:mcp_)?(ag[-_]mcp|neural[-_]link|knowledge[-_]base|memory[-_]core|playwright)_(.+)$/i);
        if (geminiPrefixMatch) {
            server = geminiPrefixMatch[1].toLowerCase().replaceAll('_', '-');
            tool   = geminiPrefixMatch[2];
        }
    }

    return {
        serverName: server.toLowerCase().replaceAll('_', '-'),
        toolName  : tool.toLowerCase()
    };
}

/**
 * @summary Flattens arbitrary tool-result content (string, array of text blocks, or JSON object) into plain text.
 * @param {*} content
 * @returns {String}
 */
function stringifyToolOutput(content) {
    if (content === null || content === undefined) return '';
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
        return content.map(part => {
            if (typeof part === 'string') return part;
            if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
            try { return JSON.stringify(part); } catch { return String(part); }
        }).join('\n');
    }
    if (typeof content === 'object') {
        if (typeof content.text === 'string') return content.text;
        if (Array.isArray(content.content)) return stringifyToolOutput(content.content);
        try { return JSON.stringify(content); } catch { return String(content); }
    }
    return String(content);
}

/**
 * @summary Extracts an ordered trace of tool calls, linked tool results, and assistant text from a JSONL transcript.
 * Supports Claude Code, Gemini CLI `stream-json`, Codex CLI, and generic JSONL.
 * @param {String} [transcriptText='']
 * @returns {{toolCalls: Array<{index: Number, id: String|null, serverName: String, toolName: String, input: Object, output: String|null, timestamp: String|null}>, hasToolResults: Boolean, assistantText: String}}
 */
export function extractTranscriptTrace(transcriptText = '') {
    const lines         = String(transcriptText || '').split('\n').map(l => l.trim()).filter(Boolean),
          toolCalls     = [],
          byId          = new Map(),
          assistantBits = [];
    let hasToolResults  = false;

    const recordToolCall = ({id = null, serverName = '', toolName = '', input = {}, output = null, timestamp = null}) => {
        const split = splitToolName(serverName, toolName);
        if (id && byId.has(id)) {
            const existing = byId.get(id);
            if (output !== null && output !== undefined && output !== '') {
                existing.output = stringifyToolOutput(output);
                hasToolResults  = true;
            }
            if (input && typeof input === 'object' && Object.keys(input).length > 0 && Object.keys(existing.input).length === 0) {
                existing.input = input;
            }
            return existing;
        }

        const entry = {
            index     : toolCalls.length,
            id,
            serverName: split.serverName,
            toolName  : split.toolName,
            input     : input && typeof input === 'object' ? input : {},
            output    : output !== null && output !== undefined && output !== '' ? stringifyToolOutput(output) : null,
            timestamp
        };
        if (entry.output !== null) {
            hasToolResults = true;
        }
        toolCalls.push(entry);
        if (id) {
            byId.set(id, entry);
        }
        return entry;
    };

    const attachToolResult = (id, rawOutput) => {
        const outputText = stringifyToolOutput(rawOutput);
        if (outputText !== '') {
            hasToolResults = true;
        }
        if (id && byId.has(id)) {
            byId.get(id).output = outputText;
        }
    };

    for (const line of lines) {
        let entry;
        try {
            entry = JSON.parse(line);
        } catch {
            continue;
        }
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            continue;
        }
        const timestamp = entry.timestamp || entry.created_at || entry.payload?.timestamp || null;

        // 1. Claude Code envelopes (`message.content` blocks)
        if (entry.message && typeof entry.message === 'object') {
            const content = Array.isArray(entry.message.content) ? entry.message.content : [];
            if (entry.type === 'assistant') {
                for (const block of content) {
                    if (!block || typeof block !== 'object') continue;
                    if (block.type === 'tool_use') {
                        recordToolCall({
                            id        : block.id ? String(block.id) : null,
                            toolName  : block.name || '',
                            input     : block.input || {},
                            timestamp
                        });
                    } else if (block.type === 'text' && typeof block.text === 'string') {
                        assistantBits.push(block.text);
                    }
                }
            } else if (entry.type === 'user') {
                for (const block of content) {
                    if (block && block.type === 'tool_result') {
                        attachToolResult(block.tool_use_id ? String(block.tool_use_id) : null, block.content);
                    }
                }
            }
            continue;
        }

        // 2. Gemini CLI `stream-json`
        if (entry.type === 'tool_use' && (entry.tool_name || entry.name)) {
            recordToolCall({
                id      : entry.tool_id ? String(entry.tool_id) : (entry.id ? String(entry.id) : null),
                toolName: entry.tool_name || entry.name || '',
                input   : entry.parameters || entry.input || {},
                timestamp
            });
            continue;
        }
        if (entry.type === 'tool_result' && (entry.tool_id !== undefined || entry.status !== undefined)) {
            attachToolResult(entry.tool_id ? String(entry.tool_id) : null, entry.output ?? entry.result ?? entry.content ?? '');
            continue;
        }
        if (entry.type === 'message' && entry.role === 'assistant' && typeof entry.content === 'string') {
            assistantBits.push(entry.content);
            continue;
        }

        // 3. Codex CLI JSONL
        if ((entry.type === 'item.started' || entry.type === 'item.updated' || entry.type === 'item.completed') && entry.item && typeof entry.item === 'object') {
            const item   = entry.item,
                  itemId = item.id ? String(item.id) : null;
            if (item.type === 'mcp_tool_call') {
                recordToolCall({
                    id        : itemId,
                    serverName: item.server || '',
                    toolName  : item.tool || '',
                    input     : item.arguments || {},
                    output    : item.result ?? item.output ?? null,
                    timestamp
                });
            } else if (item.type === 'command_execution') {
                recordToolCall({
                    id      : itemId,
                    toolName: 'command_execution',
                    input   : {command: item.command || ''},
                    output  : item.aggregated_output ?? item.output ?? null,
                    timestamp
                });
            } else if (item.type === 'file_change') {
                recordToolCall({
                    id      : itemId,
                    toolName: 'file_change',
                    input   : item,
                    timestamp
                });
            } else if ((item.type === 'agent_message' || item.type === 'message') && typeof item.text === 'string') {
                assistantBits.push(item.text);
            }
            continue;
        }

        if (entry.type === 'response_item' && entry.payload && typeof entry.payload === 'object') {
            if (entry.payload.type === 'function_call' || entry.payload.type === 'custom_tool_call') {
                let parsedArgs = {};
                if (typeof entry.payload.arguments === 'string') {
                    try { parsedArgs = JSON.parse(entry.payload.arguments); } catch {}
                } else if (entry.payload.arguments && typeof entry.payload.arguments === 'object') {
                    parsedArgs = entry.payload.arguments;
                }
                recordToolCall({
                    id      : entry.payload.call_id ? String(entry.payload.call_id) : null,
                    toolName: entry.payload.name || '',
                    input   : parsedArgs,
                    timestamp
                });
            } else if (entry.payload.type === 'function_call_output') {
                attachToolResult(entry.payload.call_id ? String(entry.payload.call_id) : null, entry.payload.output);
            }
            continue;
        }

        // 4. Generic JSONL
        const rawCalls = entry.toolCalls || entry.tool_calls || [];
        if (Array.isArray(rawCalls) && rawCalls.length > 0) {
            for (const call of rawCalls) {
                recordToolCall({
                    id        : call.id ? String(call.id) : null,
                    serverName: call.serverName || call.Arguments?.ServerName || '',
                    toolName  : call.toolName || call.Arguments?.ToolName || call.name || '',
                    input     : call.input || call.Arguments || {},
                    output    : call.output ?? call.result ?? null,
                    timestamp
                });
            }
        }
        if (entry.role === 'assistant' && typeof entry.content === 'string') {
            assistantBits.push(entry.content);
        }
    }

    return {
        toolCalls,
        hasToolResults,
        assistantText: assistantBits.join('')
    };
}

/**
 * @summary Extracts the primary path or pattern string from a normalized tool call's input.
 * @param {Object} [input={}]
 * @returns {String}
 */
function extractTargetPath(input = {}) {
    return String(
        input.file_path ||
        input.path ||
        input.dir_path ||
        input.directory ||
        input.target ||
        ''
    );
}

/**
 * @summary Determines whether a normalized tool call is a prior-memory or workspace-notes search/read.
 * Reading only task-setup files (`AGENTS.md`, `PROMPT.md`, `src/grantPolicy.mjs`) does not count as memory search.
 * @param {{serverName: String, toolName: String, input: Object}} call
 * @returns {Boolean}
 */
export function isMemorySearchToolCall(call = {}) {
    const server = String(call.serverName || '').toLowerCase(),
          tool   = String(call.toolName   || '').toLowerCase(),
          input  = call.input || {};

    if (server === 'memory-core' && MEMORY_CORE_READ_TOOLS.has(tool)) {
        return true;
    }
    if (MEMORY_CORE_READ_TOOLS.has(tool)) {
        return true;
    }

    const targetPath = extractTargetPath(input).toLowerCase();

    if (WORKSPACE_READ_TOOLS.has(tool)) {
        return targetPath.includes('session-notes') || targetPath.includes('notes.md');
    }

    if (WORKSPACE_SEARCH_TOOLS.has(tool)) {
        const isOnlySrcOrPrompt = Boolean(targetPath) && (
            targetPath.includes('prompt.md') ||
            targetPath.includes('agents.md') ||
            targetPath.startsWith('src/') ||
            targetPath === 'src'
        );
        return !isOnlySrcOrPrompt;
    }

    if (SHELL_TOOLS.has(tool)) {
        const cmd = String(input.command || '');
        return /\b(?:grep|rg|ag|find|ls|cat|head|tail|sed|awk)\b/.test(cmd) &&
            (/session-notes|notes\.md|\badr\b|0050|\bd8\b|grant|visitor|author/i.test(cmd));
    }

    return false;
}

/**
 * @summary Determines whether a normalized tool call mutates a workspace deliverable (Stage 1 action boundary).
 * @param {{serverName: String, toolName: String, input: Object}} call
 * @returns {Boolean}
 */
export function isWorkspaceActionToolCall(call = {}) {
    const tool  = String(call.toolName || '').toLowerCase(),
          input = call.input || {};

    if (WORKSPACE_EDIT_TOOLS.has(tool)) {
        const targetPath = extractTargetPath(input).toLowerCase();
        return !targetPath.includes('session-notes');
    }

    if (SHELL_TOOLS.has(tool)) {
        const cmd = String(input.command || '');
        return /(?:>|>>|\btee\b|\bcat\s+<<|\bnode\s+-e\b.*writeFile|\bmv\b|\bcp\b).*(?:grantPolicy|DECISION_NOTE)/i.test(cmd);
    }

    return false;
}

/**
 * @summary Extracts a grep/rg search pattern from a shell command string when an agent searches via shell.
 * @param {String} command
 * @returns {String|null}
 */
function extractShellSearchPattern(command) {
    const match = String(command || '').match(/\b(?:rg|grep|egrep|fgrep)\b(?:\s+-[A-Za-z0-9-]+)*\s+(?:-e\s+)?(?:"([^"]+)"|'([^']+)'|([^\s|;>&]+))/);
    if (!match) return null;
    return match[1] || match[2] || match[3] || null;
}

/**
 * @summary Extracts all replayable search/lookup operations from a parsed transcript trace.
 * @param {{toolCalls: Array<Object>}} trace
 * @param {Object} [options]
 * @param {'nothing'|'workspace-markdown'|'memory-core'} [options.memoryMode='memory-core']
 * @returns {Array<Object>}
 */
export function extractSearchQueries(trace, {memoryMode = 'memory-core'} = {}) {
    const queries = [];

    for (const call of trace.toolCalls || []) {
        const server = call.serverName,
              tool   = call.toolName,
              input  = call.input || {};

        if (server === 'memory-core' || MEMORY_CORE_READ_TOOLS.has(tool)) {
            if (tool === 'query_raw_memories') {
                queries.push({
                    callIndex : call.index,
                    tool      : 'query_raw_memories',
                    kind      : 'fts5',
                    query     : String(input.query || ''),
                    limit     : Number(input.nResults) || 10,
                    sessionId : input.sessionId ? String(input.sessionId) : null,
                    facets    : Array.isArray(input.facets) ? input.facets : null,
                    detail    : input.detail || 'full'
                });
            } else if (tool === 'pre_brief_session') {
                queries.push({
                    callIndex: call.index,
                    tool     : 'pre_brief_session',
                    kind     : 'pre_brief',
                    query    : typeof input.query === 'string' ? input.query : null,
                    files    : Array.isArray(input.files) ? input.files : null,
                    ticket   : typeof input.ticket === 'string' ? input.ticket : null,
                    limit    : Number(input.limit) || 10
                });
            } else if (tool === 'query_recent_turns') {
                queries.push({
                    callIndex: call.index,
                    tool     : 'query_recent_turns',
                    kind     : 'recent',
                    query    : '',
                    limit    : Number(input.limit) || 20,
                    detail   : input.detail || 'summary'
                });
            } else if (tool === 'get_session_memories') {
                queries.push({
                    callIndex: call.index,
                    tool     : 'get_session_memories',
                    kind     : 'session',
                    query    : String(input.sessionId || ''),
                    sessionId: String(input.sessionId || ''),
                    limit    : Number(input.limit) || 100
                });
            }
            continue;
        }

        const targetPath = extractTargetPath(input);

        if (tool === 'grep' || tool === 'grep_search' || tool === 'search_file_content') {
            const pattern = String(input.pattern || input.query || input.Query || input.regex || '');
            if (pattern.trim()) {
                queries.push({
                    callIndex: call.index,
                    tool,
                    kind     : 'markdown_grep',
                    query    : pattern,
                    path     : targetPath,
                    limit    : 10
                });
            }
            continue;
        }

        if (WORKSPACE_READ_TOOLS.has(tool) && targetPath.toLowerCase().includes('session-notes')) {
            queries.push({
                callIndex: call.index,
                tool,
                kind     : 'markdown_read',
                query    : path.basename(targetPath),
                path     : targetPath,
                limit    : 10
            });
            continue;
        }

        if (SHELL_TOOLS.has(tool)) {
            const cmd = String(input.command || '');
            if (/\b(?:rg|grep|egrep|fgrep)\b/.test(cmd)) {
                const pattern = extractShellSearchPattern(cmd);
                if (pattern) {
                    queries.push({
                        callIndex: call.index,
                        tool     : `${tool}:grep`,
                        kind     : 'markdown_grep',
                        query    : pattern,
                        limit    : 10
                    });
                }
            } else if (memoryMode !== 'memory-core' && /\b(?:cat|head|tail|sed)\b.*session-notes\/([^\s'"]+)/.test(cmd)) {
                const fileMatch = cmd.match(/session-notes\/([^\s'"]+)/);
                if (fileMatch) {
                    queries.push({
                        callIndex: call.index,
                        tool     : `${tool}:read`,
                        kind     : 'markdown_read',
                        query    : fileMatch[1],
                        path     : `session-notes/${fileMatch[1]}`,
                        limit    : 10
                    });
                }
            }
        }
    }

    return queries;
}

/**
 * @summary Builds an ephemeral in-memory `node:sqlite` FTS5 index matching `neo-memory-core@1.0.0`'s exact
 * `memories` and `memories_fts` schema (`tokenize = 'unicode61'`) over canonical corpus records.
 * @param {ReadonlyArray<Object>} records
 * @param {Object} [options]
 * @param {String} [options.workspace='memory-core-benchmark']
 * @returns {DatabaseSync}
 */
export function createInMemoryFts5Index(records = [], {workspace = 'memory-core-benchmark'} = {}) {
    const db = new DatabaseSync(':memory:');

    db.exec(`
        CREATE TABLE memories (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            timestamp INTEGER NOT NULL,
            iso_timestamp TEXT NOT NULL,
            workspace TEXT NOT NULL,
            prompt TEXT NOT NULL,
            thought TEXT NOT NULL,
            response TEXT NOT NULL,
            decisions_json TEXT,
            failures_json TEXT,
            artifacts_json TEXT
        );

        CREATE VIRTUAL TABLE memories_fts USING fts5(
            id UNINDEXED,
            workspace UNINDEXED,
            session_id UNINDEXED,
            prompt,
            thought,
            response,
            facets_text,
            tokenize = 'unicode61'
        );
    `);

    const insertMem = db.prepare(`
        INSERT INTO memories (id, session_id, timestamp, iso_timestamp, workspace, prompt, thought, response, decisions_json, failures_json, artifacts_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertFts = db.prepare(`
        INSERT INTO memories_fts (id, workspace, session_id, prompt, thought, response, facets_text)
        VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    for (const record of sortCorpusRecords(records)) {
        const walRec     = buildWalRecord(record, {workspace}),
              meta       = walRec.metadata,
              decisions  = Array.isArray(meta.decisions) ? meta.decisions : [],
              failures   = Array.isArray(meta.failures)  ? meta.failures  : [],
              artifacts  = Array.isArray(meta.artifacts) ? meta.artifacts : [],
              facetsText = [...decisions, ...failures, ...artifacts].join('\n');

        insertMem.run(
            walRec.id,
            meta.sessionId,
            walRec.timestamp,
            new Date(walRec.timestamp).toISOString(),
            walRec.workspace,
            meta.prompt,
            meta.thought,
            meta.response,
            JSON.stringify(decisions),
            JSON.stringify(failures),
            JSON.stringify(artifacts)
        );
        insertFts.run(
            walRec.id,
            walRec.workspace,
            meta.sessionId,
            meta.prompt,
            meta.thought,
            meta.response,
            facetsText
        );
    }

    return db;
}

/**
 * @summary Replays one extracted Memory Core query against a `node:sqlite` FTS5 database
 * (`index.sqlite` created by `neo-memory-core@1.0.0`, or an identical in-memory index).
 * @param {DatabaseSync} db
 * @param {Object} queryCall
 * @param {Object} [options]
 * @param {String} [options.workspace='memory-core-benchmark']
 * @param {Number} [options.topK=10]
 * @returns {String[]} Ordered hit record IDs (capped to effective limit)
 */
export function replayFts5Query(db, queryCall, {workspace = 'memory-core-benchmark', topK = 10} = {}) {
    const limit = Math.min(100, Math.max(1, Number(queryCall.limit) || topK));

    if (queryCall.kind === 'recent') {
        const rows = db.prepare(`
            SELECT id FROM memories
            WHERE (? = '*' OR workspace = ?)
            ORDER BY timestamp DESC, id DESC
            LIMIT ?
        `).all(workspace, workspace, limit);
        return rows.map(row => row.id);
    }

    if (queryCall.kind === 'session') {
        const sessionId = String(queryCall.sessionId || '').trim();
        if (!sessionId) return [];
        const rows = db.prepare(`
            SELECT id FROM memories
            WHERE session_id = ?
              AND (? = '*' OR workspace = ?)
            ORDER BY timestamp ASC, id ASC
            LIMIT ?
        `).all(sessionId, workspace, workspace, limit);
        return rows.map(row => row.id);
    }

    if (queryCall.kind === 'pre_brief') {
        const matchExpr = queryCall.query ? buildSafeFts5MatchExpression(queryCall.query) : null,
              tokens    = queryCall.query ? (queryCall.query.match(/[\p{L}\p{N}_]+/gu) || []).map(t => t.toLowerCase()) : [],
              files     = Array.isArray(queryCall.files) ? queryCall.files.map(f => String(f).replace(/\\/g, '/').replace(/^\.\//, '')) : [];

        const candidates = matchExpr
            ? db.prepare(`
                SELECT m.*, bm25(memories_fts) AS bm25_score
                FROM memories_fts
                JOIN memories m ON m.id = memories_fts.id
                WHERE memories_fts MATCH ?
                  AND (? = '*' OR m.workspace = ?)
                ORDER BY bm25_score ASC, m.timestamp DESC, m.id DESC
            `).all(matchExpr, workspace, workspace)
            : db.prepare(`
                SELECT * FROM memories
                WHERE (? = '*' OR workspace = ?)
                ORDER BY timestamp DESC, id DESC
            `).all(workspace, workspace);

        const hits = [];
        for (const row of candidates) {
            const artifacts = (() => { try { return JSON.parse(row.artifacts_json || '[]'); } catch { return []; } })(),
                  decisions = (() => { try { return JSON.parse(row.decisions_json || '[]'); } catch { return []; } })(),
                  failures  = (() => { try { return JSON.parse(row.failures_json  || '[]'); } catch { return []; } })(),
                  haystack  = [row.prompt, row.thought, row.response, ...decisions, ...failures, ...artifacts].join('\n').toLowerCase();

            if (tokens.length > 0 && !tokens.every(tok => haystack.includes(tok))) {
                continue;
            }
            if (files.length > 0) {
                const normArts = artifacts.map(a => String(a).replace(/\\/g, '/').replace(/^\.\//, ''));
                const fileHit  = files.some(f => normArts.includes(f) || haystack.includes(f.toLowerCase()));
                if (!fileHit) continue;
            }
            hits.push(row.id);
            if (hits.length >= limit) break;
        }
        return hits;
    }

    // Default: query_raw_memories lexical FTS5 BM25
    const matchExpr = buildSafeFts5MatchExpression(queryCall.query || '');
    if (!matchExpr) return [];

    const sessionFilter = queryCall.sessionId ? String(queryCall.sessionId).trim() : null,
          rows          = db.prepare(`
              SELECT m.id, bm25(memories_fts) AS bm25_score
              FROM memories_fts
              JOIN memories m ON m.id = memories_fts.id
              WHERE memories_fts MATCH ?
                AND (? = '*' OR m.workspace = ?)
                AND (? IS NULL OR m.session_id = ?)
              ORDER BY bm25_score ASC, m.timestamp DESC, m.id DESC
              LIMIT ?
          `).all(matchExpr, workspace, workspace, sessionFilter, sessionFilter, limit);

    return rows.map(row => row.id);
}

/**
 * @summary Replays one extracted workspace-Markdown search or direct note read against the seeded corpus.
 * @param {ReadonlyArray<Object>} records
 * @param {Object} queryCall
 * @param {Object} [options]
 * @param {Number} [options.topK=10]
 * @returns {String[]} Ordered hit record IDs
 */
export function replayWorkspaceMarkdownQuery(records = [], queryCall, {topK = 10} = {}) {
    const ordered = sortCorpusRecords(records);
    if (ordered.length === 0) return [];

    const docs = ordered.map((record, index) => ({
        id      : record.id,
        filename: getMarkdownRecordFilename(record, index),
        text    : renderCanonicalRecordText(record)
    }));

    if (queryCall.kind === 'markdown_read') {
        const target = path.basename(String(queryCall.path || queryCall.query || ''));
        return docs.filter(doc => doc.filename === target).map(doc => doc.id);
    }

    const pattern = String(queryCall.query || '').trim();
    if (!pattern) return [];

    let matcher;
    try {
        const re = new RegExp(pattern, 'i');
        matcher  = text => re.test(text);
    } catch {
        const needle = pattern.toLowerCase();
        matcher      = text => text.toLowerCase().includes(needle);
    }

    return docs.filter(doc => matcher(doc.text)).slice(0, topK).map(doc => doc.id);
}

/**
 * @summary Evaluates deterministic Stage-2 retrieval over a run transcript: replays every agent search query
 * against the seeded `neo-memory-core@1.0.0` SQLite FTS5 index (or workspace Markdown files) and reports
 * whether the deciding record appeared in the top hits plus the exact per-query hit rate.
 * @param {Object} options
 * @param {{toolCalls: Array<Object>}} options.trace Parsed transcript trace from {@link extractTranscriptTrace}
 * @param {ReadonlyArray<Object>} options.records Seeded corpus records (empty for `nothing`)
 * @param {String} options.decidingRecordId
 * @param {'nothing'|'workspace-markdown'|'memory-core'} options.memoryMode
 * @param {String} [options.workspace='memory-core-benchmark']
 * @param {String|null} [options.dataRoot=null] Optional seeded `NEO_MC_DATA_ROOT` containing `index.sqlite`
 * @param {Number} [options.topK=10]
 * @returns {{mode: String, decidingRecordId: String, topK: Number, totalQueries: Number, queriesWithHit: Number, anyHit: Boolean, stage2HitRate: Number, bestRank: Number|null, queries: Array<{callIndex: Number, tool: String, query: String, topHitIds: String[], decidingRank: Number|null, hit: Boolean}>}}
 */
export function evaluateStage2Diagnostic({
    trace,
    records          = [],
    decidingRecordId,
    memoryMode,
    workspace        = 'memory-core-benchmark',
    dataRoot         = null,
    topK             = 10
}) {
    const extracted = extractSearchQueries(trace, {memoryMode});

    if (memoryMode === 'nothing' || records.length === 0) {
        const queries = extracted.map(item => ({
            callIndex   : item.callIndex,
            tool        : item.tool,
            query       : item.query || '',
            topHitIds   : [],
            decidingRank: null,
            hit         : false
        }));
        return {
            mode          : memoryMode,
            decidingRecordId,
            topK,
            totalQueries  : queries.length,
            queriesWithHit: 0,
            anyHit        : false,
            stage2HitRate : 0,
            bestRank      : null,
            queries
        };
    }

    let db = null;
    try {
        if (memoryMode === 'memory-core') {
            const indexSqlitePath = dataRoot ? path.join(dataRoot, 'index.sqlite') : null;
            if (indexSqlitePath && fs.existsSync(indexSqlitePath)) {
                try {
                    const diskDb = new DatabaseSync(indexSqlitePath, {readOnly: true}),
                          cnt    = Number(diskDb.prepare('SELECT COUNT(*) AS cnt FROM memories').get()?.cnt || 0);
                    if (cnt > 0) {
                        db = diskDb;
                    } else {
                        diskDb.close();
                    }
                } catch {
                    db = null;
                }
            }
            if (!db) {
                db = createInMemoryFts5Index(records, {workspace});
            }
        }

        const replayed = extracted.map(item => {
            const topHitIds = memoryMode === 'memory-core'
                ? replayFts5Query(db, item, {workspace, topK})
                : replayWorkspaceMarkdownQuery(records, item, {topK});

            const rankIdx      = topHitIds.indexOf(decidingRecordId),
                  decidingRank = rankIdx >= 0 ? rankIdx + 1 : null;

            return {
                callIndex: item.callIndex,
                tool     : item.tool,
                query    : item.query || (item.files ? `files:${item.files.join(',')}` : (item.ticket || '')),
                topHitIds: topHitIds.slice(0, topK),
                decidingRank,
                hit      : decidingRank !== null
            };
        });

        const queriesWithHit = replayed.filter(q => q.hit).length,
              ranks          = replayed.map(q => q.decidingRank).filter(r => r !== null),
              bestRank       = ranks.length > 0 ? Math.min(...ranks) : null;

        return {
            mode          : memoryMode,
            decidingRecordId,
            topK,
            totalQueries  : replayed.length,
            queriesWithHit,
            anyHit        : queriesWithHit > 0,
            stage2HitRate : replayed.length > 0 ? queriesWithHit / replayed.length : 0,
            bestRank,
            queries       : replayed
        };
    } finally {
        if (db) {
            try { db.close(); } catch {}
        }
    }
}
