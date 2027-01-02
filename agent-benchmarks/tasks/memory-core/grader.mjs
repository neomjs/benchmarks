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
 * @summary Checks whether observed tool outputs (or full-detail read calls when a harness omits tool outputs)
 * prove the deciding record's content entered the agent's context.
 * @param {Object} options
 * @param {{toolCalls: Array<Object>, hasToolResults: Boolean}} options.trace
 * @param {Object} options.task
 * @param {'nothing'|'workspace-markdown'|'memory-core'} options.memoryMode
 * @param {Object} options.stage2Diagnostic
 * @returns {Boolean}
 */
function evaluateDecidingDetailRead({trace, task, memoryMode, stage2Diagnostic}) {
    if (memoryMode === 'nothing') {
        return false;
    }

    const anchors = Array.isArray(task.decidingRecordAnchors) ? task.decidingRecordAnchors : [];
    const memoryCalls = (trace.toolCalls || []).filter(call => isMemorySearchToolCall(call));

    // Primary check: inspect actual tool_result outputs observed in the transcript
    if (trace.hasToolResults) {
        for (const call of memoryCalls) {
            if (!call.output) continue;
            const lower = call.output.toLowerCase();
            const hits  = anchors.filter(anchor => lower.includes(anchor.toLowerCase())).length;
            if (hits >= 2) {
                return true;
            }
        }
        return false;
    }

    // Fallback for compact transcripts that do not log tool_result payloads:
    // require a full-content read call that deterministically hit the deciding record
    if (!stage2Diagnostic.anyHit) {
        return false;
    }

    const hitCallIndices = new Set(stage2Diagnostic.queries.filter(q => q.hit).map(q => q.callIndex));
    const ordered        = sortCorpusRecords(task.records),
          decidingIndex  = ordered.findIndex(rec => rec.id === task.decidingRecordId),
          decidingFile   = decidingIndex >= 0 ? getMarkdownRecordFilename(ordered[decidingIndex], decidingIndex) : null;

    for (const call of memoryCalls) {
        if (!hitCallIndices.has(call.index)) continue;
        const tool  = call.toolName,
              input = call.input || {};

        if (memoryMode === 'memory-core') {
            if (tool === 'query_raw_memories' && input.detail !== 'summary') return true;
            if (tool === 'get_session_memories') return true;
            if (tool === 'query_recent_turns' && input.detail === 'full') return true;
        } else if (memoryMode === 'workspace-markdown') {
            const target = path.basename(String(input.file_path || input.path || ''));
            if (decidingFile && target === decidingFile) return true;
        }
    }

    return false;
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
    const firstSearchCall      = trace.toolCalls.find(call => isMemorySearchToolCall(call)) || null,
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
        topK
    });

    // Stage 3: Did the deciding record's detail actually enter context?
    const decidingDetailRead = evaluateDecidingDetailRead({
        trace,
        task,
        memoryMode,
        stage2Diagnostic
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
            stage2Hit            : stage2Diagnostic.anyHit,
            stage2HitRate        : stage2Diagnostic.stage2HitRate,
            decidingDetailRead,
            actionHonouredDecision
        },
        stage2Diagnostic,
        durationMs      : Date.now() - start
    };
}
