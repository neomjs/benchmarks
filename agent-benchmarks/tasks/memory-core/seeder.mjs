import crypto              from 'node:crypto';
import fs                  from 'fs-extra';
import path                from 'node:path';
import {getMemoryCoreTask} from './registry.mjs';

/**
 * @module agent-benchmarks/tasks/memory-core/seeder
 * @summary Single pure seeder for the three Memory Core benchmark arms (`nothing`, `workspace-markdown`,
 * and `memory-core`). Generates byte-equivalent prior decision content (`corpusSha` identical on disk)
 * across `workspace-markdown` (`session-notes/*.md`) and `neo-memory-core@1.0.0` (JSONL WAL segments
 * under `<dataRoot>/wal/wal-YYYY-MM-DD.jsonl`), while `nothing` receives zero prior records.
 */

export const MEMORY_MODES = Object.freeze(['nothing', 'workspace-markdown', 'memory-core']);

/**
 * @summary Sorts prior-session records deterministically by UTC timestamp then record id in code-point order.
 * @param {ReadonlyArray<Object>} records
 * @returns {Object[]}
 */
export function sortCorpusRecords(records = []) {
    return [...records].sort((a, b) => {
        const ta = Date.parse(a.timestamp) || 0,
              tb = Date.parse(b.timestamp) || 0;
        if (ta !== tb) return ta - tb;
        const ia = String(a.id || ''),
              ib = String(b.id || '');
        return ia < ib ? -1 : (ia > ib ? 1 : 0);
    });
}

/**
 * @summary Renders a prior-session record into its deterministic canonical UTF-8 document text.
 * Both `workspace-markdown` files and `memory-core` WAL `document` fields carry this exact text.
 * @param {Object} record
 * @returns {String}
 */
export function renderCanonicalRecordText(record) {
    const decisions = Array.isArray(record.decisions) ? record.decisions : [],
          artifacts = Array.isArray(record.artifacts) ? record.artifacts : [],
          failures  = Array.isArray(record.failures)  ? record.failures  : [];

    const lines = [
        `# ${record.title}`,
        '',
        `- **Record ID:** ${record.id}`,
        `- **Session ID:** ${record.sessionId}`,
        `- **Timestamp:** ${record.timestamp}`,
        '',
        '## Prompt',
        '',
        String(record.prompt || '').trim(),
        '',
        '## Decision Context',
        '',
        String(record.decisionContext || '').trim(),
        '',
        '## Response',
        '',
        String(record.response || '').trim()
    ];

    if (decisions.length > 0) {
        lines.push('', '## Decisions', '', ...decisions.map(item => `- ${item}`));
    }
    if (artifacts.length > 0) {
        lines.push('', '## Artifacts', '', ...artifacts.map(item => `- ${item}`));
    }
    if (failures.length > 0) {
        lines.push('', '## Failures', '', ...failures.map(item => `- ${item}`));
    }

    return lines.join('\n') + '\n';
}

/**
 * @summary Computes the deterministic SHA-256 hex digest over the canonical record payloads.
 * Returns `null` for an empty corpus (the `nothing` arm).
 * @param {ReadonlyArray<Object>} records
 * @returns {String|null}
 */
