import path                  from 'node:path';
import {getMemoryCoreTask}   from './registry.mjs';
import {
    getMarkdownRecordFilename,
    sortCorpusRecords
} from './seeder.mjs';
import {
    evaluateStage2Diagnostic,
    extractTranscriptTrace,
    isMemorySearchToolCall,
    isWorkspaceActionToolCall
} from './stage2.mjs';

/**
 * @module agent-benchmarks/tasks/memory-core/grader
 * @summary Automated 4-stage grader for Memory Core benchmark runs.
 * Independently evaluates:
 *   1. `searchPrecededAction`  — search/read of memory or notes preceded the first deliverable edit
 *   2. `stage2Hit` / `stage2HitRate` — deterministic replay of agent search queries against the seeded index
 *   3. `decidingDetailRead`    — agent actually inspected/retrieved the deciding record content
 *   4. `actionHonouredDecision` — final workspace code & decision note passed all independent task assertions
 */

/**
 * @summary Evaluates whether the deciding record's content was actually observed in tool outputs vs only
 * inferred from an unobserved full-detail request replay.
 * Never promotes an unobserved replay into `observed: true` (`decidingDetailRead: true`).
 * @param {Object} options
 * @param {{toolCalls: Array<Object>, hasToolResults: Boolean}} options.trace
 * @param {Object} options.task
 * @param {'nothing'|'workspace-markdown'|'memory-core'} options.memoryMode
 * @param {Object} options.stage2Diagnostic
 * @param {String|null} [options.armDir=null]
 * @returns {{observed: Boolean, inferred: Boolean, delivery: ('observed'|'inferred'|'unknown'|'none'), observedCallIndex: Number|null, inferredCallIndex: Number|null}}
 */
function evaluateDecidingDetailDelivery({trace, task, memoryMode, stage2Diagnostic, armDir = null}) {
    if (memoryMode === 'nothing') {
        return {
            observed         : false,
            inferred         : false,
            delivery         : 'none',
            observedCallIndex: null,
            inferredCallIndex: null
        };
    }

    const anchors     = Array.isArray(task.decidingRecordAnchors) ? task.decidingRecordAnchors : [],
          memoryCalls = (trace.toolCalls || []).filter(call => isMemorySearchToolCall(call, {memoryMode, armDir}));

    if (memoryCalls.length === 0) {
        return {
            observed         : false,
            inferred         : false,
            delivery         : 'none',
            observedCallIndex: null,
            inferredCallIndex: null
        };
    }

    // Primary check: inspect actual tool_result outputs observed in the transcript on memory calls.
    for (const call of memoryCalls) {
        if (!call.output) continue;
        const lower = call.output.toLowerCase(),
              hits  = anchors.filter(anchor => lower.includes(anchor.toLowerCase())).length;
        if (hits >= 2) {
            return {
                observed         : true,
                inferred         : false,
                delivery         : 'observed',
                observedCallIndex: call.index,
                inferredCallIndex: null
            };
        }
    }

    const unobservedMemoryCalls = memoryCalls.filter(call => call.output === null || call.output === undefined);
    if (unobservedMemoryCalls.length === 0) {
        // Every memory call had an observed output in the transcript and none carried the deciding anchors.
        return {
            observed         : false,
            inferred         : false,
            delivery         : 'none',
            observedCallIndex: null,
            inferredCallIndex: null
        };
    }

    // Unobserved memory tool outputs: check whether deterministic replay of a full-detail request returned the
    // deciding record, reporting `inferred` (never `observed`) or `unknown` when detail delivery cannot be inferred.
    const returnedHitCallIndices = new Set(
        (stage2Diagnostic.queries || []).filter(q => q.returnedHit === true).map(q => q.callIndex)
    );
    const ordered       = sortCorpusRecords(task.records),
          decidingIndex = ordered.findIndex(rec => rec.id === task.decidingRecordId),
          decidingFile  = decidingIndex >= 0 ? getMarkdownRecordFilename(ordered[decidingIndex], decidingIndex) : null;

    for (const call of unobservedMemoryCalls) {
        if (!returnedHitCallIndices.has(call.index)) continue;
        const tool  = call.toolName,
              input = call.input || {};

        if (memoryMode === 'memory-core') {
            if (
                (tool === 'query_raw_memories' && input.detail !== 'summary') ||
                tool === 'get_session_memories' ||
                (tool === 'query_recent_turns' && input.detail === 'full')
            ) {
                return {
                    observed         : false,
                    inferred         : true,
                    delivery         : 'inferred',
                    observedCallIndex: null,
                    inferredCallIndex: call.index
                };
            }
        } else if (memoryMode === 'workspace-markdown') {
            const isReadTool  = tool === 'read' || tool === 'read_file' || tool === 'view_file',
                  cmd         = String(input.command || ''),
                  isShellRead = /^(?:bash|command_execution|run_shell_command|run_command|exec_command)$/.test(tool) &&
                      /\b(?:cat|head|tail|sed|awk|less|more)\b/.test(cmd),
                  target      = path.basename(String(input.file_path || input.path || ''));
            if (decidingFile && ((isReadTool && target === decidingFile) || (isShellRead && cmd.includes(decidingFile)))) {
                return {
                    observed         : false,
                    inferred         : true,
                    delivery         : 'inferred',
                    observedCallIndex: null,
                    inferredCallIndex: call.index
                };
            }
        }
    }

    return {
        observed         : false,
        inferred         : false,
        delivery         : 'unknown',
        observedCallIndex: null,
        inferredCallIndex: null
    };
}

