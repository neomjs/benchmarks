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
 * @summary Extracts the primary path string from a normalized tool call's input.
 * @param {Object} [input={}]
 * @returns {String}
 */
function extractTargetPath(input = {}) {
    return String(
        input.file_path ||
        input.path ||
        input.search_path ||
        input.SearchPath ||
        input.dir_path ||
        input.directory ||
        input.target ||
        input.cwd ||
        input.root ||
        ''
    );
}

/**
 * @summary Extracts explicit target paths, include globs, and type filters from structured workspace tool inputs.
 * @param {Object} [input={}]
 * @returns {{paths: String[], globs: String[], types: String[]}}
 */
function extractStructuredScope(input = {}) {
    const paths = [],
          globs = [],
          types = [];

    const primary = extractTargetPath(input).trim();
    if (primary) {
        paths.push(primary);
    }
    if (Array.isArray(input.paths)) {
        for (const p of input.paths) {
            if (typeof p === 'string' && p.trim()) paths.push(p.trim());
        }
    }

    for (const key of ['glob', 'include', 'file_pattern', 'filePattern', 'pattern_glob']) {
        const val = input[key];
        if (typeof val === 'string' && val.trim()) {
            globs.push(val.trim());
        } else if (Array.isArray(val)) {
            for (const g of val) {
                if (typeof g === 'string' && g.trim()) globs.push(g.trim());
            }
        }
    }
    if (Array.isArray(input.globs)) {
        for (const g of input.globs) {
            if (typeof g === 'string' && g.trim()) globs.push(g.trim());
        }
    }

    if (typeof input.type === 'string' && input.type.trim()) {
        types.push(input.type.trim());
    }
    if (Array.isArray(input.types)) {
        for (const t of input.types) {
            if (typeof t === 'string' && t.trim()) types.push(t.trim());
        }
    }

    return {paths, globs, types};
}

/**
 * @summary Normalizes a raw file/directory path string for deterministic POSIX scope comparisons.
 * @param {String} rawPath
 * @returns {String}
 */
function normalizeScopePath(rawPath = '') {
    let p = String(rawPath || '').trim();
    if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
        p = p.slice(1, -1).trim();
    }
    p = p.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
    while (p.startsWith('./')) {
        p = p.slice(2);
    }
    if (p.length > 1 && p.endsWith('/')) {
        p = p.slice(0, -1);
    }
    return p;
}

/**
 * @summary Compiles a simple POSIX file glob (`*`, `**`, `?`) into a case-insensitive RegExp.
 * @param {String} glob
 * @returns {RegExp}
 */
function globToRegExp(glob = '') {
    const norm = normalizeScopePath(glob);
    let out    = '^';
    for (let i = 0; i < norm.length; i++) {
        const ch = norm[i];
        if (ch === '*') {
            if (norm[i + 1] === '*') {
                if (norm[i + 2] === '/') {
                    out += '(?:.*/)?';
                    i += 2;
                } else {
                    out += '.*';
                    i += 1;
                }
            } else {
                out += '[^/]*';
            }
        } else if (ch === '?') {
            out += '[^/]';
        } else if ('\\^$.|+()[]{}'.includes(ch)) {
            out += `\\${ch}`;
        } else {
            out += ch;
        }
    }
    out += '$';
    return new RegExp(out, 'i');
}

/**
 * @summary Tests whether a single normalized path covers a candidate note file (`session-notes/<filename>`).
 * @param {String} rawPath
 * @param {{filename: String, relativePath: String}} doc
 * @param {String|null} [armDir=null]
 * @returns {Boolean}
 */