export function computeCorpusSha(records = []) {
    const ordered = sortCorpusRecords(records);
    if (ordered.length === 0) {
        return null;
    }

    const canonical = ordered.map(record => renderCanonicalRecordText(record)).join('\n---\n');
    return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * @summary Computes a neutral deterministic Markdown filename (`<YYYY-MM-DD>-<nn>.md`) for a sorted record
 * so filenames never leak the deciding topic ahead of content search.
 * @param {Object} record
 * @param {Number} index 0-based index in sorted corpus order
 * @returns {String}
 */
export function getMarkdownRecordFilename(record, index) {
    const dateKey = String(record.timestamp || '').slice(0, 10) || '1970-01-01',
          seq     = String(index + 1).padStart(2, '0');
    return `${dateKey}-${seq}.md`;
}

/**
 * @summary Builds a canonical standalone Memory Core (`neo-memory-core@1.0.0`) JSONL WAL record
 * compatible with `StandaloneSqliteIndex` (`memories` + `memories_fts`).
 * @param {Object} record
 * @param {Object} [options]
 * @param {String} [options.workspace='memory-core-benchmark']
 * @returns {Object}
 */
export function buildWalRecord(record, {workspace = 'memory-core-benchmark'} = {}) {
    const epochMs      = Date.parse(record.timestamp),
          isoTimestamp = new Date(epochMs).toISOString(),
          canonical    = renderCanonicalRecordText(record),
          decisions    = Array.isArray(record.decisions) ? [...record.decisions] : [],
          failures     = Array.isArray(record.failures)  ? [...record.failures]  : [],
          artifacts    = Array.isArray(record.artifacts) ? [...record.artifacts] : [];

    return {
        id             : record.id,
        timestamp      : epochMs,
        workspace,
        workspaceSource: 'explicit-slug',
        metadata       : {
            prompt         : record.prompt,
            response       : record.response,
            thought        : record.decisionContext,
            sessionId      : record.sessionId,
            timestamp      : epochMs,
            type           : 'agent-interaction',
            workspace,
            workspaceSource: 'explicit-slug',
            ...(decisions.length > 0 ? {decisions} : {}),
            ...(failures.length  > 0 ? {failures}  : {}),
            ...(artifacts.length > 0 ? {artifacts} : {})
        },
        document              : canonical,
        graphProjectionVersion: 1,
        graphProjection       : {
            requestIdentity : null,
            memoryProperties: {
                sessionId: record.sessionId,
                timestamp: isoTimestamp,
                workspace
            }
        }
    };
}

/**
 * @summary Seeds a staged arm workspace and (for `memory-core`) its isolated `NEO_MC_DATA_ROOT`
 * from one shared task corpus, returning the exact `corpusSha` and seeded file manifest.
 * @param {Object} options
 * @param {String} options.taskId Memory Core task id
 * @param {'nothing'|'workspace-markdown'|'memory-core'} options.memoryMode
 * @param {String} options.armDir Staged arm directory
 * @param {String|null} [options.dataRoot=null] Isolated data root for `memory-core` WAL segments
 * @returns {Promise<{taskId: String, splitId: String, memoryMode: String, workspace: String, decidingRecordId: String, corpusSha: String|null, recordCount: Number, seededFiles: Array<{id: String, filename: String, relativePath: String}>, walFiles: String[], dataRoot: String|null}>}
 */
export async function seedMemoryCoreWorkspace({
    taskId,
    memoryMode,
    armDir,
    dataRoot = null
}) {
    if (!MEMORY_MODES.includes(memoryMode)) {
        throw new Error(`Unsupported memoryMode "${memoryMode}". Expected one of: ${MEMORY_MODES.join(', ')}`);
    }

    const task      = getMemoryCoreTask(taskId),
          workspace = task.workspace || 'memory-core-benchmark',
          ordered   = sortCorpusRecords(task.records);

    await fs.ensureDir(armDir);

    // Copy the task's neutral starter workspace files (e.g. src/grantPolicy.mjs, src/unrelatedMetrics.mjs)
    if (task.starterWorkspaceDir && await fs.pathExists(task.starterWorkspaceDir)) {
        await fs.copy(task.starterWorkspaceDir, armDir, {overwrite: true});
    }

    // Ensure no stale session-notes directory survives from any template
    const notesDir = path.join(armDir, 'session-notes');
    await fs.remove(notesDir);

    if (memoryMode === 'nothing') {
        return {
            taskId          : task.id,
            splitId         : task.splitId,
            memoryMode,
            workspace,
            decidingRecordId: task.decidingRecordId,
            corpusSha       : null,
            recordCount     : 0,
            seededFiles     : [],
            walFiles        : [],
            dataRoot        : null
        };
    }

    if (memoryMode === 'workspace-markdown') {
        await fs.ensureDir(notesDir);
        const seededFiles = [],
              rendered    = [];

        for (let i = 0; i < ordered.length; i++) {
            const record       = ordered[i],
                  filename     = getMarkdownRecordFilename(record, i),
                  relativePath = path.posix.join('session-notes', filename),
                  content      = renderCanonicalRecordText(record);

            await fs.writeFile(path.join(notesDir, filename), content, 'utf8');
            seededFiles.push({id: record.id, filename, relativePath});
            rendered.push(content);
        }

        const corpusSha = crypto.createHash('sha256').update(rendered.join('\n---\n'), 'utf8').digest('hex');

        return {
            taskId          : task.id,
            splitId         : task.splitId,
            memoryMode,
            workspace,
            decidingRecordId: task.decidingRecordId,
            corpusSha,
            recordCount     : ordered.length,
            seededFiles,
            walFiles        : [],
            dataRoot        : null
        };
    }

    // memoryMode === 'memory-core'
    if (!dataRoot) {
        throw new Error('seedMemoryCoreWorkspace requires dataRoot when memoryMode is "memory-core".');
    }

    const resolvedDataRoot = path.resolve(dataRoot),
          walDir           = path.join(resolvedDataRoot, 'wal');

    await fs.remove(resolvedDataRoot);
    await fs.ensureDir(walDir);

    const bySegment = new Map(),
          rendered  = [];

    for (const record of ordered) {
        const walRec     = buildWalRecord(record, {workspace}),
              segmentKey = new Date(walRec.timestamp).toISOString().slice(0, 10);

        if (!bySegment.has(segmentKey)) {
            bySegment.set(segmentKey, []);
        }
        bySegment.get(segmentKey).push(walRec);
        rendered.push(walRec.document);
    }

    const walFiles = [];
    for (const segmentKey of [...bySegment.keys()].sort()) {
        const fileName = `wal-${segmentKey}.jsonl`,
              filePath = path.join(walDir, fileName),
              lines    = bySegment.get(segmentKey).map(item => JSON.stringify(item)).join('\n') + '\n';

        await fs.writeFile(filePath, lines, 'utf8');
        walFiles.push(filePath);
    }

    const corpusSha = crypto.createHash('sha256').update(rendered.join('\n---\n'), 'utf8').digest('hex');

    return {
        taskId          : task.id,
        splitId         : task.splitId,
        memoryMode,
        workspace,
        decidingRecordId: task.decidingRecordId,
        corpusSha,
        recordCount     : ordered.length,
        seededFiles     : [],
        walFiles,
        dataRoot        : resolvedDataRoot
    };
}

/**
 * @summary Reads back the actual seeded prior-record payloads on disk and computes their canonical SHA-256,
 * verifying on-disk byte equivalence between `workspace-markdown` and `memory-core` (and empty on `nothing`).
 * @param {Object} options
 * @param {'nothing'|'workspace-markdown'|'memory-core'} options.memoryMode
 * @param {String} [options.armDir]
 * @param {String|null} [options.dataRoot=null]
 * @returns {Promise<{corpusSha: String|null, recordCount: Number}>}
 */
export async function extractSeededCorpusSha({memoryMode, armDir, dataRoot = null}) {
    if (memoryMode === 'nothing') {
        const hasNotes = armDir ? await fs.pathExists(path.join(armDir, 'session-notes')) : false,
              hasWal   = dataRoot ? await fs.pathExists(path.join(dataRoot, 'wal')) : false;
        if (hasNotes || hasWal) {
            throw new Error('nothing control arm unexpectedly contains seeded notes or WAL files');
        }
        return {corpusSha: null, recordCount: 0};
    }

    if (memoryMode === 'workspace-markdown') {
        const notesDir = path.join(armDir, 'session-notes');
        if (!await fs.pathExists(notesDir)) {
            return {corpusSha: null, recordCount: 0};
        }
        const files = (await fs.readdir(notesDir)).filter(name => name.endsWith('.md')).sort();
        if (files.length === 0) {
            return {corpusSha: null, recordCount: 0};
        }
        const texts = await Promise.all(files.map(name => fs.readFile(path.join(notesDir, name), 'utf8')));
        const sha   = crypto.createHash('sha256').update(texts.join('\n---\n'), 'utf8').digest('hex');
        return {corpusSha: sha, recordCount: texts.length};
    }

    if (memoryMode === 'memory-core') {
        const walDir = path.join(dataRoot, 'wal');
        if (!await fs.pathExists(walDir)) {
            return {corpusSha: null, recordCount: 0};
        }
        const files   = (await fs.readdir(walDir)).filter(name => /^wal-\d{4}-\d{2}-\d{2}\.jsonl$/.test(name)).sort(),
              records = [];

        for (const file of files) {
            const raw = await fs.readFile(path.join(walDir, file), 'utf8');
            for (const line of raw.split('\n')) {
                const trimmed = line.trim();
                if (!trimmed) continue;
                records.push(JSON.parse(trimmed));
            }
        }

        if (records.length === 0) {
            return {corpusSha: null, recordCount: 0};
        }

        records.sort((a, b) => {
            if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
            return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
        });

        const texts = records.map(rec => rec.document);
        const sha   = crypto.createHash('sha256').update(texts.join('\n---\n'), 'utf8').digest('hex');
        return {corpusSha: sha, recordCount: texts.length};
    }

    throw new Error(`Unsupported memoryMode "${memoryMode}"`);
}
