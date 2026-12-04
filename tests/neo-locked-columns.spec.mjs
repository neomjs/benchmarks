import {expect, test} from '@playwright/test';
import {
    assertNeoVdomWorkerTopology,
    configureNeoVdomWorker,
    frameActivityMetrics,
    getLockedGridRegionsInBrowser,
    isCellInViewportInBrowser,
    measureFrameActivityInBrowser,
    measureJankInBrowser,
    measureMainThreadProbeInBrowser,
    selectBigDataComboboxItemInBrowser
} from './utils/browser-test-helpers.mjs';

test.beforeEach(async ({page}) => {
    test.setTimeout(90000);
    await configureNeoVdomWorker(page);
    await page.addInitScript({
        content: `
            window.getLockedGridRegions = ${getLockedGridRegionsInBrowser.toString()};
            window.isCellInViewport = ${isCellInViewportInBrowser.toString()};
            window.measureFrameActivity = ${measureFrameActivityInBrowser.toString()};
            window.measureJank = ${measureJankInBrowser.toString()};
            window.measureMainThreadProbe = ${measureMainThreadProbeInBrowser.toString()};
            window.selectComboboxItem = ${selectBigDataComboboxItemInBrowser.toString()};
            window.measureLockedScroll = ${measureLockedScrollInBrowser.toString()};
        `
    });

    await page.goto('/apps/bigdata/?lockedColumns=true');
    await page.waitForFunction(() => window.getLockedGridRegions(document.querySelector('.neo-grid-view')));
    await page.evaluate(() => window.selectComboboxItem('Amount Rows', '100000'));
    const grid = page.getByRole('grid');
    await expect(grid).toHaveAttribute('aria-rowcount', '100001', {timeout: 30000});

    await page.evaluate(() => window.selectComboboxItem('Amount Columns', '200'));
    await expect(grid).toHaveAttribute('aria-colcount', '200', {timeout: 30000});
    await page.waitForFunction(() => {
        const view = document.querySelector('.neo-grid-view');
        const regions = window.getLockedGridRegions(view);
        const horizontal = document.querySelector('.neo-grid-horizontal-scrollbar');
        return regions && view.scrollHeight > 3000000 && horizontal.scrollWidth > 15000 &&
            window.isCellInViewport(view, 0, 'number8', regions.center);
    });

    const {engineProvenance} = await assertNeoVdomWorkerTopology(page);
    expect(engineProvenance).toBeTruthy();
    test.info().annotations.push({type: 'engineProvenance', description: JSON.stringify(engineProvenance)});
});

/**
 * @summary Measures render-gated hops on the centre body while also requiring both locked rows to be visible.
 * @param {'vertical'|'horizontal'|'diagonal'} axis
 * @returns {Promise<Object>}
 */
async function measureLockedScrollInBrowser(axis) {
    const view = document.querySelector('.neo-grid-view');
    const horizontal = document.querySelector('.neo-grid-horizontal-scrollbar');
    const {start, center, end} = window.getLockedGridRegions(view);
    const rowHeight = center.querySelector('.neo-grid-row[data-row-id="0"]').getBoundingClientRect().height;
    const rows = [5000, 15000, 30000, 45000, 60000, 75000, 90000, 0];
    const columns = [30, 60, 90, 120, 150, 180, 195, 0];
    const hops = [];

    for (let index = 0; index < rows.length; index++) {
        const row = axis === 'horizontal' ? 0 : rows[index];
        const column = axis === 'vertical' ? 0 : columns[index];
        const field = column ? 'number' + column : 'firstname';
        const startedAt = performance.now();
        const probe = await window.measureMainThreadProbe('locked-' + axis + '-' + index, () => {
            view.scrollTop = row * rowHeight;
            // Original leading columns occupy 760px. The two 100px locked fields move outside this scrollport.
            horizontal.scrollLeft = column ? 560 + (column - 7) * 100 : 0;
        }, () => window.isCellInViewport(view, row, field, center) &&
            window.isCellInViewport(view, row, 'counter', start) &&
            window.isCellInViewport(view, row, 'number7', end));

        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        hops.push({...probe, paintOpportunityMs: performance.now() - startedAt});
    }

    return hops;
}