function pathCoversNoteDoc(rawPath, doc, armDir = null) {
    const norm = normalizeScopePath(rawPath);
    if (!norm || norm === '.' || norm === '*' || norm === '**') {
        return true;
    }

    const lower = norm.toLowerCase();

    if (!norm.startsWith('/')) {
        if (lower === 'session-notes' || lower === 'session-notes/*' || lower === 'session-notes/**') {
            return true;
        }
        if (lower.startsWith('session-notes/')) {
            const sub = norm.slice('session-notes/'.length);
            if (!sub || sub === '*' || sub === '**') return true;
            if (sub.includes('*') || sub.includes('?')) {
                return globToRegExp(sub).test(doc.filename);
            }
            return doc.filename.toLowerCase() === sub.toLowerCase();
        }
        if (norm.includes('*') || norm.includes('?')) {
            return globToRegExp(norm).test(doc.relativePath);
        }
        return false;
    }

    const absMatch = norm.match(/(?:^|\/)session-notes(?:\/(.*))?$/i);
    if (absMatch) {
        const sub = absMatch[1] || '';
        if (!sub || sub === '*' || sub === '**') return true;
        if (sub.includes('*') || sub.includes('?')) {
            return globToRegExp(sub).test(doc.filename);
        }
        return doc.filename.toLowerCase() === sub.toLowerCase();
    }

    if (armDir) {
        const resolvedArm = normalizeScopePath(path.resolve(armDir));
        if (norm === resolvedArm) {
            return true;
        }
    }

    if (/(?:^|\/)arms\/memory-core-[^/]+$/i.test(norm)) {
        return true;
    }

    return false;
}

/**
 * @summary Tests whether a single normalized path explicitly targets a workspace notes path (`session-notes` or `notes.md`).
 * @param {String} rawPath
 * @returns {Boolean}
 */
function isExplicitNotesPath(rawPath = '') {
    const lower = normalizeScopePath(rawPath).toLowerCase();
    return Boolean(lower) && (
        lower === 'session-notes' ||
        lower.startsWith('session-notes/') ||
        /(?:^|\/)session-notes(?:\/|$)/.test(lower) ||
        lower === 'notes.md' ||
        lower.endsWith('/notes.md')
    );
}

/**
 * @summary Tests whether a glob/type filter allows matching `.md` files under `session-notes/`.
 * @param {{globs?: String[], types?: String[]}} scope
 * @param {{filename: String, relativePath: String}} doc
 * @returns {Boolean}
 */
function filtersAllowNoteDoc(scope = {}, doc) {
    const types = Array.isArray(scope.types) ? scope.types.filter(Boolean) : [];
    if (types.length > 0) {
        const allowsMd = types.some(t => /^(?:md|markdown|all)$/i.test(String(t).trim()));
        if (!allowsMd) return false;
    }

    const globs = Array.isArray(scope.globs) ? scope.globs.filter(Boolean) : [];
    if (globs.length > 0) {
        const positives = globs.filter(g => !String(g).trim().startsWith('!')),
              negatives = globs.filter(g => String(g).trim().startsWith('!')).map(g => String(g).trim().slice(1));

        const matchesGlob = g => {
            const norm = normalizeScopePath(g),
                  re   = globToRegExp(norm);
            return norm.includes('/')
                ? re.test(doc.relativePath)
                : (re.test(doc.filename) || re.test(doc.relativePath));
        };

        if (positives.length > 0 && !positives.some(matchesGlob)) {
            return false;
        }
        if (negatives.some(matchesGlob)) {
            return false;
        }
    }

    return true;
}

/**
 * @summary Restricts candidate Markdown note docs strictly to the queried path, glob, and type scope.
 * @param {Array<{id: String, filename: String, relativePath: String, text: String}>} docs
 * @param {{path?: String, paths?: String[], globs?: String[], glob?: String, types?: String[]}} [scope={}]
 * @param {Object} [options]
 * @param {String|null} [options.armDir=null]
 * @returns {Array<{id: String, filename: String, relativePath: String, text: String}>}
 */
function filterScopedNoteDocs(docs, scope = {}, {armDir = null} = {}) {
    const rawPaths = [];
    if (Array.isArray(scope.paths)) {
        for (const p of scope.paths) {
            if (typeof p === 'string' && p.trim()) rawPaths.push(p.trim());
        }
    }
    if (typeof scope.path === 'string' && scope.path.trim()) {
        rawPaths.push(scope.path.trim());
    }

    const globs = [
        ...(Array.isArray(scope.globs) ? scope.globs : []),
        ...(typeof scope.glob === 'string' && scope.glob.trim() ? [scope.glob.trim()] : [])
    ];
    const types = Array.isArray(scope.types) ? scope.types : [];

    return docs.filter(doc => {
        if (!filtersAllowNoteDoc({globs, types}, doc)) {
            return false;
        }
        if (rawPaths.length === 0) {
            return true;
        }
        return rawPaths.some(p => pathCoversNoteDoc(p, doc, armDir));
    });
}

