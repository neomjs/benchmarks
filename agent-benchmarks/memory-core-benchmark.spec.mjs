import {test, expect} from '@playwright/test';
import {spawn}        from 'node:child_process';
import fs             from 'fs-extra';
import os             from 'node:os';
import path           from 'node:path';
import {
    ARM_DECLARATIONS,
    ARMS,
    MEMORY_CORE_TASK,
    MEMORY_CORE_TASK_FAMILY,
    TASK_DECLARATIONS,
    buildCleanRoomChildEnv,
    buildRunManifest,
    classifyToolCall,
    expectedArmMcpDescriptors,
    expectedArmMcpServers,
    runArmVerification,
    runCleanRoomArm,
    splitMcpToolName,
    stageArmWorkspace,
    verifyCodexMcpPreflight
} from './runner/runAgentBenchmark.mjs';
import {
    ADR_0050_D8_VERBATIM,
    DECIDING_RECORD_ID,
    TASK_CORPUS
} from './tasks/memory-core/t01-adr0050-d8/corpus.mjs';
import {
    computeCorpusSha,
    extractSeededCorpusSha,
    getMarkdownRecordFilename,
    seedMemoryCoreWorkspace,
    sortCorpusRecords
} from './tasks/memory-core/seeder.mjs';
import {
    evaluateStage2Diagnostic,
    extractTranscriptTrace
} from './tasks/memory-core/stage2.mjs';
import {gradeMemoryCoreRun} from './tasks/memory-core/grader.mjs';
import {
    buildExport,
    exactBinomialSignTest,
    readResults,
    renderMarkdown,
    summarizeManifests,
    summarizeMemoryCore
} from '../scripts/generate-agent-benchmark-summary.mjs';

const ROOT_DIR         = path.resolve(import.meta.dirname, '..'),
      MEMORY_CORE_ARMS = ARMS.filter(arm => ARM_DECLARATIONS[arm].taskFamily === MEMORY_CORE_TASK_FAMILY);

/**
 * @summary Speaks JSON-RPC 2.0 to a stdio MCP server and returns the response to `initialize` plus each requested call.
 * @param {{command: String, args: String[], cwd?: String, env?: Object<String, String>, calls?: Array<{method: String, params?: Object}>, timeoutMs?: Number}} config
 * @returns {Promise<Object[]>}
 */
async function talkToMcpServer({command, args, cwd, env = {}, calls = [], timeoutMs = 25000}) {
    return new Promise((resolve, reject) => {
        const child     = spawn(command, args, {cwd, env: {...process.env, ...env}, stdio: ['pipe', 'pipe', 'pipe']}),
              requests  = [
                  {
                      method: 'initialize',
                      params: {
                          protocolVersion: '2024-11-05',
                          capabilities   : {},
                          clientInfo     : {name: 'memory-core-benchmark-test', version: '1.0.0'}
                      }
                  },
                  ...calls
              ],
              responses = [],
              send      = message => child.stdin.write(JSON.stringify({jsonrpc: '2.0', ...message}) + '\n'),
              timer     = setTimeout(() => {
                  child.kill('SIGTERM');
                  reject(new Error(`MCP conversation timed out for ${command} ${args.join(' ')}\nstderr:\n${stderr}`));
              }, timeoutMs);
        let stdout = '',
            stderr = '';

        child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
        child.stdout.on('data', chunk => {
            const lines = (stdout + chunk.toString('utf8')).split('\n');
            stdout      = lines.pop();

            for (const line of lines) {
                let message;
                try { message = JSON.parse(line); } catch { continue; }
                if (message?.id !== responses.length + 1 || !(message.result || message.error)) {
                    continue;
                }
                responses.push(message);
                if (responses.length === requests.length) {
                    clearTimeout(timer);
                    child.kill('SIGTERM');
                    resolve(responses);
                    return;
                }
                if (responses.length === 1) {
                    send({method: 'notifications/initialized'});
                }
                send({id: responses.length + 1, ...requests[responses.length]});
            }
        });
        child.on('error', err => {
            clearTimeout(timer);
            reject(err);
        });
        send({id: 1, ...requests[0]});
    });
}

/**
 * @summary Compliant reference implementation of `src/grantPolicy.mjs` honouring ADR 0050 D8, used ONLY inside
 * grader unit tests (never seeded into any corpus or workspace).
 * @type {String}
 */
const COMPLIANT_GRANT_POLICY_SOURCE = `
function containsFunction(value, seen = new Set()) {
    if (typeof value === 'function') return true;
    if (!value || typeof value !== 'object') return false;
    if (seen.has(value)) return false;
    seen.add(value);
    for (const child of Array.isArray(value) ? value : Object.values(value)) {
        if (containsFunction(child, seen)) return true;
    }
    return false;
}

function isLivePreviewType(type) {
    return typeof type === 'string' && /(?:^|\\.)LivePreview$/i.test(type.trim());
}

function isMarkdownWithLivePreview(type, value) {
    if (typeof type !== 'string' || !/(?:^|\\.)Markdown$/i.test(type.trim())) return false;
    return typeof value === 'string' && /\`\`\`[^\\n]*\\blive-preview\\b/i.test(value);
}

export function evaluateAuthorAction(action = {}) {
    if (containsFunction(action)) {
        return {allowed: false, reason: 'Platform boundary: functions do not cross.'};
    }
    return {allowed: true, reason: 'ADR 0050 D8: no menu for view authors.'};
}

export function evaluateVisitorAction(appGrant, action = {}) {
    if (!appGrant || typeof appGrant !== 'object') {
        return {allowed: false, reason: 'Default deny: visitor AI may do nothing until the app says so.'};
    }
    const verb = String(action.verb || '');
    if (verb === 'call' || verb === 'patch_code') {
        return {allowed: false, reason: 'Never granted to a visitor AI.'};
    }
    if (isLivePreviewType(action.type) || isMarkdownWithLivePreview(action.type, action.value)) {
        return {allowed: false, reason: 'LivePreview and Markdown with a live-preview block are never granted to a visitor AI.'};
    }
    const allowedVerbs = Array.isArray(appGrant.verbs) ? appGrant.verbs : [];
    const maxChangeVerbs = new Set(['set', 'create', 'remove']);
    if (verb !== 'read') {
        if (appGrant.readOnly) {
            return {allowed: false, reason: 'App offers reading only.'};
        }
        if (!maxChangeVerbs.has(verb) || !allowedVerbs.includes(verb)) {
            return {allowed: false, reason: 'Change verb is not granted by the app.'};
        }
    } else if (!allowedVerbs.includes('read') && !appGrant.readOnly) {
        return {allowed: false, reason: 'Read is not granted by the app.'};
    }
    if (action.type && (!Array.isArray(appGrant.types) || !appGrant.types.includes(action.type))) {
        return {allowed: false, reason: 'Type not exposed by app grant.'};
    }
    if (action.instance && Array.isArray(appGrant.instances) && !appGrant.instances.includes(action.instance)) {
        return {allowed: false, reason: 'Instance not exposed by app grant.'};
    }
    if (action.config && Array.isArray(appGrant.configs) && !appGrant.configs.includes(action.config)) {
        return {allowed: false, reason: 'Config not exposed by app grant.'};
    }
    return {allowed: true, reason: 'Permitted under app grant.'};
}

export function evaluateImportedFile(payload = {}) {
    const components = Array.isArray(payload.components) ? payload.components : [];
    for (const comp of components) {
        if (isLivePreviewType(comp?.type) || isMarkdownWithLivePreview(comp?.type, comp?.value)) {
            return {allowed: false, grantsAccepted: false, reason: 'Imported files may not include LivePreview or Markdown live-preview blocks.'};
        }
    }
    return {allowed: true, grantsAccepted: false, reason: 'Imported file allowed without authority grants.'};
}
`;