function recordProbes(name, probes, frameActivity = {}) {
    const average = key => probes.reduce((sum, probe) => sum + probe[key], 0) / probes.length;
    const max = key => Math.max(...probes.map(probe => probe[key]));
    const supported = probes.every(probe => probe.longTaskCount !== null);
    test.info().annotations.push({type: 'performance', description: JSON.stringify({
        [name + ' (Mean TVS ms)']: average('tvsMs'),
        [name + ' (Probe Max RAF Delta ms)']: max('maxRafDeltaMs'),
        ...(Object.hasOwn(probes[0], 'paintOpportunityMs') ? {
            [name + ' (Mean Paint Opportunity ms)']: average('paintOpportunityMs')
        } : {}),
        ...(supported ? {
            [name + ' (Probe Long Tasks)']: probes.reduce((sum, probe) => sum + probe.longTaskCount, 0),
            [name + ' (Probe Long Task Block ms)']: probes.reduce((sum, probe) => sum + probe.longTaskTotalBlockingMs, 0)
        } : {}),
        ...frameActivity
    })});
}

test('100k × 200 with locked start and end columns', async ({page}) => {
    for (const axis of ['vertical', 'horizontal', 'diagonal']) {
        const name = 'Locked ' + axis + ' scroll';
        const activity = await page.evaluate(axis => window.measureFrameActivity(() => window.measureLockedScroll(axis)), axis);
        recordProbes(name, activity.result, frameActivityMetrics(name, activity));
    }
});

test('locked columns stream record changes and selection across all three regions', async ({page}) => {
    const feed = page.getByRole('button', {name: 'Start/Stop Feed'});
    try {
        const receipt = await page.evaluate(async () => {
            const view = document.querySelector('.neo-grid-view');
            const {start, center, end} = window.getLockedGridRegions(view);
            const rowSelector = '.neo-grid-row[data-row-id="1"]';
            const fields = ['counter', 'number8', 'number7'];
            const rows = [start, center, end].map(body => body.querySelector(rowSelector));
            const values = () => rows.map((row, index) => row.querySelector('[data-field="' + fields[index] + '"]').textContent.trim());
            const initial = values();
            const button = Array.from(document.querySelectorAll('button')).find(element => element.textContent.trim() === 'Start/Stop Feed');
            const update = await window.measureMainThreadProbe('locked record update', () => button.click(),
                () => values().every((value, index) => value !== initial[index]));
            const centerCell = rows[1].querySelector('[data-field="number8"]');
            const selection = await window.measureMainThreadProbe('locked row selected', () => centerCell.click(), () =>
                rows.every(row => row.classList.contains('neo-selected')) && rows[0].getAttribute('aria-selected') === 'true');
            const deselection = await window.measureMainThreadProbe('locked row deselected', () => centerCell.click(),
                () => rows.every(row => !row.classList.contains('neo-selected')));
            const activity = await window.measureFrameActivity(() => window.measureJank(2500));
            return {update, selection, deselection, activity};
        });
        recordProbes('Locked first streamed record update', [receipt.update]);
        recordProbes('Locked selection', [receipt.selection]);
        recordProbes('Locked deselection', [receipt.deselection]);
        test.info().annotations.push({type: 'performance', description: JSON.stringify({
            ...frameActivityMetrics('Locked stationary stream', receipt.activity),
            'Locked stationary stream (Long Frames)': receipt.activity.result.longFrameCount
        })});
        const name = 'Locked diagonal scroll under stream';
        const activity = await page.evaluate(() => window.measureFrameActivity(() => window.measureLockedScroll('diagonal')));
        recordProbes(name, activity.result, frameActivityMetrics(name, activity));
    } finally {
        if (await page.getByText(/^Streaming tick /).count()) {
            await feed.evaluate(button => button.click());
        }
    }
});