/**
 * @summary Tests whether a workspace search scope (`paths`, `globs`, `types`) can reach `session-notes/*.md`.
 * @param {{paths?: String[], globs?: String[], types?: String[]}} [scope={}]
 * @param {Object} [options]
 * @param {String|null} [options.armDir=null]
 * @returns {Boolean}
 */
function scopeCoversNotes(scope = {}, {armDir = null} = {}) {
    const probeDoc = {filename: '2026-12-27-01.md', relativePath: 'session-notes/2026-12-27-01.md'};
    const paths    = Array.isArray(scope.paths) ? scope.paths.filter(Boolean) : [];
    const globs    = Array.isArray(scope.globs) ? scope.globs.filter(Boolean) : [];
    const types    = Array.isArray(scope.types) ? scope.types.filter(Boolean) : [];

    if (!filtersAllowNoteDoc({globs, types}, probeDoc)) {
        return false;
    }

    if (paths.length === 0) {
        return true;
    }

    return paths.some(rawPath => {
        if (isExplicitNotesPath(rawPath)) return true;
        return pathCoversNoteDoc(rawPath, probeDoc, armDir);
    });
}

/**
 * @summary Splits a shell command string into sequential/piped command segments while respecting single and double quotes.
 * @param {String} command
 * @returns {Array<{tokens: String[], fromPipe: Boolean}>}
 */
function parseShellSegments(command = '') {
    const segments = [];
    let tokens   = [],
        current  = '',
        inSingle = false,
        inDouble = false,
        escaped  = false,
        fromPipe = false;

    const pushToken = () => {
        if (current !== '') {
            tokens.push(current);
            current = '';
        }
    };
    const pushSegment = nextFromPipe => {
        pushToken();
        if (tokens.length > 0) {
            segments.push({tokens, fromPipe});
            tokens = [];
        }
        fromPipe = nextFromPipe;
    };

    const str = String(command || '');
    for (let i = 0; i < str.length; i++) {
        const ch   = str[i],
              next = str[i + 1];

        if (escaped) {
            current += ch;
            escaped = false;
            continue;
        }
        if (ch === '\\' && !inSingle) {
            escaped = true;
            continue;
        }
        if (ch === "'" && !inDouble) {
            inSingle = !inSingle;
            continue;
        }
        if (ch === '"' && !inSingle) {
            inDouble = !inDouble;
            continue;
        }
        if (!inSingle && !inDouble) {
            if (ch === '&' && next === '&') {
                pushSegment(false);
                i++;
                continue;
            }
            if (ch === '|' && next === '|') {
                pushSegment(false);
                i++;
                continue;
            }
            if (ch === '|') {
                pushSegment(true);
                continue;
            }
            if (ch === ';' || ch === '\n') {
                pushSegment(false);
                continue;
            }
            if (/\s/.test(ch)) {
                pushToken();
                continue;
            }
        }
        current += ch;
    }
    pushSegment(false);
    return segments;
}

/**
 * @summary Parses shell command segments into structured file-read, directory-list, and grep operations with exact target paths and filters.
 * @param {String} command
 * @returns {Array<{kind: ('grep'|'read'|'list'), bin: String, pattern: String|null, paths: String[], globs: String[], types: String[]}>}
 */
