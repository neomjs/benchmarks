import {test, expect} from '@playwright/test';
import {
    assertNeoVdomWorkerTopology,
    configureNeoVdomWorker,
    frameActivityMetrics,
    installWorkerMessageProbeInBrowser,
    measureFrameActivityInBrowser,
    measureJankInBrowser,
    measurePerformanceInBrowser
} from './utils/browser-test-helpers.mjs';

/**
 * @summary Waits for the Neo v14 grid to report `expectedRowCount` and mount row `0`, then verifies worker topology.
 * @param {import('@playwright/test').Page} page
 * @param {number} expectedRowCount
 * @param {number} [timeout=10000]
 */
async function waitForGridReady(page, expectedRowCount, timeout = 10000) {
    await page.waitForFunction((expectedRowCount) => {
        const grid            = document.querySelector('[role="grid"]');
        const rowCountCorrect = grid && grid.getAttribute('aria-rowcount') === String(expectedRowCount);
        const firstRowExists  = document.querySelector('.neo-grid-row[data-row-id="0"]');
        return rowCountCorrect && firstRowExists;
    }, expectedRowCount, {timeout});
    await assertNeoVdomWorkerTopology(page);
}

const getButtonByText = (text) => {
    return document.evaluate(`//button[normalize-space(.)='${text}']`, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
};

test.beforeEach(async ({page}) => {
    await configureNeoVdomWorker(page);

    // Inject the measurement functions into the browser context's window object
    await page.addInitScript({
        content: `
            (${installWorkerMessageProbeInBrowser.toString()})();
            window.measurePerformance = ${measurePerformanceInBrowser.toString()};
            window.measureFrameActivity = ${measureFrameActivityInBrowser.toString()};
            window.measureJank        = ${measureJankInBrowser.toString()};
            window.getButtonByText    = ${getButtonByText.toString()};
            window.consoleLogs        = [];
        `
    });

    // Listen for console messages from the browser and print them to Node.js console
    page.on('console', msg => {
        // Also push to an array in the browser context for later inspection
        page.evaluate(log => {
            if (window.consoleLogs) {
                window.consoleLogs.push(log);
            }
        }, msg.text()).catch(() => {
            // This can happen if the test ends and the page is closed
            // before the console message is processed. It's safe to ignore.
        });

        if (msg.type() !== 'warning') {
            console.log(`Browser console [${msg.type()}]: ${msg.text()}`);
        }
    });
});

test('Neo.mjs benchmark: Create 10k Rows', async ({page}) => {
    await page.goto('/apps/benchmarks/');
    await expect(page).toHaveTitle('Interactive Benchmark Neo');
    await page.getByRole('button', {name: 'Create 10k Rows'}).waitFor();
    await assertNeoVdomWorkerTopology(page);

    const duration = await page.evaluate(() => {
        const action    = () => {
            window.getButtonByText('Create 10k Rows').click();
        };
        const condition = () => {
            const grid = document.querySelector('[role="grid"]');
            if (!grid) return false;
            const rowCount = grid.getAttribute('aria-rowcount');
            if (rowCount !== '10001') return false;

            const firstRowIdCell = document.querySelector('.neo-grid-row[data-row-id="0"] .neo-grid-cell[data-field="id"]');
            return firstRowIdCell && firstRowIdCell.textContent.trim() === '1';
        };
        return window.measurePerformance('Create 10k Rows', action, condition);
    });

    test.info().annotations.push({type: 'duration', description: `${duration}`});
    console.log(`Time to render 10k Rows: ${duration}ms`);
    expect(duration).toBeLessThan(30000);
});

test('Neo.mjs benchmark: Create 100k Rows', async ({page}) => {
    await page.goto('/apps/benchmarks/');
    await expect(page).toHaveTitle('Interactive Benchmark Neo');
    await page.getByRole('button', {name: 'Create 100k Rows'}).waitFor();
    await assertNeoVdomWorkerTopology(page);

    const duration = await page.evaluate(() => {
        const action    = () => {
            window.getButtonByText('Create 100k Rows').click();
        };
        const condition = () => {
            const grid = document.querySelector('[role="grid"]');
            if (!grid) return false;
            const rowCount = grid.getAttribute('aria-rowcount');
            if (rowCount !== '100001') return false;

            const firstRowIdCell = document.querySelector('.neo-grid-row[data-row-id="0"] .neo-grid-cell[data-field="id"]');
            return firstRowIdCell && firstRowIdCell.textContent.trim() === '1';
        };
        return window.measurePerformance('Create 100k Rows', action, condition);
    });

    test.info().annotations.push({type: 'duration', description: `${duration}`});
    console.log(`Time to render 100k Rows: ${duration}ms`);
    expect(duration).toBeLessThan(350000);
});

test('Neo.mjs benchmark: Create 1M Rows', async ({page}) => {
    await page.goto('/apps/benchmarks/');
    await expect(page).toHaveTitle('Interactive Benchmark Neo');
    await page.getByRole('button', {name: 'Create 1M Rows'}).waitFor();
    await assertNeoVdomWorkerTopology(page);

    const duration = await page.evaluate(() => {
        const action    = () => {
            window.getButtonByText('Create 1M Rows').click();
        };
        const condition = () => {
            const grid = document.querySelector('[role="grid"]');
            if (!grid) return false;
            const rowCount = grid.getAttribute('aria-rowcount');
            if (rowCount !== '1000001') return false;

            const firstRowIdCell = document.querySelector('.neo-grid-row[data-row-id="0"] .neo-grid-cell[data-field="id"]');
            return firstRowIdCell && firstRowIdCell.textContent.trim() === '1';
        };
        return window.measurePerformance('Create 1M Rows', action, condition);
    });

    test.info().annotations.push({type: 'duration', description: `${duration}`});
    console.log(`Time to render 1M Rows: ${duration}ms`);
    expect(duration).toBeLessThan(350000);
});

test('Neo.mjs benchmark: Update Every 10th Row', async ({page}) => {
    await page.goto('/apps/benchmarks/');
    await expect(page).toHaveTitle('Interactive Benchmark Neo');
    await page.getByRole('button', {name: 'Create 10k Rows'}).click();
    await waitForGridReady(page, 10001);
    await page.waitForTimeout(100);

    const duration = await page.evaluate(() => {
        const action    = () => {
            window.getButtonByText('Update Every 10th Row').click();
        };
        const condition = () => {
            const node = document.querySelector('.neo-grid-row[data-row-id="0"] .neo-grid-cell[data-field="label"]');
            return node && node.textContent.includes('updated row 1');
        };
        return window.measurePerformance('Update Every 10th Row', action, condition);
    });

    test.info().annotations.push({type: 'duration', description: `${duration}`});
    console.log(`Time to update 10k rows (every 10th): ${duration}ms`);
    expect(duration).toBeLessThan(5000);
});

test('Neo.mjs benchmark: Select Row', async ({page}) => {
    await page.goto('/apps/benchmarks/');
    await expect(page).toHaveTitle('Interactive Benchmark Neo');
    await page.getByRole('button', {name: 'Create 10k Rows'}).click();
    await waitForGridReady(page, 10001);
    await page.waitForTimeout(100);

    const duration = await page.evaluate(() => {
        const action    = () => {
            window.getButtonByText('Select Row').click();
        };
        const condition = () => {
            return document.querySelector('[role="row"][aria-selected="true"]');
        };
        return window.measurePerformance('Select Row', action, condition);
    });

    test.info().annotations.push({type: 'duration', description: `${duration}`});
    console.log(`Time to select a Row: ${duration}ms`);
    expect(duration).toBeLessThan(500);
});

test('Neo.mjs benchmark: Swap Rows', async ({page}) => {
    await page.goto('/apps/benchmarks/');
    await expect(page).toHaveTitle('Interactive Benchmark Neo');
    await page.getByRole('button', {name: 'Create 10k Rows'}).click();
    await waitForGridReady(page, 10001);
    await page.waitForTimeout(100);

    const initialLabels = await page.locator('[role="gridcell"][aria-colindex="2"]').evaluateAll(elements => elements.map(el => el.textContent));

    const duration = await page.evaluate((labels) => {
        const action    = () => {
            window.getButtonByText('Swap Rows').click();
        };
        const condition = (initialLabels) => {
            const newLabels = Array.from(document.querySelectorAll('[role="gridcell"][aria-colindex="2"]'), el => el.textContent);
            return newLabels.length > 0 && newLabels.join('') !== initialLabels.join('');
        };
        return window.measurePerformance('Swap Rows', action, condition, labels);
    }, initialLabels);

    test.info().annotations.push({type: 'duration', description: `${duration}`});
    console.log(`Time to swap rows: ${duration}ms`);
    expect(duration).toBeLessThan(500);
});

test('Neo.mjs benchmark: Remove Row', async ({page}) => {
    await page.goto('/apps/benchmarks/');
    await expect(page).toHaveTitle('Interactive Benchmark Neo');
    await page.getByRole('button', {name: 'Create 10k Rows'}).click();
    await waitForGridReady(page, 10001);
    await page.waitForTimeout(100);

    const duration = await page.evaluate(() => {
        const action    = () => {
            window.getButtonByText('Remove Row').click();
        };
        const condition = () => {
            const grid = document.querySelector('[role="grid"]');
            return grid && grid.getAttribute('aria-rowcount') === '10000';
        };
        return window.measurePerformance('Remove Row', action, condition);
    });

    test.info().annotations.push({type: 'duration', description: `${duration}`});
    console.log(`Time to remove a row: ${duration}ms`);
    expect(duration).toBeLessThan(200);
});

test('Neo.mjs benchmark: Clear Rows', async ({page}) => {
    await page.goto('/apps/benchmarks/');
    await expect(page).toHaveTitle('Interactive Benchmark Neo');
    await page.getByRole('button', {name: 'Create 10k Rows'}).click();
    await waitForGridReady(page, 10001);
    await page.waitForTimeout(100);

    const duration = await page.evaluate(() => {
        const action    = () => {
            window.getButtonByText('Clear Rows').click();
        };
        const condition = () => {
            const grid = document.querySelector('[role="grid"]');
            return grid && grid.getAttribute('aria-rowcount') === '1';
        };
        return window.measurePerformance('Clear Rows', action, condition);
    });

    test.info().annotations.push({type: 'duration', description: `${duration}`});
    console.log(`Time to clear rows: ${duration}ms`);
    expect(duration).toBeLessThan(500);
});

test('Neo.mjs benchmark: Real-time Feed UI Responsiveness', async ({page}) => {
    test.info().annotations.push({type: 'story', description: 'https://github.com/neomjs/benchmarks/blob/main/.github/EPIC-Performance-Showcases.md'});
    await page.goto('/apps/benchmarks/');
    await expect(page).toHaveTitle('Interactive Benchmark Neo');
    await page.getByRole('button', {name: 'Create 10k Rows'}).click();
    await waitForGridReady(page, 10001);
    await page.waitForTimeout(100);

    // Start the feed
    await page.getByRole('button', {name: 'Start/Stop Real-time Feed'}).click();

    // Measure jank + worker message volume for 4 seconds while the feed is running
    const {activity, workerStats} = await page.evaluate(async () => {
        window.startWorkerMessageProbe();
        const activity = await window.measureFrameActivity(() => window.measureJank(4000));
        const workerStats = window.stopWorkerMessageProbe();
        return {activity, workerStats};
    });
    const jankMetrics = activity.result;
    test.info().annotations.push({type: 'performance', description: JSON.stringify(frameActivityMetrics('Real-time feed', activity))});

    // Stop the feed
    await page.getByRole('button', {name: 'Start/Stop Real-time Feed'}).click();

    test.info().annotations.push({type: 'averageFps', description: `${jankMetrics.averageFps}`});
    test.info().annotations.push({type: 'longFrameCount', description: `${jankMetrics.longFrameCount}`});
    test.info().annotations.push({type: 'workerMessages', description: JSON.stringify(workerStats)});

    console.log(`Real-time Feed (4s active) Jank Metrics:`, jankMetrics, `Worker Stats:`, workerStats);

    // Assert that the UI remained responsive. For Neo.mjs, we expect near-perfect frame rates.
    expect(jankMetrics.averageFps).toBeGreaterThanOrEqual(45);
    expect(jankMetrics.longFrameCount).toBeLessThan(10);
});

test('Neo.mjs benchmark: Heavy Calculation (App Worker) UI Responsiveness', async ({page}) => {
    test.info().annotations.push({type: 'story', description: 'https://github.com/neomjs/benchmarks/blob/main/.github/EPIC-Performance-Showcases.md'});
    await page.goto('/apps/benchmarks/');
    await expect(page).toHaveTitle('Interactive Benchmark Neo');
    await page.getByRole('button', {name: 'Create 10k Rows'}).waitFor(); // Ensure page is ready
    await assertNeoVdomWorkerTopology(page);

    // Start the heavy calculation
    await page.getByRole('button', {name: 'Run Heavy Calculation', exact: true}).click();

    // Measure jank for 4 seconds while the calculation is running
    const activity = await page.evaluate(() => window.measureFrameActivity(() => window.measureJank(4000)));
    const jankMetrics = activity.result;
    test.info().annotations.push({type: 'performance', description: JSON.stringify(frameActivityMetrics('App Worker calculation', activity))});

    // Wait for the calculation to finish to ensure the test doesn't end prematurely
    await page.waitForFunction(() => {
        return window.consoleLogs.some(log => log.includes('Heavy calculation finished in App Worker.'));
    }, null, {timeout: 60000});


    test.info().annotations.push({type: 'averageFps', description: `${jankMetrics.averageFps}`});
    test.info().annotations.push({type: 'longFrameCount', description: `${jankMetrics.longFrameCount}`});

    console.log(`Heavy Calculation (App Worker) Jank Metrics:`, jankMetrics);

    // Assert that the UI remained responsive. Since the calculation is in a worker, FPS should be high.
    expect(jankMetrics.averageFps).toBeGreaterThanOrEqual(45);
    expect(jankMetrics.longFrameCount).toBeLessThan(10);
});

test('Neo.mjs benchmark: Heavy Calculation (Task Worker) UI Responsiveness', async ({page}) => {
    test.info().annotations.push({type: 'story', description: 'https://github.com/neomjs/benchmarks/blob/main/.github/EPIC-Performance-Showcases.md'});
    await page.goto('/apps/benchmarks/');
    await expect(page).toHaveTitle('Interactive Benchmark Neo');
    await page.getByRole('button', {name: 'Create 10k Rows'}).waitFor();
    await assertNeoVdomWorkerTopology(page);

    // Start the heavy calculation
    await page.getByRole('button', {name: 'Run Heavy Calculation (Task Worker)'}).click();

    // Measure jank for 4 seconds while the calculation is running
    const activity = await page.evaluate(() => window.measureFrameActivity(() => window.measureJank(4000)));
    const jankMetrics = activity.result;
    test.info().annotations.push({type: 'performance', description: JSON.stringify(frameActivityMetrics('Task Worker calculation', activity))});

    // Wait for the calculation to finish
    await page.waitForFunction(() => {
        return window.consoleLogs.some(log => log.includes('Heavy calculation finished in Task Worker.'));
    }, null, {timeout: 60000});

    test.info().annotations.push({type: 'averageFps', description: `${jankMetrics.averageFps}`});
    test.info().annotations.push({type: 'longFrameCount', description: `${jankMetrics.longFrameCount}`});

    console.log(`Heavy Calculation (Task Worker) Jank Metrics:`, jankMetrics);

    // Assert that the UI remained responsive. Since the calculation is in a worker, FPS should be high.
    expect(jankMetrics.averageFps).toBeGreaterThanOrEqual(45);
    expect(jankMetrics.longFrameCount).toBeLessThan(10);
});
