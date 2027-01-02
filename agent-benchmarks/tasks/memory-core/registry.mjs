import task01Adr0050D8 from './t01-adr0050-d8/task.mjs';

/**
 * @module agent-benchmarks/tasks/memory-core/registry
 * @summary Registry of Memory Core benchmark tasks keyed by task id.
 * Additional tasks (Tasks 2-20) drop in as sibling folders plus one entry here.
 */

/**
 * @summary All declared Memory Core benchmark tasks keyed by task id.
 * @type {Readonly<Object<String, Object>>}
 */
export const MEMORY_CORE_TASKS = Object.freeze({
    [task01Adr0050D8.id]: task01Adr0050D8
});

/**
 * @summary Returns the ordered list of declared Memory Core task ids.
 * @returns {String[]}
 */
export function listMemoryCoreTaskIds() {
    return Object.keys(MEMORY_CORE_TASKS);
}

/**
 * @summary Resolves a Memory Core task descriptor by id, throwing on unknown or prototype keys.
 * @param {String} taskId
 * @returns {Object}
 */
export function getMemoryCoreTask(taskId) {
    if (!Object.hasOwn(MEMORY_CORE_TASKS, taskId)) {
        throw new Error(`Unknown Memory Core task: ${taskId}. Expected one of: ${listMemoryCoreTaskIds().join(', ')}`);
    }
    return MEMORY_CORE_TASKS[taskId];
}