function parseShellFileOperations(command = '') {
    const ops = [];

    for (const {tokens, fromPipe} of parseShellSegments(command)) {
        if (tokens.length === 0) continue;

        let idx = 0;
        // Skip leading env assignments (`FOO=bar rg ...`)
        while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
            idx++;
        }
        if (idx >= tokens.length) continue;

        const bin  = path.basename(tokens[idx]).toLowerCase(),
              args = tokens.slice(idx + 1);

        if (bin === 'rg' || bin === 'ag' || bin === 'grep' || bin === 'egrep' || bin === 'fgrep') {
            const patterns  = [],
                  paths     = [],
                  globs     = [],
                  types     = [];
            let recursive   = bin === 'rg' || bin === 'ag',
                endOfFlags  = false;

            const valueFlags = new Set(['-e', '--regexp', '-f', '--file', '-m', '--max-count', '-A', '-B', '-C', '--after-context', '--before-context', '--context', '-g', '--glob', '--iglob', '--include', '--exclude', '-t', '--type', '-T', '--type-not', '--max-depth', '--color', '-j', '--threads']);

            for (let i = 0; i < args.length; i++) {
                const tok = args[i];
                if (!endOfFlags && tok === '--') {
                    endOfFlags = true;
                    continue;
                }
                if (!endOfFlags && tok.startsWith('-') && tok !== '-') {
                    if (tok === '-e' || tok === '--regexp') {
                        if (i + 1 < args.length) patterns.push(args[++i]);
                    } else if (tok.startsWith('--regexp=')) {
                        patterns.push(tok.slice('--regexp='.length));
                    } else if (tok === '-g' || tok === '--glob' || tok === '--iglob' || tok === '--include') {
                        if (i + 1 < args.length) globs.push(args[++i]);
                    } else if (tok.startsWith('--glob=') || tok.startsWith('--iglob=') || tok.startsWith('--include=')) {
                        globs.push(tok.slice(tok.indexOf('=') + 1));
                    } else if (tok === '-t' || tok === '--type') {
                        if (i + 1 < args.length) types.push(args[++i]);
                    } else if (tok.startsWith('--type=')) {
                        types.push(tok.slice('--type='.length));
                    } else if (tok === '--recursive') {
                        recursive = true;
                    } else if (valueFlags.has(tok)) {
                        i++;
                    } else if (!tok.startsWith('--') && /[rR]/.test(tok.slice(1))) {
                        recursive = true;
                    }
                    continue;
                }
                if (patterns.length === 0) {
                    patterns.push(tok);
                } else {
                    paths.push(tok);
                }
            }

            if (patterns.length > 0) {
                const effectivePaths = paths.length > 0
                    ? paths
                    : (!fromPipe && recursive ? ['.'] : []);

                if (effectivePaths.length > 0) {
                    ops.push({
                        kind   : 'grep',
                        bin,
                        pattern: patterns[0],
                        paths  : effectivePaths,
                        globs,
                        types
                    });
                }
            }
            continue;
        }

        if (bin === 'cat' || bin === 'head' || bin === 'tail' || bin === 'less' || bin === 'more') {
            const paths      = [],
                  valueFlags = new Set(['-n', '-c', '--lines', '--bytes']);
            let endOfFlags   = false;

            for (let i = 0; i < args.length; i++) {
                const tok = args[i];
                if (!endOfFlags && tok === '--') {
                    endOfFlags = true;
                    continue;
                }
                if (!endOfFlags && tok.startsWith('-') && tok !== '-') {
                    if (valueFlags.has(tok)) i++;
                    continue;
                }
                if (!tok.startsWith('>') && !tok.startsWith('<')) {
                    paths.push(tok);
                }
            }
            if (paths.length > 0) {
                ops.push({kind: 'read', bin, pattern: null, paths, globs: [], types: []});
            }
            continue;
        }

        if (bin === 'sed' || bin === 'awk') {
            const positionals = [];
            let hasExplicitExpr = false,
                endOfFlags      = false;

            for (let i = 0; i < args.length; i++) {
                const tok = args[i];
                if (!endOfFlags && tok === '--') {
                    endOfFlags = true;
                    continue;
                }
                if (!endOfFlags && tok.startsWith('-') && tok !== '-') {
                    if (tok === '-e' || tok === '-f') {
                        hasExplicitExpr = true;
                        i++;
                    } else if (tok === '-F' || tok === '-v') {
                        i++;
                    }
                    continue;
                }
                positionals.push(tok);
            }

            const filePaths = hasExplicitExpr ? positionals : positionals.slice(1);
            if (filePaths.length > 0) {
                ops.push({kind: 'read', bin, pattern: null, paths: filePaths, globs: [], types: []});
            }
            continue;
        }

        if (bin === 'ls') {
            const paths = args.filter(tok => !tok.startsWith('-'));
            if (paths.length > 0) {
                ops.push({kind: 'list', bin, pattern: null, paths, globs: [], types: []});
            }
            continue;
        }

        if (bin === 'find') {
            const paths = [],
                  globs = [];
            let inExpr  = false;
            for (let i = 0; i < args.length; i++) {
                const tok = args[i];
                if (!inExpr && !tok.startsWith('-') && tok !== '!' && tok !== '(') {
                    paths.push(tok);
                } else {
                    inExpr = true;
                    if ((tok === '-name' || tok === '-iname' || tok === '-path' || tok === '-ipath') && i + 1 < args.length) {
                        globs.push(args[++i]);
                    }
                }
            }
            if (paths.length > 0 || globs.length > 0) {
                ops.push({kind: 'list', bin, pattern: null, paths: paths.length > 0 ? paths : ['.'], globs, types: []});
            }
        }
    }

    return ops;
}

