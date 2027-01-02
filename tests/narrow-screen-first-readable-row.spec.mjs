import {test, expect, chromium} from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

import {
    assertNeoVdomWorkerTopology
} from './utils/browser-test-helpers.mjs';
import {
    METHODOLOGY_CAVEATS,
    REPORT_SCHEMA,
    buildFailedAttemptRecord,
    calibrateMonotonicOrigin,
    cleanupFirstReadableProbesInBrowser,
    collectSettledDomObservationInBrowser,
    cropRgba,
    decodePng,
    encodePng,
    evaluateReadabilityCandidate,
    findFirstReadableFrame,
    insetRect,
    installFirstReadableProbesInBrowser,
    measureRafIntervalInBrowser,
    padRect,
    parseViewportSpec,
    upscaleNearestRgba,
    validateProductionBuild
} from './utils/first-readable-row-helpers.mjs';

/**
 * Opt-in cold-navigation diagnostic comparing the first human-readable Grid row on narrow and desktop viewports
 * across the Neo.mjs and React/AG Grid production Big Data builds (`1,000 × 50` default, zero product code changes).
 *
 * Excluded from default Playwright runs by `playwright.config.mjs` `testIgnore` unless `NEO_FIRST_READABLE=1`.
 * Run the balanced two-arm comparison via `npm run benchmark:first-readable:narrow`.
 */

test.use({headless: true});

const DEFAULT_WIDTH_SPECS = '360x800,390x844,1280x720',
      SETTLE_WAIT_MS      = 250;

/**
 * @summary Waits until the Big Data grid has rendered its default `1,000 × 50` dataset and row 0 firstname is non-empty, plus font and layout settlement.
 * @param {import('@playwright/test').Page} page
 * @param {'neo'|'react'} arm
 */