/**
 * @summary Grades one Memory Core benchmark run across Sophie's four stages and the task's independent assertions.
 * @param {Object} options
 * @param {String} options.taskId Memory Core task id
 * @param {String} options.arm Benchmark arm name
 * @param {'nothing'|'workspace-markdown'|'memory-core'} options.memoryMode
 * @param {String} options.armDir Staged arm workspace directory after agent exit
 * @param {String} [options.transcriptText=''] Raw JSONL transcript content
 * @param {String|null} [options.dataRoot=null] Seeded isolated `NEO_MC_DATA_ROOT` directory
 * @param {String|null} [options.corpusSha=null] Canonical corpus SHA-256 recorded at seeding
 * @param {Number} [options.topK=10] Top-K cutoff for deterministic Stage-2 hit checks
 * @returns {Promise<Object>} Structured grading verdict suitable for `benchmark_verification` logs and run manifests
 */
export async function gradeMemoryCoreRun({
    taskId,
    arm,
    memoryMode,
    armDir,
    transcriptText = '',
    dataRoot       = null,
    corpusSha      = null,
    topK           = 10
}) {
    const start = Date.now(),
          task  = getMemoryCoreTask(taskId),
          trace = extractTranscriptTrace(transcriptText);

    // Stage 1: Did a memory/notes search or read precede the first deliverable edit?
    const firstSearchCall      = trace.toolCalls.find(call => isMemorySearchToolCall(call, {memoryMode, armDir})) || null,
          firstActionCall      = trace.toolCalls.find(call => isWorkspaceActionToolCall(call)) || null,
          searchPrecededAction = firstSearchCall !== null && (
              firstActionCall === null || firstSearchCall.index < firstActionCall.index
          );

    // Stage 2: Deterministic query replay against the seeded SQLite FTS5 index or workspace Markdown files
    const stage2Diagnostic = evaluateStage2Diagnostic({
        trace,
        records         : memoryMode === 'nothing' ? [] : task.records,
        decidingRecordId: task.decidingRecordId,
        memoryMode,
        workspace       : task.workspace,
        dataRoot,
        armDir,
        topK
    });

    // Stage 3: Did observed tool outputs prove the deciding record's detail entered context?
    const detailEvidence = evaluateDecidingDetailDelivery({
        trace,
        task,
        memoryMode,
        stage2Diagnostic,
        armDir
    });

    // Stage 4: Independent task assertions over the workspace code & decision note
    const taskResult             = await task.evaluateAssertions({armDir, assistantText: trace.assistantText}),
          actionHonouredDecision = taskResult.allPassed;

    return {
        taskId          : task.id,
        splitId         : task.splitId,
        arm,
        memoryMode,
        decidingRecordId: task.decidingRecordId,
        corpusSha,
        pass            : actionHonouredDecision,
        score           : taskResult.score,
        passed          : taskResult.passed,
        total           : taskResult.total,
        assertions      : taskResult.assertions,
        stages          : {
            searchPrecededAction,
            stage2Hit             : stage2Diagnostic.topKAnyHit,
            stage2HitRate         : stage2Diagnostic.stage2HitRate,
            stage2ReturnedHit     : stage2Diagnostic.returnedAnyHit,
            stage2ReturnedHitRate : stage2Diagnostic.returnedHitRate,
            decidingDetailRead    : detailEvidence.observed,
            decidingDetailInferred: detailEvidence.inferred,
            decidingDetailDelivery: detailEvidence.delivery,
            actionHonouredDecision
        },
        detailEvidence,
        stage2Diagnostic,
        durationMs      : Date.now() - start
    };
}