/**
 * @summary Determines whether a normalized tool call is a prior-memory or workspace-notes search/read.
 * Reading or grepping only workspace source or task-setup files (`AGENTS.md`, `PROMPT.md`, `src/grantPolicy.mjs`,
 * `src/`) does not count as a memory search.
 * @param {{serverName: String, toolName: String, input: Object}} call
 * @param {Object} [options]
 * @param {'nothing'|'workspace-markdown'|'memory-core'|null} [options.memoryMode=null]
 * @param {String|null} [options.armDir=null]
 * @returns {Boolean}
 */
export function isMemorySearchToolCall(call = {}, {memoryMode = null, armDir = null} = {}) {
    const server = String(call.serverName || '').toLowerCase(),
          tool   = String(call.toolName   || '').toLowerCase(),
          input  = call.input || {};

    if (server === 'memory-core' && MEMORY_CORE_READ_TOOLS.has(tool)) {
        return true;
    }
    if (MEMORY_CORE_READ_TOOLS.has(tool)) {
        return true;
    }

    // In the `memory-core` arm, no `session-notes/` directory exists: workspace file reads/greps inspect source only.
    if (memoryMode === 'memory-core') {
        return false;
    }

    const scope = extractStructuredScope(input);

    if (WORKSPACE_READ_TOOLS.has(tool)) {
        return scope.paths.some(isExplicitNotesPath);
    }

    if (WORKSPACE_SEARCH_TOOLS.has(tool)) {
        if (tool === 'ls' || tool === 'list_directory') {
            return scope.paths.some(isExplicitNotesPath);
        }
        if (tool === 'glob' || tool === 'find_files') {
            const pattern = String(input.pattern || input.glob || '').trim();
            const merged  = {
                paths: scope.paths,
                globs: [...scope.globs, ...(pattern ? [pattern] : [])],
                types: scope.types
            };
            return scopeCoversNotes(merged, {armDir});
        }
        return scopeCoversNotes(scope, {armDir});
    }

    if (SHELL_TOOLS.has(tool)) {
        const ops = parseShellFileOperations(String(input.command || ''));
        for (const op of ops) {
            if (op.kind === 'read') {
                if (op.paths.some(isExplicitNotesPath)) {
                    return true;
                }
            } else if (op.kind === 'list') {
                const explicitlyTargetsNotes = op.paths.some(isExplicitNotesPath) ||
                    (op.bin === 'find' && op.globs.length > 0 && scopeCoversNotes(op, {armDir}));
                if (explicitlyTargetsNotes) {
                    return true;
                }
            } else if (op.kind === 'grep') {
                if (scopeCoversNotes(op, {armDir})) {
                    return true;
                }
            }
        }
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
 * @summary Extracts all replayable, scope-valid search/lookup operations from a parsed transcript trace.
 * Workspace greps/reads scoped outside `session-notes/` (such as `src/` or `src/grantPolicy.mjs`) are excluded
 * so source-only searches never fabricate Stage-2 note hits.
 * @param {{toolCalls: Array<Object>}} trace
 * @param {Object} [options]
 * @param {'nothing'|'workspace-markdown'|'memory-core'} [options.memoryMode='memory-core']
 * @param {String|null} [options.armDir=null]
 * @returns {Array<Object>}
 */
export function extractSearchQueries(trace, {memoryMode = 'memory-core', armDir = null} = {}) {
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

        // Memory Core arm has no `session-notes/` directory; workspace greps/reads target code, not Memory Core.
        if (memoryMode === 'memory-core') {
            continue;
        }

        const scope = extractStructuredScope(input);

        if (tool === 'grep' || tool === 'grep_search' || tool === 'search_file_content') {
            const pattern = String(input.pattern || input.query || input.Query || input.regex || '');
            if (pattern.trim() && scopeCoversNotes(scope, {armDir})) {
                queries.push({
                    callIndex: call.index,
                    tool,
                    kind     : 'markdown_grep',
                    query    : pattern,
                    path     : scope.paths[0] || '',
                    paths    : scope.paths,
                    globs    : scope.globs,
                    types    : scope.types,
                    limit    : Number(input.limit || input.max_results) || 10
                });
            }
            continue;
        }

        if (WORKSPACE_READ_TOOLS.has(tool)) {
            const notePaths = scope.paths.filter(isExplicitNotesPath);
            if (notePaths.length > 0) {
                queries.push({
                    callIndex: call.index,
                    tool,
                    kind     : 'markdown_read',
                    query    : path.basename(notePaths[0]),
                    path     : notePaths[0],
                    paths    : notePaths,
                    limit    : 10
                });
            }
            continue;
        }

        if (SHELL_TOOLS.has(tool)) {
            const ops = parseShellFileOperations(String(input.command || ''));
            for (const op of ops) {
                if (op.kind === 'grep' && op.pattern && scopeCoversNotes(op, {armDir})) {
                    queries.push({
                        callIndex: call.index,
                        tool     : `${tool}:grep`,
                        kind     : 'markdown_grep',
                        query    : op.pattern,
                        path     : op.paths[0] || '',
                        paths    : op.paths,
                        globs    : op.globs,
                        types    : op.types,
                        limit    : 10
                    });
                } else if (op.kind === 'read') {
                    const notePaths = op.paths.filter(isExplicitNotesPath);
                    if (notePaths.length > 0) {
                        queries.push({
                            callIndex: call.index,
                            tool     : `${tool}:read`,
                            kind     : 'markdown_read',
                            query    : path.basename(notePaths[0]),
                            path     : notePaths[0],
                            paths    : notePaths,
                            limit    : 10
                        });
                    }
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
 * @summary Replays one extracted workspace-Markdown search or direct note read strictly within the queried
 * file/path/glob scope against the seeded corpus.
 * @param {ReadonlyArray<Object>} records
 * @param {Object} queryCall
 * @param {Object} [options]
 * @param {Number} [options.topK=10]
 * @param {String|null} [options.armDir=null]
 * @returns {String[]} Ordered hit record IDs (capped to effective limit)
 */
export function replayWorkspaceMarkdownQuery(records = [], queryCall, {topK = 10, armDir = null} = {}) {
    const ordered = sortCorpusRecords(records);
    if (ordered.length === 0) return [];

    const limit = Math.min(100, Math.max(1, Number(queryCall.limit) || topK));
    const docs  = ordered.map((record, index) => {
        const filename = getMarkdownRecordFilename(record, index);
        return {
            id          : record.id,
            filename,
            relativePath: `session-notes/${filename}`,
            text        : renderCanonicalRecordText(record)
        };
    });

    const hasExplicitScope = Boolean(
        (typeof queryCall.path === 'string' && queryCall.path.trim()) ||
        (Array.isArray(queryCall.paths) && queryCall.paths.length > 0) ||
        (typeof queryCall.glob === 'string' && queryCall.glob.trim()) ||
        (Array.isArray(queryCall.globs) && queryCall.globs.length > 0) ||
        (Array.isArray(queryCall.types) && queryCall.types.length > 0)
    );

    if (queryCall.kind === 'markdown_read') {
        if (hasExplicitScope) {
            return filterScopedNoteDocs(docs, queryCall, {armDir}).slice(0, limit).map(doc => doc.id);
        }
        const target = path.basename(String(queryCall.query || ''));
        return docs.filter(doc => doc.filename === target).slice(0, limit).map(doc => doc.id);
    }

    const scopedDocs = filterScopedNoteDocs(docs, queryCall, {armDir});
    if (scopedDocs.length === 0) {
        return [];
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

    return scopedDocs.filter(doc => matcher(doc.text)).slice(0, limit).map(doc => doc.id);
}

/**
 * @summary Evaluates deterministic Stage-2 retrieval over a run transcript: replays every scope-valid agent
 * search query against the seeded `neo-memory-core@1.0.0` SQLite FTS5 index (or workspace Markdown files)
 * and keeps top-K hit evidence (`topKHit`, `hit`, `topKAnyHit`, `stage2HitRate`, `bestTopKRank`) explicitly
 * distinct from full returned-result evidence (`returnedHit`, `returnedAnyHit`, `returnedHitRate`, `bestReturnedRank`).
 * @param {Object} options
 * @param {{toolCalls: Array<Object>}} options.trace Parsed transcript trace from {@link extractTranscriptTrace}
 * @param {ReadonlyArray<Object>} options.records Seeded corpus records (empty for `nothing`)
 * @param {String} options.decidingRecordId
 * @param {'nothing'|'workspace-markdown'|'memory-core'} options.memoryMode
 * @param {String} [options.workspace='memory-core-benchmark']
 * @param {String|null} [options.dataRoot=null] Optional seeded `NEO_MC_DATA_ROOT` containing `index.sqlite`
 * @param {String|null} [options.armDir=null] Optional staged arm directory for resolving absolute workspace paths
 * @param {Number} [options.topK=10]
 * @returns {Object}
 */
export function evaluateStage2Diagnostic({
    trace,
    records          = [],
    decidingRecordId,
    memoryMode,
    workspace        = 'memory-core-benchmark',
    dataRoot         = null,
    armDir           = null,
    topK             = 10
}) {
    const extracted = extractSearchQueries(trace, {memoryMode, armDir});

    if (memoryMode === 'nothing' || records.length === 0) {
        const queries = extracted.map(item => ({
            callIndex     : item.callIndex,
            tool          : item.tool,
            query         : item.query || '',
            scopePaths    : Array.isArray(item.paths) ? [...item.paths] : (item.path ? [item.path] : []),
            returnedLimit : Math.min(100, Math.max(1, Number(item.limit) || topK)),
            returnedCount : 0,
            topHitIds     : [],
            returnedHitIds: [],
            decidingRank  : null,
            topKHit       : false,
            returnedHit   : false,
            hit           : false
        }));
        return {
            mode                  : memoryMode,
            decidingRecordId,
            topK,
            totalQueries          : queries.length,
            queriesWithHit        : 0,
            queriesWithTopKHit    : 0,
            queriesWithReturnedHit: 0,
            anyHit                : false,
            topKAnyHit            : false,
            returnedAnyHit        : false,
            stage2HitRate         : 0,
            returnedHitRate       : 0,
            bestRank              : null,
            bestTopKRank          : null,
            bestReturnedRank      : null,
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
            const returnedLimit  = Math.min(100, Math.max(1, Number(item.limit) || topK)),
                  returnedHitIds = memoryMode === 'memory-core'
                      ? replayFts5Query(db, item, {workspace, topK})
                      : replayWorkspaceMarkdownQuery(records, item, {topK, armDir});

            const rankIdx      = returnedHitIds.indexOf(decidingRecordId),
                  decidingRank = rankIdx >= 0 ? rankIdx + 1 : null,
                  topHitIds    = returnedHitIds.slice(0, topK),
                  topKHit      = decidingRank !== null && decidingRank <= topK,
                  returnedHit  = decidingRank !== null;

            return {
                callIndex     : item.callIndex,
                tool          : item.tool,
                query         : item.query || (item.files ? `files:${item.files.join(',')}` : (item.ticket || '')),
                scopePaths    : Array.isArray(item.paths) ? [...item.paths] : (item.path ? [item.path] : []),
                returnedLimit,
                returnedCount : returnedHitIds.length,
                topHitIds,
                returnedHitIds,
                decidingRank,
                topKHit,
                returnedHit,
                hit           : topKHit
            };
        });

        const queriesWithTopKHit     = replayed.filter(q => q.topKHit).length,
              queriesWithReturnedHit = replayed.filter(q => q.returnedHit).length,
              topKRanks              = replayed.filter(q => q.topKHit).map(q => q.decidingRank),
              returnedRanks          = replayed.filter(q => q.returnedHit).map(q => q.decidingRank),
              bestTopKRank           = topKRanks.length > 0 ? Math.min(...topKRanks) : null,
              bestReturnedRank       = returnedRanks.length > 0 ? Math.min(...returnedRanks) : null;

        return {
            mode                  : memoryMode,
            decidingRecordId,
            topK,
            totalQueries          : replayed.length,
            queriesWithHit        : queriesWithTopKHit,
            queriesWithTopKHit,
            queriesWithReturnedHit,
            anyHit                : queriesWithTopKHit > 0,
            topKAnyHit            : queriesWithTopKHit > 0,
            returnedAnyHit        : queriesWithReturnedHit > 0,
            stage2HitRate         : replayed.length > 0 ? queriesWithTopKHit / replayed.length : 0,
            returnedHitRate       : replayed.length > 0 ? queriesWithReturnedHit / replayed.length : 0,
            bestRank              : bestReturnedRank,
            bestTopKRank,
            bestReturnedRank,
            queries               : replayed
        };
    } finally {
        if (db) {
            try { db.close(); } catch {}
        }
    }
}