async function waitForGridSettled(page, arm) {
    if (arm === 'neo') {
        await page.waitForFunction(() => {
            const grid = document.querySelector('[role="grid"]'),
                  cell = document.querySelector('.neo-grid-row[data-row-id="0"] .neo-grid-cell[data-field="firstname"]');
            return grid?.getAttribute('aria-rowcount') === '1001' &&
                   grid?.getAttribute('aria-colcount') === '50' &&
                   Boolean(cell && cell.textContent.trim().length > 0);
        }, null, {timeout: 30000});
    } else {
        await page.waitForFunction(() => {
            const grid = document.querySelector('[role="grid"]'),
                  cell = document.querySelector('.ag-row[row-index="0"] .ag-cell[col-id="firstname"]');
            return grid &&
                   !grid.classList.contains('ag-root-wrapper-loading') &&
                   grid.getAttribute('aria-rowcount') === '1001' &&
                   grid.getAttribute('aria-colcount') === '50' &&
                   Boolean(cell && cell.textContent.trim().length > 0);
        }, null, {timeout: 30000});
    }

    await page.evaluate(async () => {
        if (document.fonts?.ready) {
            await document.fonts.ready;
        }
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await page.waitForTimeout(SETTLE_WAIT_MS);
}

/**
 * @summary Collects settled DOM observation and enriches Neo provenance via the shared `assertNeoVdomWorkerTopology` helper.
 * @param {import('@playwright/test').Page} page
 * @param {'neo'|'react'} arm
 * @returns {Promise<Object>}
 */
async function collectSettledSnapshotWithProvenance(page, arm) {
    const domSnapshot = await page.evaluate(collectSettledDomObservationInBrowser, arm);
    if (arm === 'neo') {
        const topology = await assertNeoVdomWorkerTopology(page);
        Object.assign(domSnapshot.provenance, topology);
    }
    return domSnapshot;
}

/**
 * @summary Reads the real first record independently of the candidate image (App Worker native Store for Neo; passive data.worker output for React).
 * @param {import('@playwright/test').Page} page
 * @param {'neo'|'react'} arm
 * @param {Object} domSnapshot
 * @returns {Promise<Object>}
 */
async function readIndependentFirstRecord(page, arm, domSnapshot) {
    if (arm === 'neo') {
        const appWorker = page.workers().find(w => /appworker\.js|worker\/App\.mjs/.test(w.url()));
        if (!appWorker) {
            return {
                source         : 'neo-app-worker-store',
                found          : false,
                key            : null,
                recordId       : null,
                firstname      : null,
                lastname       : null,
                counter        : null,
                storeCount     : null,
                appWorkerUrl   : null,
                randomDataBound: true
            };
        }

        const workerInfo = await appWorker.evaluate(() => {
            const grid = Neo.manager?.Component?.items?.find(item => Neo.grid?.Container && item instanceof Neo.grid.Container) ?? null,
                  rec  = grid?.store?.getAt?.(0) ?? null,
                  sm   = grid?.view?.selectionModel ?? null;

            return {
                appWorkerUrl: self.location.href,
                foundGrid   : Boolean(grid),
                storeCount  : grid?.store?.getCount?.() ?? null,
                key         : rec?.id !== undefined && rec?.id !== null ? String(rec.id) : null,
                id          : rec?.id ?? null,
                recordId    : rec ? (grid?.view?.getRecordId?.(rec) ?? null) : null,
                firstname   : rec?.firstname !== undefined && rec?.firstname !== null ? String(rec.firstname) : null,
                lastname    : rec?.lastname !== undefined && rec?.lastname !== null ? String(rec.lastname) : null,
                counter     : rec?.counter ?? null,
                selectedRows: sm?.selectedRows ? [...sm.selectedRows] : null
            };
        });

        domSnapshot.provenance.appWorkerUrl = workerInfo.appWorkerUrl;
        return {
            source         : 'neo-app-worker-store',
            found          : Boolean(workerInfo.foundGrid && workerInfo.key && workerInfo.firstname),
            ...workerInfo,
            randomDataBound: true
        };
    }

    const r = domSnapshot.workerRecord0;
    return {
        source         : 'react-data-worker-message',
        found          : Boolean(r && r.key && r.firstname),
        key            : r?.key ?? null,
        id             : r?.id ?? null,
        recordId       : domSnapshot.domObservation?.recordId ?? null,
        firstname      : r?.firstname ?? null,
        lastname       : r?.lastname ?? null,
        counter        : r?.counter ?? null,
        storeCount     : r?.count ?? null,
        workerUrl      : domSnapshot.provenance?.workerUrl ?? null,
        randomDataBound: true
    };
}

/**
 * @summary Calibrates the browser's `performance.now()` timeline against Chromium's CDP `Performance.getMetrics` monotonic `Timestamp`.
 * @param {import('@playwright/test').CDPSession} cdp
 * @param {import('@playwright/test').Page} page
 * @param {number} [pingCount=8]
 * @returns {Promise<Object>}
 */
async function calibrateCdpMonotonicClock(cdp, page, pingCount = 8) {
    const readCdpTsMs = async () => {
        const {metrics} = await cdp.send('Performance.getMetrics');
        const ts        = metrics.find(m => m.name === 'Timestamp')?.value;
        return Number.isFinite(ts) ? ts * 1000 : null;
    };

    const samples = [];
    for (let i = 0; i < pingCount; i++) {
        const cdpBeforeMs = await readCdpTsMs(),
              pageNowMs   = await page.evaluate(() => performance.now()),
              cdpAfterMs  = await readCdpTsMs();
        if (Number.isFinite(cdpBeforeMs) && Number.isFinite(cdpAfterMs) && Number.isFinite(pageNowMs)) {
            samples.push({cdpBeforeMs, cdpAfterMs, pageNowMs});
        }
    }

    return calibrateMonotonicOrigin(samples);
}

/**
 * @summary Saves legible 2x-upscaled cell crop and padded context crop PNGs for visual inspection.
 * @param {{width: number, height: number, rgba: Buffer}} image
 * @param {{left: number, top: number, right: number, bottom: number}} cellRect
 * @param {{width: number, height: number}} viewport
 * @param {string} outDir
 * @param {string} fileStem
 * @returns {{cell: string, context: string}}
 */
function saveLegibleCropEvidence(image, cellRect, viewport, outDir, fileStem) {
    const cropsDir = path.join(outDir, 'crops');
    fs.mkdirSync(cropsDir, {recursive: true});

    const scaleX      = image.width / viewport.width,
          scaleY      = image.height / viewport.height,
          cellCrop    = cropRgba(image, insetRect(cellRect, 1), scaleX, scaleY),
          contextRect = padRect(cellRect, 72, 32, viewport.width, viewport.height),
          contextCrop = cropRgba(image, contextRect, scaleX, scaleY),
          cellFile    = path.join(cropsDir, `${fileStem}-cell.png`),
          contextFile = path.join(cropsDir, `${fileStem}-context.png`);

    fs.writeFileSync(cellFile, encodePng(upscaleNearestRgba(cellCrop, 2)));
    fs.writeFileSync(contextFile, encodePng(contextCrop));

    return {
        cell   : path.relative(outDir, cellFile),
        context: path.relative(outDir, contextFile)
    };
}

/**
 * @summary Checks whether page visibility remained `'visible'` with zero hidden transitions throughout the load.
 * @param {Object} visibility
 * @returns {{valid: boolean, reasons: string[]}}
 */
function evaluateVisibility(visibility) {
    const reasons = [];
    if (!visibility) {
        return {valid: false, reasons: ['hidden-tab:missing-visibility-state']};
    }
    if (visibility.initialState !== 'visible') {
        reasons.push(`hidden-tab:initialState=${visibility.initialState}`);
    }
    if (visibility.currentState !== 'visible' || visibility.hidden) {
        reasons.push(`hidden-tab:currentState=${visibility.currentState}`);
    }
    const hiddenChange = (visibility.changes || []).find(c => c.hidden || c.state !== 'visible');
    if (hiddenChange) {
        reasons.push(`hidden-tab:transition-at-${hiddenChange.tMs}ms(${hiddenChange.state})`);
    }
    return {valid: reasons.length === 0, reasons};
}

/**
 * @summary Runs one fresh-browser cold navigation (either `screencast-png` capture-on or `capture-off` control) and cleans up every observer, session, page, context, and process.
 * @param {Object} options
 * @returns {Promise<Object>}
 */
async function runColdNavigationAttempt({
    arm,
    url,
    viewport,
    deviceScaleFactor,
    captureMode,
    pair,
    armOrder,
    widthOrderIndex,
    outDir,
    attemptTag
}) {
    const startedAt            = new Date().toISOString(),
          pageErrors           = [],
          frames               = [],
          captureScreencast    = captureMode === 'screencast-png';
    let captureDroppedFrames   = 0,
        browser                = null,
        context                = null,
        page                   = null,
        cdp                    = null;

    try {
        browser = await chromium.launch({headless: true});
        context = await browser.newContext({
            viewport         : {width: viewport.width, height: viewport.height},
            deviceScaleFactor,
            hasTouch         : false
        });
        page = await context.newPage();

        page.on('pageerror', err => pageErrors.push(String(err).slice(0, 300)));
        page.on('console', msg => {
            if (msg.type() === 'error') {
                pageErrors.push(msg.text().slice(0, 300));
            }
        });

        cdp = await context.newCDPSession(page);
        await cdp.send('Network.enable');
        await cdp.send('Network.clearBrowserCache');
        await cdp.send('Network.setCacheDisabled', {cacheDisabled: true});
        await cdp.send('Performance.enable');

        await page.addInitScript({
            content: `(${installFirstReadableProbesInBrowser.toString()})(${JSON.stringify(arm)});`
        });

        let firstPreNavFrameResolve = null;
        const firstPreNavFramePromise = new Promise(resolve => {
            firstPreNavFrameResolve = resolve;
        });

        if (captureScreencast) {
            cdp.on('Page.screencastFrame', params => {
                const {data, metadata, sessionId} = params;
                frames.push({
                    index                : frames.length,
                    cdpTimestampSec      : metadata?.timestamp ?? null,
                    monotonicTimestampSec: metadata?.monotonicTimestamp ?? null,
                    nodeReceivedMs       : performance.now(),
                    metadata,
                    buffer               : Buffer.from(data, 'base64')
                });
                if (firstPreNavFrameResolve) {
                    firstPreNavFrameResolve();
                    firstPreNavFrameResolve = null;
                }
                cdp.send('Page.screencastFrameAck', {sessionId}).catch(() => {
                    captureDroppedFrames++;
                });
            });

            await cdp.send('Page.startScreencast', {format: 'png', everyNthFrame: 1});
            // Ensure screencast pipeline is live on about:blank before navigation begins
            await Promise.race([
                firstPreNavFramePromise,
                new Promise(resolve => setTimeout(resolve, 120))
            ]);
        }

        const navCommandStartNodeMs = performance.now();
        await page.goto(url, {waitUntil: 'load'});
        await waitForGridSettled(page, arm);

        let settledImage          = null,
            settledConfirmationMs = null;

        if (captureScreencast) {
            const shotResult = await cdp.send('Page.captureScreenshot', {format: 'png'});
            settledImage          = decodePng(Buffer.from(shotResult.data, 'base64'));
            settledConfirmationMs = Math.round((await page.evaluate(() => performance.now())) * 1000) / 1000;
            await cdp.send('Page.stopScreencast');
        }

        const clockCalibration = await calibrateCdpMonotonicClock(cdp, page, 8),
              domSnapshot      = await collectSettledSnapshotWithProvenance(page, arm),
              rafInfo          = await page.evaluate(measureRafIntervalInBrowser, 10),
              sourceRecord     = await readIndependentFirstRecord(page, arm, domSnapshot),
              buildCheck       = validateProductionBuild(arm, domSnapshot.provenance),
              visibilityCheck  = evaluateVisibility(domSnapshot.visibility),
              browserVersion   = browser.version();

        // Guard clock domain compatibility between Performance.getMetrics Timestamp and screencast monotonicTimestamp
        let clockAnchor = {
            timeOriginMs     : domSnapshot.timeOrigin,
            monotonicOriginMs: clockCalibration.monotonicOriginMs
        };
        let clockSource = clockCalibration.clockSource;
        const lastMonotonic = frames.at(-1)?.monotonicTimestampSec;
        if (captureScreencast && Number.isFinite(lastMonotonic) && Number.isFinite(clockCalibration.monotonicOriginMs)) {
            const monoRelMs  = lastMonotonic * 1000 - clockCalibration.monotonicOriginMs,
                  epochRelMs = Number.isFinite(frames.at(-1)?.cdpTimestampSec)
                      ? frames.at(-1).cdpTimestampSec * 1000 - domSnapshot.timeOrigin
                      : monoRelMs;
            if (Math.abs(monoRelMs - epochRelMs) > 5000) {
                clockAnchor = {timeOriginMs: domSnapshot.timeOrigin, monotonicOriginMs: null};
                clockSource = 'cdp-epoch-fallback';
            }
        }

        let frameAnalysis = null,
            evidencePaths = null;

        if (captureScreencast && settledImage && domSnapshot.bounds.cellRect) {
            frameAnalysis = findFirstReadableFrame({
                frames,
                settledImage,
                cellRect            : domSnapshot.bounds.cellRect,
                textRect            : domSnapshot.bounds.textRect,
                viewportBounds      : domSnapshot.viewport,
                clockAnchor,
                clockUncertaintyMs  : clockCalibration.clockUncertaintyMs,
                rafIntervalMs       : rafInfo.medianMs,
                buildValid          : buildCheck.valid,
                buildReasons        : buildCheck.reasons,
                visibilityValid     : visibilityCheck.valid,
                visibilityReasons   : visibilityCheck.reasons,
                expectedRecord      : sourceRecord,
                domObservation      : domSnapshot.domObservation,
                captureDroppedFrames
            });

            const settledPaths = saveLegibleCropEvidence(
                settledImage,
                domSnapshot.bounds.cellRect,
                domSnapshot.viewport,
                outDir,
                `${attemptTag}-settled`
            );

            let beforePaths = null,
                matchPaths  = null;

            if (frameAnalysis.precedingNonmatchIndex >= 0) {
                const prevImg = decodePng(frames[frameAnalysis.precedingNonmatchIndex].buffer);
                beforePaths = saveLegibleCropEvidence(
                    prevImg,
                    domSnapshot.bounds.cellRect,
                    domSnapshot.viewport,
                    outDir,
                    `${attemptTag}-before-nonmatching`
                );
            }
            if (frameAnalysis.firstMatchIndex >= 0) {
                const matchImg = decodePng(frames[frameAnalysis.firstMatchIndex].buffer);
                matchPaths = saveLegibleCropEvidence(
                    matchImg,
                    domSnapshot.bounds.cellRect,
                    domSnapshot.viewport,
                    outDir,
                    `${attemptTag}-first-matching`
                );
            }

            evidencePaths = {
                beforeNonmatching: beforePaths,
                firstMatching    : matchPaths,
                settled          : settledPaths
            };
        }

        const fcpMs                = domSnapshot.fcpMs,
              firstDomRowMs        = domSnapshot.firstDomRowMs,
              firstReadableFrameMs = frameAnalysis?.firstReadableFrameMs ?? null,
              fcpToFirstReadableMs = (Number.isFinite(fcpMs) && Number.isFinite(firstReadableFrameMs))
                  ? Math.round((firstReadableFrameMs - fcpMs) * 1000) / 1000
                  : null,
              domToFirstReadableMs = (Number.isFinite(firstDomRowMs) && Number.isFinite(firstReadableFrameMs))
                  ? Math.round((firstReadableFrameMs - firstDomRowMs) * 1000) / 1000
                  : null;

        return {
            attemptTag,
            arm,
            pair,
            armOrder,
            widthOrderIndex,
            startedAt,
            finishedAt          : new Date().toISOString(),
            navDurationNodeMs   : Math.round((performance.now() - navCommandStartNodeMs) * 1000) / 1000,
            captureMode,
            viewport,
            deviceScaleFactor,
            emulation           : {
                headless         : true,
                chromiumVersion  : browserVersion,
                viewportEmulation: true,
                realHardware     : false,
                hasTouch         : false
            },
            cacheState          : {cleared: true, disabled: true},
            settingsPanelInitial: 'closed',
            visibility          : {
                ...domSnapshot.visibility,
                valid  : visibilityCheck.valid,
                reasons: visibilityCheck.reasons
            },
            provenance          : {
                ...domSnapshot.provenance,
                url,
                buildValid  : buildCheck.valid,
                buildReasons: buildCheck.reasons
            },
            gridDimensions      : {
                ariaRowCount: domSnapshot.ariaRowCount,
                ariaColCount: domSnapshot.ariaColCount
            },
            sourceRecord,
            domObservation      : domSnapshot.domObservation,
            bounds              : {
                cellRect    : domSnapshot.bounds.cellRect,
                textRect    : domSnapshot.bounds.textRect,
                cropCellRect: frameAnalysis?.cropCellRect ?? null,
                cropTextRect: frameAnalysis?.cropTextRect ?? null,
                viewportRect: domSnapshot.viewport
            },
            clock               : {
                clockSource,
                timeOriginMs            : domSnapshot.timeOrigin,
                monotonicOriginMs       : clockAnchor.monotonicOriginMs,
                clockUncertaintyMs      : clockCalibration.clockUncertaintyMs,
                minRttMs                : clockCalibration.minRttMs,
                driftMs                 : clockCalibration.driftMs,
                rafIntervalMs           : rafInfo.medianMs,
                observedFrameIntervalsMs: frameAnalysis?.observedFrameIntervalsMs ?? null
            },
            observations        : {
                fcpMs,
                fpMs                       : domSnapshot.fpMs,
                firstDomRowMs,
                firstDomRowText            : domSnapshot.firstDomRowText,
                firstDomRowSourceKey       : domSnapshot.firstDomRowSourceKey,
                precedingNonmatchingFrameMs: frameAnalysis?.precedingNonmatchingMs ?? null,
                firstReadableFrameMs,
                matchBracketMs             : frameAnalysis?.matchBracketMs ?? null,
                uncertaintyIntervalMs      : frameAnalysis?.uncertaintyIntervalMs ?? null,
                settledConfirmationMs,
                fcpToFirstReadableMs,
                domToFirstReadableMs
            },
            readability         : captureScreencast ? {
                supported              : frameAnalysis?.supported ?? false,
                readable               : frameAnalysis?.readable ?? false,
                skippedFrame           : frameAnalysis?.skippedFrame ?? true,
                skippedReasons         : frameAnalysis?.skippedReasons ?? ['capture-missing'],
                frameCount             : frameAnalysis?.frameCount ?? 0,
                firstMatchIndex        : frameAnalysis?.firstMatchIndex ?? -1,
                precedingNonmatchIndex : frameAnalysis?.precedingNonmatchIndex ?? -1,
                settledSelfCheck       : frameAnalysis?.settledSelfCheck ?? null,
                firstMatchFrameMetrics : frameAnalysis && frameAnalysis.firstMatchIndex >= 0
                    ? frameAnalysis.timeline[frameAnalysis.firstMatchIndex]
                    : null,
                precedingFrameMetrics  : frameAnalysis && frameAnalysis.precedingNonmatchIndex >= 0
                    ? frameAnalysis.timeline[frameAnalysis.precedingNonmatchIndex]
                    : null
            } : {
                supported: false,
                readable : null,
                note     : 'Capture-disabled control: measures FCP and first DOM row without screencast or screenshots.'
            },
            evidencePaths,
            pageErrors          : [...new Set(pageErrors)].slice(0, 10)
        };
    } finally {
        if (page) {
            await page.evaluate(cleanupFirstReadableProbesInBrowser).catch(() => {});
        }
        if (cdp) {
            await cdp.detach().catch(() => {});
        }
        if (page) {
            await page.close().catch(() => {});
        }
        if (context) {
            await context.close().catch(() => {});
        }
        if (browser) {
            await browser.close().catch(() => {});
        }
    }
}

/**
 * @summary Opens a clean settled page for untimed negative/separation controls and returns cleanup handles.
 * @param {Object} options
 * @returns {Promise<Object>}
 */
async function openUntimedControlSession({arm, url, viewport, deviceScaleFactor = 1, hasTouch = false}) {
    const browser = await chromium.launch({headless: true}),
          context = await browser.newContext({
              viewport         : {width: viewport.width, height: viewport.height},
              deviceScaleFactor,
              hasTouch
          }),
          page    = await context.newPage(),
          cdp     = await context.newCDPSession(page);

    await cdp.send('Network.enable');
    await cdp.send('Network.clearBrowserCache');
    await cdp.send('Network.setCacheDisabled', {cacheDisabled: true});

    await page.addInitScript({
        content: `(${installFirstReadableProbesInBrowser.toString()})(${JSON.stringify(arm)});`
    });

    await page.goto(url, {waitUntil: 'load'});
    await waitForGridSettled(page, arm);

    const domSnapshot  = await collectSettledSnapshotWithProvenance(page, arm),
          sourceRecord = await readIndependentFirstRecord(page, arm, domSnapshot),
          buildCheck   = validateProductionBuild(arm, domSnapshot.provenance),
          visCheck     = evaluateVisibility(domSnapshot.visibility);

    const captureDecodedScreenshot = async () => {
        const res = await cdp.send('Page.captureScreenshot', {format: 'png'});
        return decodePng(Buffer.from(res.data, 'base64'));
    };

    const close = async () => {
        await page.evaluate(cleanupFirstReadableProbesInBrowser).catch(() => {});
        await cdp.detach().catch(() => {});
        await page.close().catch(() => {});
        await context.close().catch(() => {});
        await browser.close().catch(() => {});
    };

    return {browser, context, page, cdp, domSnapshot, sourceRecord, buildCheck, visCheck, captureDecodedScreenshot, close};
}

/**
 * @summary Toggles the real Big Data settings panel and waits for the CSS slide transition to finish.
 * @param {import('@playwright/test').Page} page
 * @param {'neo'|'react'} arm
 * @param {'open'|'closed'} targetState
 */
async function setRealSettingsPanelState(page, arm, targetState) {
    if (arm === 'neo') {
        await page.locator('.controls-container-button').click();
        // Move pointer off the grid so closing the drawer does not leave CSS :hover on row 0
        await page.mouse.move(0, 0);
        if (targetState === 'open') {
            await page.waitForSelector('.bigdata-controls-container.neo-expanded');
        } else {
            await page.waitForFunction(() => !document.querySelector('.bigdata-controls-container')?.classList.contains('neo-expanded'));
        }
        // Neo panel uses a 250ms right transition + 250ms timeout before toggling margin-right
        await page.waitForTimeout(450);
    } else {
        await page.locator('button.hamburger-button').click();
        await page.mouse.move(0, 0);
        if (targetState === 'open') {
            await page.waitForSelector('.controls-panel.open');
        } else {
            await page.waitForSelector('.controls-panel.closed');
        }
        // React panel uses a 300ms transform transition
        await page.waitForTimeout(450);
    }
}

test.describe('Narrow-screen first readable Grid row (#59)', () => {
    test('measures cold-navigation FCP, first DOM row, and first readable frame across all widths plus required negative and separation controls', async ({headless, browserName}, testInfo) => {
        test.skip(browserName !== 'chromium', 'CDP Page.startScreencast and monotonic clock calibration require Chromium.');
        test.setTimeout(240000);

        expect(headless, 'first-readable benchmark must run headless').toBe(true);
        expect(testInfo.project.name, 'must run under chromium-prod').toBe('chromium-prod');

        const arm               = process.env.FRAMEWORK === 'react' ? 'react' : 'neo',
              baseURL           = testInfo.project.use.baseURL,
              prodUrl           = arm === 'neo' ? new URL('apps/bigdata/', baseURL).href : new URL('/', baseURL).href,
              deviceScaleFactor = Number(process.env.NEO_FIRST_READABLE_DPR || 1),
              pair              = Number(process.env.NEO_FIRST_READABLE_PAIR || 1),
              armOrder          = process.env.NEO_FIRST_READABLE_ARM_ORDER || arm,
              runControls       = process.env.NEO_FIRST_READABLE_RUN_CONTROLS !== '0',
              widthSpecs        = (process.env.NEO_FIRST_READABLE_WIDTHS || DEFAULT_WIDTH_SPECS).split(',').map(s => s.trim()).filter(Boolean),
              viewports         = widthSpecs.map(parseViewportSpec),
              timestamp         = new Date().toISOString().replace(/[:.]/g, '-'),
              outDir            = path.resolve(process.env.NEO_FIRST_READABLE_OUT || path.join('test-results-data', 'first-readable-narrow', `standalone-${arm}-${timestamp}`));

        fs.mkdirSync(outDir, {recursive: true});

        const armOutFile = path.join(outDir, `arm-p${pair}-${arm}.json`);
        fs.rmSync(armOutFile, {force: true});

        const attempts = [];
        let controls   = runControls ? {} : null;

        try {
            /* ---------------- 1. Cold-navigation scored loads + capture-off controls ---------------- */
            for (let i = 0; i < viewports.length; i++) {
                const viewport   = viewports[i],
                      scoredTag  = `p${pair}-${arm}-${viewport.label}-capture-on`,
                      controlTag = `p${pair}-${arm}-${viewport.label}-capture-off`;

                // Capture-on scored cold navigation (capture started BEFORE navigation); store before checking
                let scored;
                try {
                    scored = await runColdNavigationAttempt({
                        arm,
                        url            : prodUrl,
                        viewport,
                        deviceScaleFactor,
                        captureMode    : 'screencast-png',
                        pair,
                        armOrder,
                        widthOrderIndex: i,
                        outDir,
                        attemptTag     : scoredTag
                    });
                } catch (error) {
                    scored = buildFailedAttemptRecord({
                        attemptTag     : scoredTag,
                        arm,
                        pair,
                        armOrder,
                        widthOrderIndex: i,
                        captureMode    : 'screencast-png',
                        viewport,
                        deviceScaleFactor,
                        error
                    });
                }

                attempts.push(scored);

                expect.soft(scored.error ?? null, `${arm} ${viewport.label} capture-on attempt error: ${scored.error ?? 'none'}`).toBeNull();
                if (!scored.error) {
                    expect.soft(scored.provenance.buildValid, `${arm} ${viewport.label} must load production bundle: ${scored.provenance.buildReasons.join(', ')}`).toBe(true);
                    expect.soft(scored.visibility.valid, `${arm} ${viewport.label} must stay visible`).toBe(true);
                    expect.soft(scored.sourceRecord.found, `${arm} ${viewport.label} must resolve independent first record`).toBe(true);
                    expect.soft(scored.domObservation.text, `${arm} ${viewport.label} DOM text must match independent record`).toBe(scored.sourceRecord.firstname);
                    expect.soft(scored.observations.fcpMs, `${arm} ${viewport.label} must record browser FCP`).not.toBeNull();
                    expect.soft(scored.observations.firstDomRowMs, `${arm} ${viewport.label} must record first DOM row`).not.toBeNull();
                    expect.soft(scored.readability.readable, `${arm} ${viewport.label} must capture a readable frame (${JSON.stringify(scored.readability.skippedReasons)})`).toBe(true);
                    expect.soft(scored.readability.precedingNonmatchIndex, `${arm} ${viewport.label} must retain preceding nonmatching frame`).toBeGreaterThanOrEqual(0);
                    expect.soft(scored.evidencePaths?.beforeNonmatching?.cell).toBeTruthy();
                    expect.soft(scored.evidencePaths?.firstMatching?.cell).toBeTruthy();
                    expect.soft(scored.evidencePaths?.settled?.cell).toBeTruthy();
                }

                // Capture-disabled control at the same viewport (no screencast, no screenshots); store before checking
                let control;
                try {
                    control = await runColdNavigationAttempt({
                        arm,
                        url            : prodUrl,
                        viewport,
                        deviceScaleFactor,
                        captureMode    : 'capture-off',
                        pair,
                        armOrder,
                        widthOrderIndex: i,
                        outDir,
                        attemptTag     : controlTag
                    });
                } catch (error) {
                    control = buildFailedAttemptRecord({
                        attemptTag     : controlTag,
                        arm,
                        pair,
                        armOrder,
                        widthOrderIndex: i,
                        captureMode    : 'capture-off',
                        viewport,
                        deviceScaleFactor,
                        error
                    });
                }

                attempts.push(control);

                expect.soft(control.error ?? null, `${arm} ${viewport.label} capture-off attempt error: ${control.error ?? 'none'}`).toBeNull();
                if (!control.error) {
                    expect.soft(control.provenance.buildValid, `${arm} ${viewport.label} capture-off must load production bundle`).toBe(true);
                    expect.soft(control.visibility.valid).toBe(true);
                    expect.soft(control.sourceRecord.found).toBe(true);
                    expect.soft(control.observations.fcpMs).not.toBeNull();
                    expect.soft(control.observations.firstDomRowMs).not.toBeNull();
                }
            }

            /* ---------------- 2. Untimed negative & separation controls ---------------- */
            if (runControls) {
                // 2a. Real 360px opaque settings panel negative control + partial cover leaving text center exposed
                const v360 = parseViewportSpec('360x800');
                const panelSession = await openUntimedControlSession({arm, url: prodUrl, viewport: v360, deviceScaleFactor});

                try {
                    const {page, domSnapshot, sourceRecord, buildCheck, visCheck, captureDecodedScreenshot} = panelSession,
                          cellRect     = domSnapshot.bounds.cellRect,
                          textRect     = domSnapshot.bounds.textRect,
                          cropCellRect = insetRect(cellRect, 1),
                          cropTextRect = textRect ? padRect(textRect, 1, 1, v360.width, v360.height) : null,
                          baselineImg  = await captureDecodedScreenshot(),
                          scaleX       = baselineImg.width / v360.width,
                          scaleY       = baselineImg.height / v360.height,
                          refCellCrop  = cropRgba(baselineImg, cropCellRect, scaleX, scaleY),
                          refTextCrop  = cropTextRect ? cropRgba(baselineImg, cropTextRect, scaleX, scaleY) : null;

                    const baselineEval = evaluateReadabilityCandidate({
                        buildValid       : buildCheck.valid,
                        buildReasons     : buildCheck.reasons,
                        visibilityValid  : visCheck.valid,
                        visibilityReasons: visCheck.reasons,
                        expectedRecord   : sourceRecord,
                        domObservation   : domSnapshot.domObservation,
                        targetBounds     : cropTextRect || cropCellRect,
                        viewportBounds   : domSnapshot.viewport,
                        candidateCellCrop: refCellCrop,
                        referenceCellCrop: refCellCrop,
                        candidateTextCrop: refTextCrop,
                        referenceTextCrop: refTextCrop
                    });
                    const baselinePaths = saveLegibleCropEvidence(baselineImg, cellRect, v360, outDir, `ctrl-${arm}-360-panel-closed-before`);

                    // Open the REAL settings panel at 360px
                    await setRealSettingsPanelState(page, arm, 'open');
                    const panelOpenDom  = await page.evaluate(collectSettledDomObservationInBrowser, arm),
                          panelOpenImg  = await captureDecodedScreenshot(),
                          openCellCrop  = cropRgba(panelOpenImg, cropCellRect, panelOpenImg.width / v360.width, panelOpenImg.height / v360.height),
                          openTextCrop  = cropTextRect ? cropRgba(panelOpenImg, cropTextRect, panelOpenImg.width / v360.width, panelOpenImg.height / v360.height) : null,
                          panelOpenEval = evaluateReadabilityCandidate({
                              buildValid       : buildCheck.valid,
                              buildReasons     : buildCheck.reasons,
                              visibilityValid  : visCheck.valid,
                              visibilityReasons: visCheck.reasons,
                              expectedRecord   : sourceRecord,
                              domObservation   : panelOpenDom.domObservation,
                              targetBounds     : cropTextRect || cropCellRect,
                              viewportBounds   : panelOpenDom.viewport,
                              candidateCellCrop: openCellCrop,
                              referenceCellCrop: refCellCrop,
                              candidateTextCrop: openTextCrop,
                              referenceTextCrop: refTextCrop
                          });

                    const panelOpenPaths = saveLegibleCropEvidence(panelOpenImg, cellRect, v360, outDir, `ctrl-${arm}-360-panel-open`);

                    // Close the REAL settings panel and prove readable name returns
                    await setRealSettingsPanelState(page, arm, 'closed');
                    const panelClosedDom  = await page.evaluate(collectSettledDomObservationInBrowser, arm),
                          panelClosedImg  = await captureDecodedScreenshot(),
                          closedCellCrop  = cropRgba(panelClosedImg, cropCellRect, panelClosedImg.width / v360.width, panelClosedImg.height / v360.height),
                          closedTextCrop  = cropTextRect ? cropRgba(panelClosedImg, cropTextRect, panelClosedImg.width / v360.width, panelClosedImg.height / v360.height) : null,
                          panelClosedEval = evaluateReadabilityCandidate({
                              buildValid       : buildCheck.valid,
                              buildReasons     : buildCheck.reasons,
                              visibilityValid  : visCheck.valid,
                              visibilityReasons: visCheck.reasons,
                              expectedRecord   : sourceRecord,
                              domObservation   : panelClosedDom.domObservation,
                              targetBounds     : cropTextRect || cropCellRect,
                              viewportBounds   : panelClosedDom.viewport,
                              candidateCellCrop: closedCellCrop,
                              referenceCellCrop: refCellCrop,
                              candidateTextCrop: closedTextCrop,
                              referenceTextCrop: refTextCrop
                          });

                    const panelClosedPaths = saveLegibleCropEvidence(panelClosedImg, cellRect, v360, outDir, `ctrl-${arm}-360-panel-closed-after`);

                    controls.panelOcclusion360 = {
                        viewport       : v360,
                        sourceRecord,
                        baseline       : {readable: baselineEval.readable, evidencePaths: baselinePaths},
                        panelOpen      : {
                            existingDomCheckPassed: panelOpenDom.domObservation.existingDomCheckPassed,
                            frameReadable         : panelOpenEval.readable,
                            reasons               : panelOpenEval.reasons,
                            cellMismatchRatio     : panelOpenEval.cellComparison.mismatchRatio,
                            evidencePaths         : panelOpenPaths
                        },
                        panelClosed    : {
                            existingDomCheckPassed: panelClosedDom.domObservation.existingDomCheckPassed,
                            frameReadable         : panelClosedEval.readable,
                            cellMismatchRatio     : panelClosedEval.cellComparison.mismatchRatio,
                            evidencePaths         : panelClosedPaths
                        }
                    };

                    expect.soft(baselineEval.readable, `${arm} 360px settings-closed baseline must be readable`).toBe(true);
                    // Existing DOM check can still pass while the frame check REFUSES the occluded cell
                    expect.soft(panelOpenDom.domObservation.existingDomCheckPassed, `${arm} 360px existing DOM check passes while panel is open`).toBe(true);
                    expect.soft(panelOpenEval.readable, `${arm} 360px frame check must REFUSE occluded cell while settings panel is open`).toBe(false);
                    expect.soft(panelOpenEval.reasons.some(r => r.startsWith('visual-mismatch-or-occluded:'))).toBe(true);
                    expect.soft(panelClosedEval.readable, `${arm} 360px frame check must recover once settings panel closes`).toBe(true);

                    // 2b. Partial cover leaving the EXACT text center exposed (proves we never rely on center-point hit testing alone)
                    const partialRect = {
                        left  : Math.floor((textRect || cellRect).left),
                        top   : Math.floor((textRect || cellRect).top),
                        width : Math.max(8, Math.floor(((textRect || cellRect).width) * 0.35)),
                        height: Math.ceil((textRect || cellRect).height)
                    };
                    const centerPoint = {
                        x: (textRect || cellRect).left + (textRect || cellRect).width / 2,
                        y: (textRect || cellRect).top + (textRect || cellRect).height / 2
                    };

                    const centerHit = await page.evaluate(({rect, center, cellSel}) => {
                        const el = document.createElement('div');
                        el.id = '__neo-test-partial-cover';
                        el.style.cssText = `position:fixed;left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px;background:#b91c1c;z-index:2147483646;pointer-events:auto;`;
                        document.body.appendChild(el);
                        const hit     = document.elementFromPoint(center.x, center.y),
                              target  = document.querySelector(cellSel),
                              exposed = Boolean(hit && target && (hit === target || target.contains(hit) || hit.contains(target)) && hit.id !== '__neo-test-partial-cover');
                        return {exposed, hitTag: hit?.tagName ?? null, hitClass: hit?.className ?? null};
                    }, {
                        rect   : partialRect,
                        center : centerPoint,
                        cellSel: arm === 'neo' ? '.neo-grid-row[data-row-id="0"] .neo-grid-cell[data-field="firstname"]' : '.ag-row[row-index="0"] .ag-cell[col-id="firstname"]'
                    });

                    const partialImg  = await captureDecodedScreenshot(),
                          partCell    = cropRgba(partialImg, cropCellRect, partialImg.width / v360.width, partialImg.height / v360.height),
                          partText    = cropTextRect ? cropRgba(partialImg, cropTextRect, partialImg.width / v360.width, partialImg.height / v360.height) : null,
                          partialEval = evaluateReadabilityCandidate({
                              buildValid       : buildCheck.valid,
                              buildReasons     : buildCheck.reasons,
                              visibilityValid  : visCheck.valid,
                              visibilityReasons: visCheck.reasons,
                              expectedRecord   : sourceRecord,
                              domObservation   : panelClosedDom.domObservation,
                              targetBounds     : cropTextRect || cropCellRect,
                              viewportBounds   : panelClosedDom.viewport,
                              candidateCellCrop: partCell,
                              referenceCellCrop: refCellCrop,
                              candidateTextCrop: partText,
                              referenceTextCrop: refTextCrop
                          });

                    const partialPaths = saveLegibleCropEvidence(partialImg, cellRect, v360, outDir, `ctrl-${arm}-360-partial-cover-center-exposed`);

                    // Clean up partial cover overlay immediately
                    await page.evaluate(() => document.getElementById('__neo-test-partial-cover')?.remove());

                    controls.partialCoverCenterExposed360 = {
                        viewport             : v360,
                        coverRect            : partialRect,
                        textCenterPoint      : centerPoint,
                        textCenterExposed    : centerHit.exposed,
                        centerHitElement     : centerHit,
                        frameReadable        : partialEval.readable,
                        reasons              : partialEval.reasons,
                        textTileMismatchRatio: partialEval.textComparison?.tileMismatchRatios ?? null,
                        cellMismatchRatio    : partialEval.cellComparison.mismatchRatio,
                        evidencePaths        : partialPaths
                    };

                    expect.soft(centerHit.exposed, `${arm} text center must remain exposed for partial-cover negative control`).toBe(true);
                    expect.soft(partialEval.readable, `${arm} frame check must REFUSE partial cover even when text center is exposed`).toBe(false);
                    expect.soft(partialEval.reasons.some(r => r.startsWith('visual-mismatch-or-occluded:'))).toBe(true);

                    // 2c. Live-crop rejection checks (wrong name, empty content, hidden tab)
                    const alternateName = sourceRecord.firstname === 'Amanda' ? 'Thomas' : 'Amanda';
                    const wrongNameCheck = evaluateReadabilityCandidate({
                        buildValid       : true,
                        visibilityValid  : true,
                        expectedRecord   : {...sourceRecord, firstname: alternateName},
                        domObservation   : domSnapshot.domObservation,
                        targetBounds     : cropTextRect || cropCellRect,
                        viewportBounds   : domSnapshot.viewport,
                        candidateCellCrop: refCellCrop,
                        referenceCellCrop: refCellCrop
                    });

                    const emptyBlankCrop = {width: refCellCrop.width, height: refCellCrop.height, rgba: Buffer.alloc(refCellCrop.width * refCellCrop.height * 4, 30)};
                    const emptyContentCheck = evaluateReadabilityCandidate({
                        buildValid       : true,
                        visibilityValid  : true,
                        expectedRecord   : sourceRecord,
                        domObservation   : {...domSnapshot.domObservation, text: ''},
                        targetBounds     : cropTextRect || cropCellRect,
                        viewportBounds   : domSnapshot.viewport,
                        candidateCellCrop: emptyBlankCrop,
                        referenceCellCrop: emptyBlankCrop
                    });

                    const hiddenTabCheck = evaluateReadabilityCandidate({
                        buildValid       : true,
                        visibilityValid  : false,
                        visibilityReasons: ['hidden-tab:currentState=hidden'],
                        expectedRecord   : sourceRecord,
                        domObservation   : domSnapshot.domObservation,
                        targetBounds     : cropTextRect || cropCellRect,
                        viewportBounds   : domSnapshot.viewport,
                        candidateCellCrop: refCellCrop,
                        referenceCellCrop: refCellCrop
                    });

                    controls.rejectionControls = {
                        wrongName   : {rejected: !wrongNameCheck.readable, reasons: wrongNameCheck.reasons},
                        emptyContent: {rejected: !emptyContentCheck.readable, reasons: emptyContentCheck.reasons},
                        hiddenTab   : {rejected: !hiddenTabCheck.readable, reasons: hiddenTabCheck.reasons}
                    };

                    expect.soft(wrongNameCheck.readable).toBe(false);
                    expect.soft(wrongNameCheck.reasons.some(r => r.startsWith('wrong-name:'))).toBe(true);
                    expect.soft(emptyContentCheck.readable).toBe(false);
                    expect.soft(emptyContentCheck.reasons.some(r => r.startsWith('empty-content:'))).toBe(true);
                    expect.soft(emptyContentCheck.reasons.some(r => r.startsWith('empty-visual-content:'))).toBe(true);
                    expect.soft(hiddenTabCheck.readable).toBe(false);
                    expect.soft(hiddenTabCheck.reasons.some(r => r.startsWith('hidden-tab:'))).toBe(true);
                } finally {
                    await panelSession.close();
                }

                // 2d. Live wrong-build negative control (against the real unbundled dev server URL!)
                const devUrl = arm === 'neo'
                    ? new URL('/apps/bigdata/', baseURL).href
                    : 'http://localhost:5174/';
                let wrongBuildControl = null;
                let devReachable = false;
                try {
                    const probeRes = await fetch(devUrl);
                    devReachable = probeRes.ok;
                } catch {
                    devReachable = false;
                }

                if (devReachable) {
                    const devSession = await openUntimedControlSession({arm, url: devUrl, viewport: v360, deviceScaleFactor});
                    try {
                        wrongBuildControl = {
                            liveDevServerChecked: true,
                            devUrl,
                            rejected            : !devSession.buildCheck.valid,
                            reasons             : devSession.buildCheck.reasons
                        };
                        expect.soft(devSession.buildCheck.valid, `${arm} build gate must reject live dev build at ${devUrl}`).toBe(false);
                        expect.soft(devSession.buildCheck.reasons.some(r => r.startsWith('wrong-build:'))).toBe(true);
                    } finally {
                        await devSession.close();
                    }
                } else {
                    const syntheticDev = validateProductionBuild(arm, arm === 'neo'
                        ? {pathname: '/apps/bigdata/', neoEnvironment: 'development', appWorkerUrl: 'http://localhost:8080/node_modules/neo.mjs/src/worker/App.mjs', engineProvenance: null}
                        : {scripts: ['/@vite/client', '/src/main.jsx'], workerUrl: 'http://localhost:5174/src/data.worker.js'});
                    wrongBuildControl = {
                        liveDevServerChecked: false,
                        devUrl,
                        rejected            : !syntheticDev.valid,
                        reasons             : syntheticDev.reasons
                    };
                    expect.soft(syntheticDev.valid).toBe(false);
                }
                controls.rejectionControls ??= {};
                controls.rejectionControls.wrongBuild = wrongBuildControl;

                // 2e. Unobscured desktop 1280x720 control (settings closed AND settings open)
                const v1280 = parseViewportSpec('1280x720');
                const desktopSession = await openUntimedControlSession({arm, url: prodUrl, viewport: v1280, deviceScaleFactor});
                try {
                    const {page, domSnapshot, sourceRecord, buildCheck, visCheck, captureDecodedScreenshot} = desktopSession,
                          cellRect     = domSnapshot.bounds.cellRect,
                          textRect     = domSnapshot.bounds.textRect,
                          cropCellRect = insetRect(cellRect, 1),
                          cropTextRect = textRect ? padRect(textRect, 1, 1, v1280.width, v1280.height) : null,
                          closedImg    = await captureDecodedScreenshot(),
                          refCellCrop  = cropRgba(closedImg, cropCellRect, closedImg.width / v1280.width, closedImg.height / v1280.height),
                          refTextCrop  = cropTextRect ? cropRgba(closedImg, cropTextRect, closedImg.width / v1280.width, closedImg.height / v1280.height) : null;

                    const closedEval = evaluateReadabilityCandidate({
                        buildValid       : buildCheck.valid,
                        visibilityValid  : visCheck.valid,
                        expectedRecord   : sourceRecord,
                        domObservation   : domSnapshot.domObservation,
                        targetBounds     : cropTextRect || cropCellRect,
                        viewportBounds   : domSnapshot.viewport,
                        candidateCellCrop: refCellCrop,
                        referenceCellCrop: refCellCrop,
                        candidateTextCrop: refTextCrop,
                        referenceTextCrop: refTextCrop
                    });

                    await setRealSettingsPanelState(page, arm, 'open');
                    const openDom  = await page.evaluate(collectSettledDomObservationInBrowser, arm),
                          openImg  = await captureDecodedScreenshot(),
                          openCell = cropRgba(openImg, cropCellRect, openImg.width / v1280.width, openImg.height / v1280.height),
                          openText = cropTextRect ? cropRgba(openImg, cropTextRect, openImg.width / v1280.width, openImg.height / v1280.height) : null,
                          openEval = evaluateReadabilityCandidate({
                              buildValid       : buildCheck.valid,
                              visibilityValid  : visCheck.valid,
                              expectedRecord   : sourceRecord,
                              domObservation   : openDom.domObservation,
                              targetBounds     : cropTextRect || cropCellRect,
                              viewportBounds   : openDom.viewport,
                              candidateCellCrop: openCell,
                              referenceCellCrop: refCellCrop,
                              candidateTextCrop: openText,
                              referenceTextCrop: refTextCrop
                          });

                    controls.desktopUnobscured1280 = {
                        viewport                 : v1280,
                        sourceRecord,
                        settingsClosedReadable   : closedEval.readable,
                        settingsOpenStillReadable: openEval.readable,
                        settingsOpenMismatchRatio: openEval.cellComparison.mismatchRatio
                    };

                    expect.soft(closedEval.readable, `${arm} 1280px desktop closed control must be readable`).toBe(true);
                    expect.soft(openEval.readable, `${arm} 1280px desktop firstname column must remain unobscured even with panel open`).toBe(true);
                } finally {
                    await desktopSession.close();
                }

                // 2f. Transparent input-shield separation control (untimed, 360x800, hasTouch: true)
                // Keeps visual readability and input actionability strictly separate!
                const shieldSession = await openUntimedControlSession({arm, url: prodUrl, viewport: v360, deviceScaleFactor, hasTouch: true});
                try {
                    const {page, domSnapshot, sourceRecord, buildCheck, visCheck, captureDecodedScreenshot} = shieldSession,
                          cellRect     = domSnapshot.bounds.cellRect,
                          textRect     = domSnapshot.bounds.textRect,
                          cropCellRect = insetRect(cellRect, 1),
                          cropTextRect = textRect ? padRect(textRect, 1, 1, v360.width, v360.height) : null,
                          tapPoint     = {
                              x: Math.round(cellRect.left + cellRect.width / 2),
                              y: Math.round(cellRect.top + cellRect.height / 2)
                          },
                          baseImg      = await captureDecodedScreenshot(),
                          refCellCrop  = cropRgba(baseImg, cropCellRect, baseImg.width / v360.width, baseImg.height / v360.height),
                          refTextCrop  = cropTextRect ? cropRgba(baseImg, cropTextRect, baseImg.width / v360.width, baseImg.height / v360.height) : null;

                    const unshieldedReadEval = evaluateReadabilityCandidate({
                        buildValid       : buildCheck.valid,
                        buildReasons     : buildCheck.reasons,
                        visibilityValid  : visCheck.valid,
                        visibilityReasons: visCheck.reasons,
                        expectedRecord   : sourceRecord,
                        domObservation   : domSnapshot.domObservation,
                        targetBounds     : cropTextRect || cropCellRect,
                        viewportBounds   : domSnapshot.viewport,
                        candidateCellCrop: refCellCrop,
                        referenceCellCrop: refCellCrop,
                        candidateTextCrop: refTextCrop,
                        referenceTextCrop: refTextCrop
                    });

                    const basePaths = saveLegibleCropEvidence(baseImg, cellRect, v360, outDir, `ctrl-${arm}-360-shield-baseline`);

                    // Install passive row-tap listener + transparent input-catching shield
                    await page.evaluate((currentArm) => {
                        window.__shieldTestState = {shieldHits: 0, rowEvents: []};

                        const onDocClick = (event) => {
                            const rowSel = currentArm === 'neo' ? '.neo-grid-row' : '.ag-row',
                                  idSel  = currentArm === 'neo' ? '.neo-grid-cell[data-field="id"]' : '.ag-cell[col-id="id"]',
                                  row    = event.target?.closest?.(rowSel);
                            if (row) {
                                window.__shieldTestState.rowEvents.push({
                                    type     : event.type,
                                    sourceKey: row.querySelector(idSel)?.textContent?.trim() ?? null,
                                    rowIndex : row.getAttribute('data-row-id') ?? row.getAttribute('row-index') ?? null,
                                    recordId : row.getAttribute('data-record-id') ?? row.getAttribute('row-id') ?? null
                                });
                            }
                        };
                        document.addEventListener('click', onDocClick, true);
                        window.__shieldTestState.cleanupDoc = () => document.removeEventListener('click', onDocClick, true);

                        const shield = document.createElement('div');
                        shield.id = '__neo-test-transparent-shield';
                        shield.style.cssText = 'position:fixed;inset:0;background:transparent;pointer-events:auto;z-index:2147483647;touch-action:none;';
                        const onShield = (e) => {
                            window.__shieldTestState.shieldHits++;
                            e.stopPropagation();
                            e.preventDefault();
                        };
                        shield.addEventListener('touchstart', onShield, {passive: false});
                        shield.addEventListener('pointerdown', onShield);
                        shield.addEventListener('click', onShield);
                        document.body.appendChild(shield);
                    }, arm);

                    // Shielded readability check: crop must stay readable & byte-identical to unshielded baseline
                    const shieldedImg  = await captureDecodedScreenshot(),
                          shCellCrop   = cropRgba(shieldedImg, cropCellRect, shieldedImg.width / v360.width, shieldedImg.height / v360.height),
                          shTextCrop   = cropTextRect ? cropRgba(shieldedImg, cropTextRect, shieldedImg.width / v360.width, shieldedImg.height / v360.height) : null,
                          shReadEval   = evaluateReadabilityCandidate({
                              buildValid       : buildCheck.valid,
                              visibilityValid  : visCheck.valid,
                              expectedRecord   : sourceRecord,
                              domObservation   : domSnapshot.domObservation,
                              targetBounds     : cropTextRect || cropCellRect,
                              viewportBounds   : domSnapshot.viewport,
                              candidateCellCrop: shCellCrop,
                              referenceCellCrop: refCellCrop,
                              candidateTextCrop: shTextCrop,
                              referenceTextCrop: refTextCrop
                          }),
                          shieldedPaths = saveLegibleCropEvidence(shieldedImg, cellRect, v360, outDir, `ctrl-${arm}-360-shield-active`);

                    // Shielded tap: must miss the intended row
                    await page.touchscreen.tap(tapPoint.x, tapPoint.y);
                    await page.waitForTimeout(250);

                    const readSelectionState = async () => {
                        const domSel = await page.evaluate((currentArm) => {
                            const row = document.querySelector(currentArm === 'neo' ? '.neo-grid-row[data-row-id="0"]' : '.ag-row[row-index="0"]');
                            return {
                                shieldHits  : window.__shieldTestState?.shieldHits ?? 0,
                                rowEvents   : [...(window.__shieldTestState?.rowEvents ?? [])],
                                ariaSelected: row?.getAttribute('aria-selected') ?? null,
                                rowClassName: row?.className ?? null,
                                domSelected : currentArm === 'neo'
                                    ? Boolean(row?.classList.contains('neo-selected') || row?.getAttribute('aria-selected') === 'true')
                                    : Boolean(row?.classList.contains('ag-row-selected') || row?.getAttribute('aria-selected') === 'true'),
                                domFocused  : currentArm === 'react' ? Boolean(row?.classList.contains('ag-row-focus')) : null
                            };
                        }, arm);

                        let workerSelection = null;
                        if (arm === 'neo') {
                            const appWorker = page.workers().find(w => /appworker\.js|worker\/App\.mjs/.test(w.url()));
                            if (appWorker) {
                                workerSelection = await appWorker.evaluate(() => {
                                    const grid         = Neo.manager?.Component?.items?.find(item => Neo.grid?.Container && item instanceof Neo.grid.Container) ?? null,
                                          sm           = grid?.view?.selectionModel ?? null,
                                          selectedRows = sm?.selectedRows ? [...sm.selectedRows] : [],
                                          selectedKeys = selectedRows.map(rid => {
                                              const rec = sm?.getRowRecord?.(rid) ?? grid?.store?.getById?.(rid) ?? null;
                                              return rec?.id !== undefined && rec?.id !== null ? String(rec.id) : null;
                                          }).filter(Boolean);
                                    return {selectedRows, selectedKeys};
                                });
                            }
                        }

                        return {...domSel, workerSelection};
                    };

                    const shieldedAction = await readSelectionState();
                    const shieldedRowActivated = Boolean(
                        shieldedAction.rowEvents.length > 0 ||
                        shieldedAction.domSelected ||
                        shieldedAction.domFocused ||
                        (shieldedAction.workerSelection?.selectedRows?.length ?? 0) > 0
                    );

                    // Remove transparent shield cleanly, reset captured events, and tap the exact same coordinates
                    await page.evaluate(() => {
                        document.getElementById('__neo-test-transparent-shield')?.remove();
                        if (window.__shieldTestState) {
                            window.__shieldTestState.rowEvents = [];
                        }
                    });

                    await page.touchscreen.tap(tapPoint.x, tapPoint.y);
                    await page.waitForTimeout(250);

                    const unshieldedAction = await readSelectionState();

                    // Clean up passive click listener
                    await page.evaluate(() => {
                        window.__shieldTestState?.cleanupDoc?.();
                        delete window.__shieldTestState;
                    });

                    let selectionSupported = false,
                        selectionChanged   = false,
                        selectedSourceKey  = null;

                    if (arm === 'neo') {
                        selectionSupported = true;
                        selectionChanged   = unshieldedAction.domSelected &&
                            (unshieldedAction.workerSelection?.selectedRows ?? []).includes(sourceRecord.recordId);
                        selectedSourceKey  = unshieldedAction.workerSelection?.selectedKeys?.[0] ?? null;
                    } else {
                        // React AG Grid v36 as served passes enableClickSelection outside rowSelection; report real behavior honestly
                        selectionSupported = unshieldedAction.domSelected;
                        selectionChanged   = unshieldedAction.domSelected;
                        selectedSourceKey  = selectionChanged ? sourceRecord.key : null;
                    }

                    controls.transparentInputShield = {
                        viewport    : v360,
                        hasTouch    : true,
                        tapPoint,
                        sourceRecord,
                        shielded    : {
                            // Readability and actionability are strictly separate signals
                            readability : {
                                readable         : shReadEval.readable,
                                exactMatchToBase : shReadEval.cellComparison.exactMatch,
                                cellMismatchRatio: shReadEval.cellComparison.mismatchRatio,
                                evidencePaths    : {baseline: basePaths, shielded: shieldedPaths}
                            },
                            actionability: {
                                shieldInterceptedTap: shieldedAction.shieldHits >= 1,
                                shieldHits          : shieldedAction.shieldHits,
                                rowEventReceived    : shieldedAction.rowEvents.length > 0,
                                intendedRowActivated: shieldedRowActivated,
                                selectionChanged    : shieldedAction.domSelected,
                                workerSelectedRows  : shieldedAction.workerSelection?.selectedRows ?? null
                            }
                        },
                        unshielded  : {
                            readability : {
                                readable     : unshieldedReadEval.readable,
                                reasons      : unshieldedReadEval.reasons,
                                evidencePaths: basePaths
                            },
                            actionability: {
                                rowEventReceived  : unshieldedAction.rowEvents.length > 0,
                                eventSourceKey    : unshieldedAction.rowEvents[0]?.sourceKey ?? null,
                                eventRowIndex     : unshieldedAction.rowEvents[0]?.rowIndex ?? null,
                                rowFocusActivated : unshieldedAction.domFocused,
                                selectionSupported,
                                selectionChanged,
                                selectedSourceKey,
                                ariaSelected      : unshieldedAction.ariaSelected,
                                workerSelectedRows: unshieldedAction.workerSelection?.selectedRows ?? null,
                                note              : arm === 'react' && !selectionSupported
                                    ? 'AG Grid v36 app as served configures enableClickSelection outside rowSelection; tap reaches row 0 (verified source key + row focus) without toggling aria-selected.'
                                    : null
                            }
                        }
                    };

                    expect.soft(unshieldedReadEval.readable, `${arm} unshielded baseline crop must be readable`).toBe(true);
                    expect.soft(shReadEval.readable, `${arm} name crop must remain readable beneath transparent input shield`).toBe(true);
                    expect.soft(shReadEval.cellComparison.exactMatch, `${arm} transparent shield crop must be byte-identical to unshielded crop`).toBe(true);
                    expect.soft(shieldedAction.shieldHits, `${arm} transparent shield must intercept the browser tap`).toBeGreaterThanOrEqual(1);
                    expect.soft(shieldedAction.rowEvents.length, `${arm} intended row must NOT receive the shielded tap`).toBe(0);
                    expect.soft(shieldedRowActivated, `${arm} intended row must NOT activate under transparent shield`).toBe(false);
                    expect.soft(shieldedAction.domSelected, `${arm} row must NOT become selected under transparent shield`).toBe(false);
                    if (arm === 'neo') {
                        expect.soft(shieldedAction.workerSelection?.selectedRows ?? []).toEqual([]);
                    }
                    expect.soft(unshieldedAction.rowEvents.length, `${arm} unshielded tap must reach row 0`).toBeGreaterThanOrEqual(1);
                    expect.soft(unshieldedAction.rowEvents[0]?.sourceKey, `${arm} unshielded tap event source key must match first record`).toBe(sourceRecord.key);
                    if (arm === 'neo') {
                        expect.soft(selectionChanged, 'Neo unshielded tap must select row 0 in native SelectionModel and DOM').toBe(true);
                        expect.soft(selectedSourceKey, 'Neo selected Store record key must match row 0 source key').toBe(sourceRecord.key);
                    } else {
                        expect.soft(unshieldedAction.domFocused || unshieldedAction.rowEvents.length > 0, 'React unshielded tap must activate/focus row 0').toBe(true);
                    }
                } finally {
                    await shieldSession.close();
                }
            }
        } finally {
            /* ---------------- 3. Persist structured arm output even when checks fail ---------------- */
            const armReport = {
                schema           : REPORT_SCHEMA,
                kind             : 'arm-run',
                arm,
                pair,
                armOrder,
                recordedWidths   : viewports.map(v => v.label),
                deviceScaleFactor,
                prodUrl,
                project          : testInfo.project.name,
                caveats          : METHODOLOGY_CAVEATS,
                attempts,
                controls
            };

            fs.writeFileSync(armOutFile, JSON.stringify(armReport, null, 2) + '\n');

            testInfo.annotations.push({
                type       : 'firstReadableNarrow',
                description: JSON.stringify({
                    file     : path.relative(process.cwd(), armOutFile),
                    arm,
                    pair,
                    widths   : viewports.map(v => v.label),
                    summaries: attempts.map(a => ({
                        tag                : a.attemptTag,
                        width              : a.viewport?.label ?? null,
                        captureMode        : a.captureMode,
                        sourceKey          : a.sourceRecord?.key ?? null,
                        firstname          : a.sourceRecord?.firstname ?? null,
                        fcpMs              : a.observations?.fcpMs ?? null,
                        firstDomRowMs      : a.observations?.firstDomRowMs ?? null,
                        firstReadableFrame : a.observations?.firstReadableFrameMs ?? null,
                        uncertaintyInterval: a.observations?.uncertaintyIntervalMs ?? null
                    }))
                })
            });

            for (const a of attempts) {
                const bracket = a.observations?.uncertaintyIntervalMs
                    ? `[${a.observations.uncertaintyIntervalMs.lowerMs}, ${a.observations.uncertaintyIntervalMs.upperMs}] ms`
                    : 'n/a';
                console.log(
                    `[FirstReadable] p${pair} ${arm.padEnd(5)} ${String(a.viewport?.label ?? 'unknown').padEnd(8)} ${String(a.captureMode ?? 'unknown').padEnd(14)} ` +
                    `key=${a.sourceRecord?.key ?? null} name=${String(a.sourceRecord?.firstname ?? null).padEnd(12)} ` +
                    `FCP=${a.observations?.fcpMs ?? null}ms DOM=${a.observations?.firstDomRowMs ?? null}ms ` +
                    `Frame=${a.observations?.firstReadableFrameMs !== null && a.observations?.firstReadableFrameMs !== undefined ? `${a.observations.firstReadableFrameMs}ms` : 'off'} bracket=${bracket}`
                );
            }
        }
    });
});
