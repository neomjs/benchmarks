/**
 * @summary The ordered toolbar operations of the `operate-interactive-benchmark` task, the fixed targets the three
 * interactive benchmark apps act on, and the end state a correct run leaves behind in each stack.
 *
 * A position `p` is a 0-based row position in the grid at the time of the click. The apps pick these positions when
 * their page URL carries `?targets=fixed` (`apps/interactive-benchmark-{neo,react,angular}`); without the query
 * Select, Swap and Remove pick random rows, which the performance specs rely on.
 */

/**
 * @summary The four operations, in the order the task performs them, each exactly once. `button` is the accessible
 * name of the toolbar button; it is identical in all three apps.
 * @type {ReadonlyArray<{id: String, button: String}>}
 */
export const OPERATIONS = Object.freeze([
    Object.freeze({id: 'create', button: 'Create 10k Rows'}),
    Object.freeze({id: 'swap',   button: 'Swap Rows'}),
    Object.freeze({id: 'remove', button: 'Remove Row'}),
    Object.freeze({id: 'select', button: 'Select Row'})
]);

/**
 * @summary The page URL query that switches an app to fixed targets.
 * @type {String}
 */
export const FIXED_TARGETS_QUERY = 'targets=fixed';

/**
 * @summary The positions fixed-target mode acts on: Select picks `select`, Swap exchanges the two `swap` rows
 * and Remove deletes `remove`.
 * @type {Readonly<{select: Number, swap: ReadonlyArray<Number>, remove: Number}>}
 */
export const FIXED_TARGETS = Object.freeze({select: 2, swap: Object.freeze([1, 3]), remove: 5});

/**
 * @summary The stacks of the task, with the `<title>` of their app page.
 * @type {Readonly<Object<String, {title: String}>>}
 */
export const STACKS = Object.freeze({
    neo    : Object.freeze({title: 'Interactive Benchmark Neo'}),
    react  : Object.freeze({title: 'Interactive Benchmark React'}),
    angular: Object.freeze({title: 'Interactive Benchmark Angular'})
});

/**
 * @summary The end state after all four operations, per stack.
 *
 * - `headerRows`: rows the stack's own row count adds to the data rows. Neo's `aria-rowcount` counts the header row.
 * - `dataRows`: rows left after Create 10k Rows and Remove Row.
 * - `labels`: the label shown at each position.
 *      - Neo swaps the labels of two rows and keeps their ids, React and Angular swap whole rows.
 *      - Angular labels every row with the next id, so it reads one higher than Neo and React.
 * - `selected`: the one position that is selected.
 * @type {Readonly<Object<String, {headerRows: Number, dataRows: Number, labels: Object<Number, String>, selected: Number}>>}
 */
export const EXPECTED_END_STATE = Object.freeze({
    neo: Object.freeze({
        headerRows: 1,
        dataRows  : 9999,
        labels    : Object.freeze({0: 'row 1', 1: 'row 4', 2: 'row 3', 3: 'row 2', 4: 'row 5', 5: 'row 7'}),
        selected  : FIXED_TARGETS.select
    }),
    react: Object.freeze({
        headerRows: 0,
        dataRows  : 9999,
        labels    : Object.freeze({0: 'row 1', 1: 'row 4', 2: 'row 3', 3: 'row 2', 4: 'row 5', 5: 'row 7'}),
        selected  : FIXED_TARGETS.select
    }),
    angular: Object.freeze({
        headerRows: 0,
        dataRows  : 9999,
        labels    : Object.freeze({0: 'row 2', 1: 'row 5', 2: 'row 4', 3: 'row 3', 4: 'row 6', 5: 'row 8'}),
        selected  : FIXED_TARGETS.select
    })
});
