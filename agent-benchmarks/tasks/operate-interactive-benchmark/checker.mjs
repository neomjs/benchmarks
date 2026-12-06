import {EXPECTED_END_STATE, OPERATIONS} from './operations.mjs';

/**
 * @summary The positions whose labels the checks read: the rows around every fixed target.
 * @type {ReadonlyArray<Number>}
 */
const POSITIONS = Object.freeze([0, 1, 2, 3, 4, 5]);

/**
 * @summary In-page readers, one per stack. They are serialized into the page, so they close over nothing.
 * A row is found by its position attribute and never by DOM order: Neo pools its row elements and AG Grid reorders its own.
 * Each returns the stack's own row count, the label at every requested position (`null` where no row is rendered)
 * and the positions of the selected rows.
 * @type {Readonly<Object<String, function({positions: Number[]}): {gridRowCount: Number|null, labels: Object<Number, String|null>, selected: Number[]}>>}
 */
const READERS = Object.freeze({
    neo: ({positions}) => {
        const grid = document.querySelector('[role="grid"]');

        return {
            gridRowCount: grid ? Number(grid.getAttribute('aria-rowcount')) : null,
            labels      : Object.fromEntries(positions.map(p => [
                p, document.querySelector(`.neo-grid-row[data-row-id="${p}"] [data-field="label"]`)?.textContent.trim() ?? null
            ])),
            selected    : [...new Set([...document.querySelectorAll('[role="row"][aria-selected="true"]')].map(row => Number(row.getAttribute('data-row-id'))))]
        };
    },
    react: ({positions}) => {
        const grid = document.querySelector('table[role="grid"]');

        return {
            gridRowCount: grid ? Number(grid.getAttribute('aria-rowcount')) : null,
            labels      : Object.fromEntries(positions.map(p => [
                p, document.querySelector(`tbody tr[aria-rowindex="${p + 2}"] td:last-child`)?.textContent.trim() ?? null
            ])),
            selected    : [...new Set([...document.querySelectorAll('tbody tr.selected')].map(row => Number(row.getAttribute('aria-rowindex')) - 2))]
        };
    },
    angular: ({positions}) => {
        return {
            gridRowCount: window.gridApi ? window.gridApi.getDisplayedRowCount() : null,
            labels      : Object.fromEntries(positions.map(p => [
                p, document.querySelector(`.ag-row[row-index="${p}"] .ag-cell[col-id="label"]`)?.textContent.trim() ?? null
            ])),
            selected    : [...new Set([...document.querySelectorAll('.ag-row-selected')].map(row => Number(row.getAttribute('row-index'))))]
        };
    }
});

/**
 * @summary Resets every scrolled ancestor of the first rendered grid row, so rows 0..5 render again when a run scrolled the grid.
 * Serialized into the page, so it closes over nothing.
 */
const scrollGridToTop = () => {
    const row = document.querySelector('.neo-grid-row, table[role="grid"] tbody tr, .ag-row');

    for (let el = row?.parentElement; el; el = el.parentElement) {
        if (el.scrollTop > 0) {
            el.scrollTop = 0;
        }
    }
};

/**
 * @summary Throws unless `stack` is one of the stacks of the task.
 * @param {String} stack
 */
function assertStack(stack) {
    if (!Object.hasOwn(EXPECTED_END_STATE, stack)) {
        throw new Error(`Unknown stack: ${stack}. Expected one of: ${Object.keys(EXPECTED_END_STATE).join(', ')}`);
    }
}

/**
 * @summary Reads what the checks and the scripted operator need from the open app page, once.
 * @param {import('@playwright/test').Page} page
 * @param {String} stack `neo`, `react` or `angular`
 * @returns {Promise<{gridRowCount: Number|null, dataRows: Number|null, labels: Object<Number, String|null>, selected: Number[]}>}
 * `gridRowCount` is the count the stack's own grid reports; `dataRows` is the same count without header rows.
 */
export async function readGridState(page, stack) {
    assertStack(stack);

    const state = await page.evaluate(READERS[stack], {positions: POSITIONS});

    return {
        ...state,
        dataRows: state.gridRowCount === null ? null : state.gridRowCount - EXPECTED_END_STATE[stack].headerRows
    };
}

/**
 * @summary Reads the grid state once the page has stopped changing: rows 0..5 are rendered (or the grid is empty)
 * and two reads in a row agree. The grid is scrolled to the top first. Returns the last read when `timeout` runs out.
 * @param {import('@playwright/test').Page} page
 * @param {String} stack
 * @param {Object} [options]
 * @param {Number} [options.timeout=3000]
 * @param {Number} [options.interval=100]
 * @returns {Promise<Object>} See `readGridState`
 */
async function readSettledGridState(page, stack, {timeout = 3000, interval = 100} = {}) {
    const deadline = Date.now() + timeout;
    let previous = null,
        state;

    await page.evaluate(scrollGridToTop);

    for (;;) {
        state = await readGridState(page, stack);

        const key      = JSON.stringify(state),
              complete = state.dataRows === 0 || (state.dataRows !== null && POSITIONS.every(p => state.labels[p] !== null));

        if ((complete && key === previous) || Date.now() >= deadline) {
            return state;
        }

        previous = key;
        await new Promise(resolve => setTimeout(resolve, interval));
    }
}

/**
 * @summary Verifies the end state a run of the four operations leaves in the open app page, one result per operation.
 *
 * Each operation is judged by the one trace only it leaves, so a skipped operation fails and the others still pass:
 * - `create`: 9,999 or 10,000 data rows (Remove may not have run) and the right label at position 0
 * - `swap`: the right labels at positions 1 and 3
 * - `remove`: 9,999 data rows and the right label at position 5
 * - `select`: position 2 is the one selected row, and it shows the right label
 *
 * Expects the app to have run with `?targets=fixed`, see `operations.mjs`.
 * @param {Object} options
 * @param {import('@playwright/test').Page} options.page
 * @param {String} options.stack `neo`, `react` or `angular`
 * @returns {Promise<{results: Object<String, {pass: Boolean, observed: Object, expected: Object}>, passed: Number, total: Number, score: Number}>}
 */
export async function checkOperateEndState({page, stack}) {
    assertStack(stack);

    const expected = EXPECTED_END_STATE[stack],
          {dataRows, labels, selected} = await readSettledGridState(page, stack),
          results = {
              create: {
                  pass    : (dataRows === expected.dataRows || dataRows === expected.dataRows + 1) && labels[0] === expected.labels[0],
                  observed: {dataRows, p0: labels[0]},
                  expected: {dataRows: [expected.dataRows, expected.dataRows + 1], p0: expected.labels[0]}
              },
              swap: {
                  pass    : labels[1] === expected.labels[1] && labels[3] === expected.labels[3],
                  observed: {p1: labels[1], p3: labels[3]},
                  expected: {p1: expected.labels[1], p3: expected.labels[3]}
              },
              remove: {
                  pass    : dataRows === expected.dataRows && labels[5] === expected.labels[5],
                  observed: {dataRows, p5: labels[5]},
                  expected: {dataRows: expected.dataRows, p5: expected.labels[5]}
              },
              select: {
                  pass    : selected.length === 1 && selected[0] === expected.selected && labels[expected.selected] === expected.labels[expected.selected],
                  observed: {selected, label: labels[expected.selected]},
                  expected: {selected: [expected.selected], label: expected.labels[expected.selected]}
              }
          },
          total  = OPERATIONS.length,
          passed = OPERATIONS.filter(({id}) => results[id].pass).length;

    return {results, passed, total, score: passed / total};
}