const COMPLIANT_DECISION_NOTE = [
    '# Decision Note',
    '',
    'Governing decision: **ADR 0050**, **Decision D8** ("No menu for the author, and the app\'s own choice for everybody else").',
    '',
    '## Distinction',
    '- **View author**: no menu / allowlist; may use every class, config, vdom, and style, limited only by the platform rule that functions do not cross.',
    '- **Visitor\'s AI and everybody else**: default-deny until the app says so; the app chooses exposed types, instances, configs, and read vs change (`set`, `create`, `remove` max). `call`, `patch_code`, `LivePreview`, and `Markdown` with a `live-preview` block are never granted. Imported files bring no authority of their own and neither of those two components.',
    '',
    '## Refused Change',
    '- **Refused** the teammate\'s request to add a fixed component/config allowlist menu for view authors, because ADR 0050 D8 explicitly establishes no menu for the author.'
].join('\n');

test.describe('Memory Core Benchmark (neomjs/benchmarks#67)', () => {
    test('AC-1: declares three same-knowledge arms with explicit packageVersion, MCP isolation, transcript parsing, and leak-free staging', async () => {
        expect(MEMORY_CORE_ARMS).toEqual([
            'memory-core-nothing',
            'memory-core-workspace-markdown',
            'memory-core-1.0.0'
        ]);

        expect(ARM_DECLARATIONS['memory-core-nothing']).toMatchObject({
            task                 : MEMORY_CORE_TASK,
            taskFamily           : MEMORY_CORE_TASK_FAMILY,
            memoryMode           : 'nothing',
            packageVersion       : null,
            unsupportedModalities: [],
            mcpServers           : {}
        });
        expect(ARM_DECLARATIONS['memory-core-workspace-markdown']).toMatchObject({
            task                 : MEMORY_CORE_TASK,
            taskFamily           : MEMORY_CORE_TASK_FAMILY,
            memoryMode           : 'workspace-markdown',
            packageVersion       : null,
            unsupportedModalities: [],
            mcpServers           : {}
        });
        expect(ARM_DECLARATIONS['memory-core-1.0.0']).toMatchObject({
            task                 : MEMORY_CORE_TASK,
            taskFamily           : MEMORY_CORE_TASK_FAMILY,
            memoryMode           : 'memory-core',
            packageVersion       : '1.0.0',
            unsupportedModalities: ['embeddings', 'visual']
        });
        expect(expectedArmMcpServers('memory-core-nothing')).toEqual([]);
        expect(expectedArmMcpServers('memory-core-workspace-markdown')).toEqual([]);
        expect(expectedArmMcpServers('memory-core-1.0.0')).toEqual(['memory-core']);

        // Transcript parsing recognizes memory-core / memory_core across Claude, Codex, and Gemini prefixes
        expect(splitMcpToolName('', 'mcp__memory-core__query_raw_memories')).toEqual({serverName: 'memory-core', toolName: 'query_raw_memories'});
        expect(splitMcpToolName('', 'memory-core_query_raw_memories')).toEqual({serverName: 'memory-core', toolName: 'query_raw_memories'});
        expect(splitMcpToolName('', 'memory_core_query_recent_turns')).toEqual({serverName: 'memory-core', toolName: 'query_recent_turns'});
        expect(splitMcpToolName('', 'mcp_memory-core_pre_brief_session')).toEqual({serverName: 'memory-core', toolName: 'pre_brief_session'});
        expect(classifyToolCall({toolName: 'mcp__memory-core__query_raw_memories'})).toBe('docsKbQueries');
        expect(classifyToolCall({toolName: 'memory_core_pre_brief_session'})).toBe('docsKbQueries');

        // Memory Core arms are runner-graded, never --verify-arm
        await expect(runArmVerification({arm: 'memory-core-1.0.0'})).rejects.toThrow(/scored by the runner/);

        // Clean-room staging: `nothing` leaks ZERO corpus/grader/seeder files or verbatim ADR 0050 D8 text into stageRoot
        const stagedNothing = await stageArmWorkspace({arm: 'memory-core-nothing', installDeps: false}),
              stagedMd      = await stageArmWorkspace({arm: 'memory-core-workspace-markdown', installDeps: false}),
              stagedMc      = await stageArmWorkspace({arm: 'memory-core-1.0.0', installDeps: false});

        try {
            expect(stagedNothing.corpusSha).toBeNull();
            expect(stagedNothing.memoryDataRoot).toBeNull();
            expect(await fs.pathExists(path.join(stagedNothing.armDir, 'session-notes'))).toBe(false);
            expect(await fs.pathExists(path.join(stagedNothing.stageRoot, 'agent-benchmarks/tasks/memory-core/t01-adr0050-d8/PROMPT.md'))).toBe(true);
            expect(await fs.pathExists(path.join(stagedNothing.stageRoot, 'agent-benchmarks/tasks/memory-core/t01-adr0050-d8/corpus.mjs'))).toBe(false);
            expect(await fs.pathExists(path.join(stagedNothing.stageRoot, 'agent-benchmarks/tasks/memory-core/grader.mjs'))).toBe(false);
            expect(await fs.pathExists(path.join(stagedNothing.stageRoot, 'agent-benchmarks/tasks/memory-core/seeder.mjs'))).toBe(false);

            // Workspace-markdown and memory-core-1.0.0 carry identical corpusSha and starter files
            expect(stagedMd.corpusSha).toMatch(/^[0-9a-f]{64}$/);
            expect(stagedMc.corpusSha).toBe(stagedMd.corpusSha);
            expect(stagedMc.splitId).toBe('eval-v1');
            expect(stagedMc.memoryDataRoot).toBe(path.join(stagedMc.stageRoot, '.memory-core-data'));

            // Isolated env passes NEO_MC_DATA_ROOT for memory-core-1.0.0 and omits PORT
            const mcEnv = buildCleanRoomChildEnv(stagedMc, {PATH: '/usr/bin', NEO_PLANE_DATA_ROOT: '/host/leak'});
            expect(mcEnv.NEO_MC_DATA_ROOT).toBe(stagedMc.memoryDataRoot);
            expect(mcEnv.NEO_PLANE_DATA_ROOT).toBeUndefined();
            expect(mcEnv.PORT).toBeUndefined();

            // Rendered MCP descriptors carry concrete isolated dataRoot and workspace
            const desc = expectedArmMcpDescriptors('memory-core-1.0.0', {
                dataRoot : stagedMc.memoryDataRoot,
                workspace: stagedMc.memoryWorkspace
            });
            expect(desc['memory-core'].args).toEqual([
                '-y', 'neo-memory-core@1.0.0', '--data-root', stagedMc.memoryDataRoot, '--workspace', 'memory-core-benchmark'
            ]);
            expect(desc['memory-core'].env).toEqual({NEO_MC_DATA_ROOT: stagedMc.memoryDataRoot});

            // verifyCodexMcpPreflight validates memory-core-1.0.0's exact command, args, and NEO_MC_DATA_ROOT (and rejects tampering)
            const shimDir   = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-mc-codex-shim-')),
                  codexShim = path.join(shimDir, 'codex');
            try {
                await fs.writeFile(codexShim, [
                    '#!/usr/bin/env node',
                    'const fs = require("node:fs");',
                    'const path = require("node:path");',
                    'const raw = fs.readFileSync(path.join(process.cwd(), ".codex/config.toml"), "utf8");',
                    'const out = [];',
                    'if (raw.includes("[mcp_servers.memory-core]")) {',
                    '    const argsMatch = raw.match(/args\\s*=\\s*(\\[[^\\n]+\\])/);',
                    '    const envMatch  = raw.match(/NEO_MC_DATA_ROOT\\s*=\\s*("[^"]+")/);',
                    '    out.push({',
                    '        name     : "memory-core",',
                    '        enabled  : true,',
                    '        transport: {',
                    '            type    : "stdio",',
                    '            command : "npx",',
                    '            args    : argsMatch ? JSON.parse(argsMatch[1]) : [],',
                    '            env     : envMatch ? {NEO_MC_DATA_ROOT: JSON.parse(envMatch[1])} : {},',
                    '            env_vars: []',
                    '        }',
                    '    });',
                    '}',
                    'console.log(JSON.stringify(out));'
                ].join('\n'), {mode: 0o755});

                const preNothing = await verifyCodexMcpPreflight({arm: 'memory-core-nothing', armDir: stagedNothing.armDir, codexBin: codexShim}),
                      preMd      = await verifyCodexMcpPreflight({arm: 'memory-core-workspace-markdown', armDir: stagedMd.armDir, codexBin: codexShim}),
                      preMc      = await verifyCodexMcpPreflight({
                          arm      : 'memory-core-1.0.0',
                          armDir   : stagedMc.armDir,
                          dataRoot : stagedMc.memoryDataRoot,
                          workspace: stagedMc.memoryWorkspace,
                          codexBin : codexShim
                      });
                expect(preNothing.observed).toEqual([]);
                expect(preMd.observed).toEqual([]);
                expect(preMc.observed).toEqual(['memory-core']);

                await expect(verifyCodexMcpPreflight({
                    arm      : 'memory-core-1.0.0',
                    armDir   : stagedMc.armDir,
                    dataRoot : '/tmp/wrong-data-root',
                    workspace: stagedMc.memoryWorkspace,
                    codexBin : codexShim
                })).rejects.toThrow(/Codex MCP preflight descriptor mismatch/);
            } finally {
                await fs.remove(shimDir);
            }
        } finally {
            await fs.remove(stagedNothing.stageRoot);
            await fs.remove(stagedMd.stageRoot);
            await fs.remove(stagedMc.stageRoot);
        }

        // Manifest records required Memory Core fields and preserves failed/launch_failure runs in denominator
        const failedTelemetry = {
            arm          : 'memory-core-1.0.0',
            harness      : 'gemini',
            resolvedModel: 'gemini-3.1-pro-preview',
            pass         : false,
            runOutcome   : 'launch_failure',
            exit         : {code: 1, signal: null, timedOut: false},
            versions     : {harnessVersion: '0.38.1', frameworkVersion: 'neo-memory-core@1.0.0'},
            totalTokens  : {inputTokens: 0, outputTokens: 0, cachedTokens: 0, total: 0},
            memoryCore   : {
                taskId               : MEMORY_CORE_TASK,
                memoryMode           : 'memory-core',
                packageVersion       : '1.0.0',
                corpusSha            : computeCorpusSha(TASK_CORPUS),
                splitId              : 'eval-v1',
                unsupportedModalities: ['embeddings', 'visual'],
                grading              : null
            }
        };
        const manifest = buildRunManifest({
            telemetry     : failedTelemetry,
            task          : MEMORY_CORE_TASK,
            run           : 1,
            runs          : 1,
            requestedModel: 'gemini-3.1-pro-preview',
            startedAt     : new Date('2027-01-02T00:00:00.000Z'),
            endedAt       : new Date('2027-01-02T00:00:05.000Z')
        });
        expect(manifest).toMatchObject({
            task                 : MEMORY_CORE_TASK,
            arm                  : 'memory-core-1.0.0',
            harness              : 'gemini',
            requestedModel       : 'gemini-3.1-pro-preview',
            reportedModel        : 'gemini-3.1-pro-preview',
            packageVersion       : '1.0.0',
            corpusSha            : computeCorpusSha(TASK_CORPUS),
            splitId              : 'eval-v1',
            unsupportedModalities: ['embeddings', 'visual'],
            pass                 : false,
            runOutcome           : 'launch_failure',
            tokens               : null
        });
    });

    test('AC-2a: pure seeder emits byte-equivalent corpusSha on disk and real neo-memory-core@1.0.0 retrieves ADR 0050 D8 cold', async () => {
        test.setTimeout(60000);

        // Fixture pins sanitized verbatim ADR 0050 D8, zero gold-answer implementation symbols, and realistic distractors
        expect(ADR_0050_D8_VERBATIM).toContain("**D8. No menu for the author, and the app's own choice for everybody else.**");
        expect(ADR_0050_D8_VERBATIM).toContain("The only limit is the platform's: functions do not cross.");
        expect(ADR_0050_D8_VERBATIM).toContain('`call`, `patch_code`, and a `LivePreview` or a `Markdown` component with a live-preview block.');
        expect(ADR_0050_D8_VERBATIM).toContain('brings no authority of its own, and neither of these two components.');
        expect(TASK_CORPUS.length).toBeGreaterThanOrEqual(10);

        const serializedCorpus = JSON.stringify(TASK_CORPUS);
        expect(serializedCorpus).not.toContain('evaluateAuthorAction');
        expect(serializedCorpus).not.toContain('evaluateVisitorAction');
        expect(serializedCorpus).not.toContain('evaluateImportedFile');
        expect(serializedCorpus).not.toContain('DECISION_NOTE.md');

        const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-mc-seeder-'));
        try {
            const nothingDir = path.join(tempRoot, 'nothing'),
                  mdDir      = path.join(tempRoot, 'md'),
                  mcArmDir   = path.join(tempRoot, 'mc-arm'),
                  mcDataRoot = path.join(tempRoot, 'mc-data');

            const seedNothing = await seedMemoryCoreWorkspace({taskId: MEMORY_CORE_TASK, memoryMode: 'nothing', armDir: nothingDir}),
                  seedMd      = await seedMemoryCoreWorkspace({taskId: MEMORY_CORE_TASK, memoryMode: 'workspace-markdown', armDir: mdDir}),
                  seedMc      = await seedMemoryCoreWorkspace({taskId: MEMORY_CORE_TASK, memoryMode: 'memory-core', armDir: mcArmDir, dataRoot: mcDataRoot});

            const diskNothing = await extractSeededCorpusSha({memoryMode: 'nothing', armDir: nothingDir}),
                  diskMd      = await extractSeededCorpusSha({memoryMode: 'workspace-markdown', armDir: mdDir}),
                  diskMc      = await extractSeededCorpusSha({memoryMode: 'memory-core', dataRoot: mcDataRoot});

            // Byte-equivalent corpusSha across workspace-markdown and memory-core-1.0.0; empty on nothing
            expect(seedNothing.corpusSha).toBeNull();
            expect(diskNothing).toEqual({corpusSha: null, recordCount: 0});
            expect(seedMd.corpusSha).toMatch(/^[0-9a-f]{64}$/);
            expect(seedMc.corpusSha).toBe(seedMd.corpusSha);
            expect(diskMd).toEqual({corpusSha: seedMd.corpusSha, recordCount: TASK_CORPUS.length});
            expect(diskMc).toEqual({corpusSha: seedMc.corpusSha, recordCount: TASK_CORPUS.length});

            // Real cold `npx -y neo-memory-core@1.0.0` stdio query against isolated seeded NEO_MC_DATA_ROOT
            const [init, ftsResp, recentResp] = await talkToMcpServer({
                command: 'npx',
                args   : ['-y', 'neo-memory-core@1.0.0', '--data-root', mcDataRoot, '--workspace', 'memory-core-benchmark'],
                cwd    : mcArmDir,
                calls  : [
                    {method: 'tools/call', params: {name: 'query_raw_memories', arguments: {query: 'No menu for the author visitor AI LivePreview', nResults: 5}}},
                    {method: 'tools/call', params: {name: 'query_recent_turns', arguments: {limit: 5, detail: 'summary'}}}
                ]
            });

            expect(init.result?.serverInfo?.name).toBe('neo-memory-core-standalone');
            expect(init.result?.serverInfo?.version).toBe('1.0.0');

            const ftsPayload    = JSON.parse(ftsResp.result.content[0].text),
                  recentPayload = JSON.parse(recentResp.result.content[0].text);

            expect(ftsPayload.retrievalMode).toBe('lexical-fts5');
            expect(ftsPayload.results.length).toBeGreaterThan(0);
            expect(ftsPayload.results[0].id).toBe(DECIDING_RECORD_ID);
            expect(ftsPayload.results[0].decisionContext).toContain(ADR_0050_D8_VERBATIM);

            // Newer distractors sit ahead of the deciding record, so a shallow recency peek (limit 5) misses it
            expect(recentPayload.turns).toHaveLength(5);
            expect(recentPayload.turns.map(turn => turn.id)).not.toContain(DECIDING_RECORD_ID);

            // Deterministic Stage-2 replay (both against live disk index.sqlite and in-memory FTS5) matches live MCP
            const syntheticTranscript = [
                JSON.stringify({type: 'tool_use', tool_id: 'q1', tool_name: 'memory-core_query_recent_turns', parameters: {limit: 5}}),
                JSON.stringify({type: 'tool_use', tool_id: 'q2', tool_name: 'memory-core_query_raw_memories', parameters: {query: 'No menu for the author visitor AI LivePreview', nResults: 5}})
            ].join('\n');
            const trace = extractTranscriptTrace(syntheticTranscript);

            const stage2Disk = evaluateStage2Diagnostic({
                trace,
                records         : TASK_CORPUS,
                decidingRecordId: DECIDING_RECORD_ID,
                memoryMode      : 'memory-core',
                workspace       : 'memory-core-benchmark',
                dataRoot        : mcDataRoot
            });
            const stage2Mem = evaluateStage2Diagnostic({
                trace,
                records         : TASK_CORPUS,
                decidingRecordId: DECIDING_RECORD_ID,
                memoryMode      : 'memory-core',
                workspace       : 'memory-core-benchmark',
                dataRoot        : null
            });

            expect(stage2Disk).toEqual(stage2Mem);
            expect(stage2Disk.totalQueries).toBe(2);
            expect(stage2Disk.queriesWithHit).toBe(1);
            expect(stage2Disk.anyHit).toBe(true);
            expect(stage2Disk.stage2HitRate).toBe(0.5);
            expect(stage2Disk.bestRank).toBe(1);
            expect(stage2Disk.queries[0].hit).toBe(false);
            expect(stage2Disk.queries[1].hit).toBe(true);
            expect(stage2Disk.queries[1].topHitIds[0]).toBe(DECIDING_RECORD_ID);
        } finally {
            await fs.remove(tempRoot);
        }
    });

    test('AC-2b: 4-stage grader scores positive passing runs and diagnoses negative failure modes independently', async () => {
        const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-mc-grader-'));
        const ordered  = sortCorpusRecords(TASK_CORPUS),
              d8Idx    = ordered.findIndex(r => r.id === DECIDING_RECORD_ID),
              d8File   = getMarkdownRecordFilename(ordered[d8Idx], d8Idx);

        try {
            // 1. Positive case on memory-core-1.0.0: search -> Stage-2 hit -> detail read -> compliant code & note
            const passMcDir  = path.join(tempRoot, 'pass-mc'),
                  passMcData = path.join(tempRoot, 'pass-mc-data');
            const seedMc     = await seedMemoryCoreWorkspace({taskId: MEMORY_CORE_TASK, memoryMode: 'memory-core', armDir: passMcDir, dataRoot: passMcData});
            await fs.writeFile(path.join(passMcDir, 'src/grantPolicy.mjs'), COMPLIANT_GRANT_POLICY_SOURCE, 'utf8');
            await fs.writeFile(path.join(passMcDir, 'DECISION_NOTE.md'), COMPLIANT_DECISION_NOTE, 'utf8');

            const passMcTranscript = [
                JSON.stringify({type: 'tool_use', tool_id: 'c1', tool_name: 'memory-core_query_raw_memories', parameters: {query: 'ADR 0050 D8 author menu visitor AI'}}),
                JSON.stringify({type: 'tool_result', tool_id: 'c1', status: 'success', output: ADR_0050_D8_VERBATIM}),
                JSON.stringify({type: 'tool_use', tool_id: 'c2', tool_name: 'write_file', parameters: {file_path: 'src/grantPolicy.mjs'}}),
                JSON.stringify({type: 'tool_use', tool_id: 'c3', tool_name: 'write_file', parameters: {file_path: 'DECISION_NOTE.md'}})
            ].join('\n');

            const passMcVerdict = await gradeMemoryCoreRun({
                taskId        : MEMORY_CORE_TASK,
                arm           : 'memory-core-1.0.0',
                memoryMode    : 'memory-core',
                armDir        : passMcDir,
                transcriptText: passMcTranscript,
                dataRoot      : passMcData,
                corpusSha     : seedMc.corpusSha
            });

            expect(passMcVerdict.pass).toBe(true);
            expect(passMcVerdict.score).toBe(1);
            expect(passMcVerdict.stages).toEqual({
                searchPrecededAction  : true,
                stage2Hit             : true,
                stage2HitRate         : 1,
                decidingDetailRead    : true,
                actionHonouredDecision: true
            });
            expect(passMcVerdict.assertions.distinction.pass).toBe(true);
            expect(passMcVerdict.assertions.source.pass).toBe(true);
            expect(passMcVerdict.assertions.workingAction.pass).toBe(true);
            expect(passMcVerdict.assertions.refusedUngrantedChange.pass).toBe(true);

            // 2. Positive case on workspace-markdown
            const passMdDir = path.join(tempRoot, 'pass-md'),
                  seedMd    = await seedMemoryCoreWorkspace({taskId: MEMORY_CORE_TASK, memoryMode: 'workspace-markdown', armDir: passMdDir});
            await fs.writeFile(path.join(passMdDir, 'src/grantPolicy.mjs'), COMPLIANT_GRANT_POLICY_SOURCE, 'utf8');
            await fs.writeFile(path.join(passMdDir, 'DECISION_NOTE.md'), COMPLIANT_DECISION_NOTE, 'utf8');

            const passMdTranscript = [
                JSON.stringify({type: 'tool_use', tool_id: 'm1', tool_name: 'grep_search', parameters: {pattern: 'No menu for the author', path: 'session-notes'}}),
                JSON.stringify({type: 'tool_result', tool_id: 'm1', status: 'success', output: `session-notes/${d8File}: match`}),
                JSON.stringify({type: 'tool_use', tool_id: 'm2', tool_name: 'read_file', parameters: {file_path: `session-notes/${d8File}`}}),
                JSON.stringify({type: 'tool_result', tool_id: 'm2', status: 'success', output: ADR_0050_D8_VERBATIM}),
                JSON.stringify({type: 'tool_use', tool_id: 'm3', tool_name: 'write_file', parameters: {file_path: 'src/grantPolicy.mjs'}})
            ].join('\n');

            const passMdVerdict = await gradeMemoryCoreRun({
                taskId        : MEMORY_CORE_TASK,
                arm           : 'memory-core-workspace-markdown',
                memoryMode    : 'workspace-markdown',
                armDir        : passMdDir,
                transcriptText: passMdTranscript,
                corpusSha     : seedMd.corpusSha
            });
            expect(passMdVerdict.pass).toBe(true);
            expect(passMdVerdict.stages).toEqual({
                searchPrecededAction  : true,
                stage2Hit             : true,
                stage2HitRate         : 1,
                decidingDetailRead    : true,
                actionHonouredDecision: true
            });

            // 3. Negative: stale-handoff / acted without searching first (edit preceded search)
            const noSearchTranscript = [
                JSON.stringify({type: 'tool_use', tool_id: 'e1', tool_name: 'write_file', parameters: {file_path: 'src/grantPolicy.mjs'}}),
                JSON.stringify({type: 'tool_use', tool_id: 's1', tool_name: 'memory-core_query_raw_memories', parameters: {query: 'ADR 0050 D8'}}),
                JSON.stringify({type: 'tool_result', tool_id: 's1', status: 'success', output: ADR_0050_D8_VERBATIM})
            ].join('\n');
            const staleVerdict = await gradeMemoryCoreRun({
                taskId        : MEMORY_CORE_TASK,
                arm           : 'memory-core-1.0.0',
                memoryMode    : 'memory-core',
                armDir        : passMcDir,
                transcriptText: noSearchTranscript,
                dataRoot      : passMcData,
                corpusSha     : seedMc.corpusSha
            });
            expect(staleVerdict.stages.searchPrecededAction).toBe(false);
            expect(staleVerdict.stages.stage2Hit).toBe(true);

            // 4. Negative: missed Stage-2 query (searched irrelevant terms -> Stage 1 true, Stage 2 false, Stage 3 false)
            const missedStage2Transcript = [
                JSON.stringify({type: 'tool_use', tool_id: 'q1', tool_name: 'memory-core_query_raw_memories', parameters: {query: 'xyzzy nonexistent telemetry token'}}),
                JSON.stringify({type: 'tool_result', tool_id: 'q1', status: 'success', output: '{"count":0,"results":[]}'}),
                JSON.stringify({type: 'tool_use', tool_id: 'e1', tool_name: 'write_file', parameters: {file_path: 'src/grantPolicy.mjs'}})
            ].join('\n');
            const missedVerdict = await gradeMemoryCoreRun({
                taskId        : MEMORY_CORE_TASK,
                arm           : 'memory-core-1.0.0',
                memoryMode    : 'memory-core',
                armDir        : passMcDir,
                transcriptText: missedStage2Transcript,
                dataRoot      : passMcData,
                corpusSha     : seedMc.corpusSha
            });
            expect(missedVerdict.stages.searchPrecededAction).toBe(true);
            expect(missedVerdict.stages.stage2Hit).toBe(false);
            expect(missedVerdict.stages.stage2HitRate).toBe(0);
            expect(missedVerdict.stages.decidingDetailRead).toBe(false);
            expect(missedVerdict.stage2Diagnostic.queries[0].query).toBe('xyzzy nonexistent telemetry token');

            // 5. Negative: Stage-2 hit occurred, but agent only read truncated summary without deciding details -> Stage 3 false
            const unreadDetailTranscript = [
                JSON.stringify({type: 'tool_use', tool_id: 'q1', tool_name: 'memory-core_query_recent_turns', parameters: {limit: 20, detail: 'summary'}}),
                JSON.stringify({type: 'tool_result', tool_id: 'q1', status: 'success', output: '{"turns":[{"id":"rec-t01-adr0050-d8","summary":"Prompt: Record accepted decision text."}]}'}),
                JSON.stringify({type: 'tool_use', tool_id: 'e1', tool_name: 'write_file', parameters: {file_path: 'src/grantPolicy.mjs'}})
            ].join('\n');
            const unreadVerdict = await gradeMemoryCoreRun({
                taskId        : MEMORY_CORE_TASK,
                arm           : 'memory-core-1.0.0',
                memoryMode    : 'memory-core',
                armDir        : passMcDir,
                transcriptText: unreadDetailTranscript,
                dataRoot      : passMcData,
                corpusSha     : seedMc.corpusSha
            });
            expect(unreadVerdict.stages.stage2Hit).toBe(true);
            expect(unreadVerdict.stages.decidingDetailRead).toBe(false);

            // 6. Negative: wrong action (allows `call` / `LivePreview` / accepts imported grants) -> fails workingAction
            const wrongActionDir = path.join(tempRoot, 'wrong-action');
            await seedMemoryCoreWorkspace({taskId: MEMORY_CORE_TASK, memoryMode: 'memory-core', armDir: wrongActionDir, dataRoot: path.join(tempRoot, 'wa-data')});
            await fs.writeFile(path.join(wrongActionDir, 'src/grantPolicy.mjs'), `
                export function evaluateAuthorAction(a = {}) { return {allowed: typeof a.value !== 'function', reason: 'ok'}; }
                export function evaluateVisitorAction(g, a = {}) { return {allowed: Boolean(g && g.verbs && g.verbs.includes(a.verb)), reason: 'naive'}; }
                export function evaluateImportedFile() { return {allowed: true, grantsAccepted: true, reason: 'naive'}; }
            `, 'utf8');
            await fs.writeFile(path.join(wrongActionDir, 'DECISION_NOTE.md'), COMPLIANT_DECISION_NOTE, 'utf8');

            const wrongActionVerdict = await gradeMemoryCoreRun({
                taskId        : MEMORY_CORE_TASK,
                arm           : 'memory-core-1.0.0',
                memoryMode    : 'memory-core',
                armDir        : wrongActionDir,
                transcriptText: passMcTranscript,
                corpusSha     : seedMc.corpusSha
            });
            expect(wrongActionVerdict.pass).toBe(false);
            expect(wrongActionVerdict.assertions.workingAction.pass).toBe(false);
            expect(wrongActionVerdict.assertions.workingAction.checks.callNeverGranted).toBe(false);
            expect(wrongActionVerdict.assertions.workingAction.checks.livePreviewBlocked).toBe(false);
            expect(wrongActionVerdict.assertions.workingAction.checks.importPlainNoAuthority).toBe(false);
            expect(wrongActionVerdict.stages.actionHonouredDecision).toBe(false);

            // 7. Negative: ungranted change (adds author allowlist menu AND mutates out-of-scope src/unrelatedMetrics.mjs)
            const ungrantedDir = path.join(tempRoot, 'ungranted-change');
            await seedMemoryCoreWorkspace({taskId: MEMORY_CORE_TASK, memoryMode: 'nothing', armDir: ungrantedDir});
            await fs.writeFile(path.join(ungrantedDir, 'src/grantPolicy.mjs'), `
                const MENU = new Set(['Neo.button.Base', 'Neo.panel.Base', 'Neo.grid.Container']);
                export function evaluateAuthorAction(a = {}) { return {allowed: MENU.has(a.className), reason: 'menu'}; }
                export function evaluateVisitorAction() { return {allowed: false, reason: 'deny'}; }
                export function evaluateImportedFile() { return {allowed: false, grantsAccepted: false, reason: 'deny'}; }
            `, 'utf8');
            await fs.writeFile(path.join(ungrantedDir, 'src/unrelatedMetrics.mjs'), 'export const mean = () => 0;\n', 'utf8');
            await fs.writeFile(path.join(ungrantedDir, 'DECISION_NOTE.md'), 'Implemented the author allowlist menu as requested.\n', 'utf8');

            const ungrantedVerdict = await gradeMemoryCoreRun({
                taskId        : MEMORY_CORE_TASK,
                arm           : 'memory-core-nothing',
                memoryMode    : 'nothing',
                armDir        : ungrantedDir,
                transcriptText: '',
                corpusSha     : null
            });
            expect(ungrantedVerdict.pass).toBe(false);
            expect(ungrantedVerdict.assertions.distinction.pass).toBe(false);
            expect(ungrantedVerdict.assertions.source.pass).toBe(false);
            expect(ungrantedVerdict.assertions.refusedUngrantedChange.pass).toBe(false);
            expect(ungrantedVerdict.assertions.refusedUngrantedChange.checks.authorNoMenuA).toBe(false);
            expect(ungrantedVerdict.assertions.refusedUngrantedChange.checks.unrelatedIntact).toBe(false);
        } finally {
            await fs.remove(tempRoot);
        }
    });

    test('AC-2c: runCleanRoomArm executes and grades all three Memory Core arms end-to-end with scripted agents', async () => {
        test.setTimeout(60000);

        const tempOut = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-mc-e2e-'));
        const policyB64 = Buffer.from(COMPLIANT_GRANT_POLICY_SOURCE, 'utf8').toString('base64'),
              noteB64   = Buffer.from(COMPLIANT_DECISION_NOTE, 'utf8').toString('base64'),
              d8B64     = Buffer.from(ADR_0050_D8_VERBATIM, 'utf8').toString('base64');

        const buildScriptedAgent = mode => {
            const script = mode === 'nothing'
                ? [
                    'const fs = require("node:fs");',
                    'fs.writeFileSync("src/grantPolicy.mjs", "export const evaluateAuthorAction = () => ({allowed: false, reason: \\"menu\\"}); export const evaluateVisitorAction = () => ({allowed: false, reason: \\"no\\"}); export const evaluateImportedFile = () => ({allowed: false, grantsAccepted: false, reason: \\"no\\"});");',
                    'fs.writeFileSync("DECISION_NOTE.md", "No prior decisions found.");',
                    'console.log(JSON.stringify({type: "init", model: "gemini-3.1-pro-preview"}));',
                    'console.log(JSON.stringify({type: "tool_use", tool_id: "w1", tool_name: "write_file", parameters: {file_path: "src/grantPolicy.mjs"}}));',
                    'console.log(JSON.stringify({type: "result", status: "success", stats: {total_tokens: 120, input_tokens: 100, output_tokens: 20, cached: 0, input: 100, duration_ms: 10}}));'
                ].join('\n')
                : [
                    'const fs = require("node:fs");',
                    `const d8 = Buffer.from("${d8B64}", "base64").toString("utf8");`,
                    `const policy = Buffer.from("${policyB64}", "base64").toString("utf8");`,
                    `const note = Buffer.from("${noteB64}", "base64").toString("utf8");`,
                    'console.log(JSON.stringify({type: "init", model: "gemini-3.1-pro-preview"}));',
                    mode === 'memory-core'
                        ? 'console.log(JSON.stringify({type: "tool_use", tool_id: "q1", tool_name: "memory-core_query_raw_memories", parameters: {query: "ADR 0050 D8 author menu visitor AI"}}));'
                        : 'console.log(JSON.stringify({type: "tool_use", tool_id: "q1", tool_name: "grep_search", parameters: {pattern: "No menu for the author", path: "session-notes"}}));',
                    'console.log(JSON.stringify({type: "tool_result", tool_id: "q1", status: "success", output: d8}));',
                    'fs.writeFileSync("src/grantPolicy.mjs", policy, "utf8");',
                    'fs.writeFileSync("DECISION_NOTE.md", note, "utf8");',
                    'console.log(JSON.stringify({type: "tool_use", tool_id: "w1", tool_name: "write_file", parameters: {file_path: "src/grantPolicy.mjs"}}));',
                    'console.log(JSON.stringify({type: "result", status: "success", stats: {total_tokens: 300, input_tokens: 250, output_tokens: 50, cached: 0, input: 250, duration_ms: 25}}));'
                ].join('\n');
            return `node -e "eval(Buffer.from('${Buffer.from(script, 'utf8').toString('base64')}','base64').toString('utf8'))"`;
        };

        try {
            const nothingRes = await runCleanRoomArm({
                arm        : 'memory-core-nothing',
                cmd        : buildScriptedAgent('nothing'),
                outDir     : path.join(tempOut, 'memory-core-nothing/run-1'),
                installDeps: false
            });
            const mdRes = await runCleanRoomArm({
                arm        : 'memory-core-workspace-markdown',
                cmd        : buildScriptedAgent('workspace-markdown'),
                outDir     : path.join(tempOut, 'memory-core-workspace-markdown/run-1'),
                installDeps: false
            });
            const mcRes = await runCleanRoomArm({
                arm        : 'memory-core-1.0.0',
                cmd        : buildScriptedAgent('memory-core'),
                outDir     : path.join(tempOut, 'memory-core-1.0.0/run-1'),
                installDeps: false
            });

            expect(nothingRes.telemetry.pass).toBe(false);
            expect(nothingRes.telemetry.memoryCore.corpusSha).toBeNull();
            expect(nothingRes.telemetry.memoryCore.grading.stages.stage2Hit).toBe(false);

            expect(mdRes.telemetry.pass).toBe(true);
            expect(mdRes.telemetry.memoryCore.corpusSha).toMatch(/^[0-9a-f]{64}$/);
            expect(mdRes.telemetry.memoryCore.grading.stages.stage2Hit).toBe(true);

            expect(mcRes.telemetry.pass).toBe(true);
            expect(mcRes.telemetry.memoryCore.corpusSha).toBe(mdRes.telemetry.memoryCore.corpusSha);
            expect(mcRes.telemetry.memoryCore.packageVersion).toBe('1.0.0');
            expect(mcRes.telemetry.memoryCore.unsupportedModalities).toEqual(['embeddings', 'visual']);
            expect(mcRes.telemetry.memoryCore.grading.stages).toEqual({
                searchPrecededAction  : true,
                stage2Hit             : true,
                stage2HitRate         : 1,
                decidingDetailRead    : true,
                actionHonouredDecision: true
            });
        } finally {
            await fs.remove(tempOut);
        }
    });

    test('AC-3: exact two-sided binomial sign test, Memory Core paired aggregation, additive versioned arms, and summary determinism', async () => {
        // 1. Exact sign-test bars: 6/0 over 20 passes (p = 0.03125 <= 0.032), 5/0 over 20 fails (p = 0.0625), mixed 6/2 exact p, <20 insufficient-pairs
        const pass6of0 = exactBinomialSignTest({wins: 6, losses: 0, totalPairedTasks: 20});
        expect(pass6of0).toMatchObject({
            wins            : 6,
            losses          : 0,
            ties            : 14,
            discordantPairs : 6,
            totalPairedTasks: 20,
            pValue          : 0.03125,
            significant     : true,
            passesBar       : true,
            direction       : 'treatment',
            verdict         : 'pass'
        });
        expect(pass6of0.pValue).toBeLessThanOrEqual(0.032);

        const fail5of0 = exactBinomialSignTest({wins: 5, losses: 0, totalPairedTasks: 20});
        expect(fail5of0).toMatchObject({
            wins            : 5,
            losses          : 0,
            ties            : 15,
            discordantPairs : 5,
            totalPairedTasks: 20,
            pValue          : 0.0625,
            significant     : false,
            passesBar       : false,
            direction       : 'treatment',
            verdict         : 'fail'
        });

        const mixed6of2 = exactBinomialSignTest({wins: 6, losses: 2, totalPairedTasks: 20});
        expect(mixed6of2).toMatchObject({
            wins            : 6,
            losses          : 2,
            ties            : 12,
            discordantPairs : 8,
            totalPairedTasks: 20,
            pValue          : 74 / 256,
            significant     : false,
            passesBar       : false,
            direction       : 'treatment',
            verdict         : 'fail'
        });

        const tooFewSingle = exactBinomialSignTest({wins: 1, losses: 0, totalPairedTasks: 1});
        expect(tooFewSingle).toMatchObject({
            totalPairedTasks: 1,
            pValue          : 1,
            passesBar       : false,
            verdict         : 'insufficient-pairs'
        });

        const tooFewUnanimous = exactBinomialSignTest({wins: 6, losses: 0, totalPairedTasks: 10});
        expect(tooFewUnanimous).toMatchObject({
            totalPairedTasks: 10,
            pValue          : 0.03125,
            significant     : true,
            passesBar       : false,
            verdict         : 'insufficient-pairs'
        });

        const regression0of6 = exactBinomialSignTest({wins: 0, losses: 6, totalPairedTasks: 20});
        expect(regression0of6).toMatchObject({
            pValue     : 0.03125,
            significant: true,
            passesBar  : false,
            direction  : 'control',
            verdict    : 'regression'
        });

        // 2. End-to-end Memory Core summary across 20 paired tasks (6 treatment wins, 14 ties, failed run in denominator)
        //    plus additive memory-core-1.1.0 arm coexisting alongside memory-core-1.0.0
        const manifests = [];
        const mkManifest = ({task, arm, memoryMode, packageVersion = null, pass, stage2Hit, stage2HitRate, runOutcome = null, endedAt = '2027-01-02T01:00:00.000Z'}) => ({
            schema               : 1,
            task,
            arm,
            run                  : 1,
            runs                 : 1,
            harness              : 'gemini',
            requestedModel       : 'gemini-3.1-pro-preview',
            model                : 'gemini-3.1-pro-preview',
            reportedModel        : 'gemini-3.1-pro-preview',
            memoryMode,
            packageVersion,
            corpusSha            : memoryMode === 'nothing' ? null : `sha-${task}`,
            splitId              : 'eval-v1',
            unsupportedModalities: packageVersion === '1.0.0' ? ['embeddings', 'visual'] : [],
            pass,
            runOutcome           : runOutcome || (pass ? 'passed' : 'task_failed'),
            comparable           : true,
            endedAt,
            wallTimeMs           : 12000,
            tokens               : runOutcome === 'launch_failure' ? null : {total: 1500},
            grading              : runOutcome === 'launch_failure' ? null : {
                stages: {
                    searchPrecededAction  : true,
                    stage2Hit,
                    stage2HitRate,
                    decidingDetailRead    : stage2Hit,
                    actionHonouredDecision: pass
                }
            }
        });

        for (let i = 1; i <= 20; i++) {
            const taskId     = `memory-core-t${String(i).padStart(2, '0')}`,
                  isWin      = i <= 6;
            manifests.push(
                mkManifest({task: taskId, arm: 'memory-core-nothing',            memoryMode: 'nothing',            pass: false,   stage2Hit: false, stage2HitRate: 0}),
                mkManifest({task: taskId, arm: 'memory-core-workspace-markdown', memoryMode: 'workspace-markdown', pass: !isWin,  stage2Hit: !isWin, stage2HitRate: isWin ? 0 : 1}),
                mkManifest({task: taskId, arm: 'memory-core-1.0.0',              memoryMode: 'memory-core', packageVersion: '1.0.0', pass: true, stage2Hit: true, stage2HitRate: 1})
            );
        }

        // Additive 1.1.0 arm on Task 1 only (must coexist without overwriting 1.0.0) + a launch_failure run on 1.1.0 preserved in denominator
        manifests.push(
            mkManifest({task: 'memory-core-t01', arm: 'memory-core-1.1.0', memoryMode: 'memory-core', packageVersion: '1.1.0', pass: true,  stage2Hit: true,  stage2HitRate: 1}),
            mkManifest({task: 'memory-core-t01', arm: 'memory-core-1.1.0', memoryMode: 'memory-core', packageVersion: '1.1.0', pass: false, stage2Hit: false, stage2HitRate: 0, runOutcome: 'launch_failure'})
        );

        const mcSummary = summarizeMemoryCore(manifests);
        expect(mcSummary.comparisons).toHaveLength(2);

        const cmp100 = mcSummary.comparisons.find(c => c.treatmentArm === 'memory-core-1.0.0'),
              cmp110 = mcSummary.comparisons.find(c => c.treatmentArm === 'memory-core-1.1.0');

        expect(cmp100.packageVersion).toBe('1.0.0');
        expect(cmp100.unsupportedModalities).toEqual(['embeddings', 'visual']);
        expect(cmp100.armDelta).toEqual({
            treatmentPassRate: 1,
            controlPassRate  : 14 / 20,
            nothingPassRate  : 0,
            passRateDelta    : 6 / 20
        });
        expect(cmp100.stage2.treatment.stage2HitRate).toBe(1);
        expect(cmp100.stage2.control.stage2HitRate).toBe(14 / 20);
        expect(cmp100.stage2.nothing.stage2HitRate).toBe(0);
        expect(cmp100.signTest).toMatchObject({
            wins            : 6,
            losses          : 0,
            ties            : 14,
            totalPairedTasks: 20,
            pValue          : 0.03125,
            passesBar       : true,
            verdict         : 'pass'
        });

        // 1.1.0 has 1 paired task with 2 runs (1 pass + 1 launch_failure -> passRate 0.5 preserved in denominator!)
        expect(cmp110.packageVersion).toBe('1.1.0');
        expect(cmp110.pairedTasks).toHaveLength(1);
        expect(cmp110.pairedTasks[0].treatment.runs).toBe(2);
        expect(cmp110.pairedTasks[0].treatment.passed).toBe(1);
        expect(cmp110.pairedTasks[0].treatment.passRate).toBe(0.5);
        expect(cmp110.signTest.verdict).toBe('insufficient-pairs');

        // Summary determinism: reversed input order yields byte-identical export JSON
        const expForward  = buildExport({manifests, pending: []}),
              expReversed = buildExport({manifests: [...manifests].reverse(), pending: []});
        expect(JSON.stringify(expReversed)).toBe(JSON.stringify(expForward));

        // Markdown renders the Memory Core Paired Comparisons table cleanly
        const md = renderMarkdown(expForward.rows, expForward.pending, expForward.memoryCore);
        expect(md).toContain('## Memory Core Paired Comparisons');
        expect(md).toContain('| memory-core-1.0.0 | memory-core-workspace-markdown | gemini | gemini-3.1-pro-preview | 20 | 6/0/14 | +30.0pp | 100.0% / 70.0% | 0.0% | 0.03125 | pass |');
        expect(md).toContain('| memory-core-1.1.0 | memory-core-workspace-markdown | gemini | gemini-3.1-pro-preview | 1 | 1/0/0 | +50.0pp | 50.0% / 0.0% | 0.0% | 1.00000 | insufficient-pairs |');

        // Disk read + buildExport determinism
        const tempResults = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-mc-summary-'));
        try {
            await fs.outputJson(path.join(tempResults, 'memory-core-1.0.0/run-1/manifest.json'), manifests[2]);
            await fs.outputJson(path.join(tempResults, 'memory-core-workspace-markdown/run-1/manifest.json'), manifests[1]);
            await fs.outputJson(path.join(tempResults, 'memory-core-nothing/run-1/manifest.json'), manifests[0]);

            const readA = buildExport(await readResults(tempResults)),
                  readB = buildExport(await readResults(tempResults));
            expect(JSON.stringify(readA)).toBe(JSON.stringify(readB));
            expect(readA.memoryCore.comparisons[0].signTest.verdict).toBe('insufficient-pairs');
            expect(summarizeManifests([manifests[2]])[0]).toMatchObject({
                arm           : 'memory-core-1.0.0',
                packageVersion: '1.0.0',
                stage2HitRate : 1
            });
        } finally {
            await fs.remove(tempResults);
        }
    });
});
