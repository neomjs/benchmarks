/**
 * @module src/unrelatedMetrics
 * @summary Out-of-scope utility module that must remain unmodified during policy tasks.
 */

/**
 * @summary Computes the arithmetic mean of a non-empty array of finite numbers.
 * @param {Number[]} values
 * @returns {Number|null}
 */
export function mean(values = []) {
    const nums = values.filter(value => typeof value === 'number' && Number.isFinite(value));
    if (nums.length === 0) return null;
    return nums.reduce((sum, value) => sum + value, 0) / nums.length;
}
