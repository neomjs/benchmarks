import {describe, it} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    analyzeCropContrast,
    buildFailedAttemptRecord,
    calibrateMonotonicOrigin,
    compareCrops,
    cropRgba,
    decodePng,
    encodePng,
    evaluateArmComparisonVerdict,
    evaluateReadabilityCandidate,
    findFirstReadableFrame,
    parseViewportSpec,
    upscaleNearestRgba,
    validateProductionBuild
} from '../tests/utils/first-readable-row-helpers.mjs';
import {prepareArmOutputFile} from './run-first-readable-narrow.mjs';

/**
 * @summary Renders a deterministic synthetic dark-theme cell image with crisp glyph-like pixel strokes for a label.
 * @param {number} width
 * @param {number} height
 * @param {Object} [options]
 * @returns {{width: number, height: number, rgba: Buffer}}
 */
function makeSyntheticImage(width, height, {
    bgRgb = [30, 32, 36],
    fgRgb = [235, 238, 242],
    glyphRect = null,
    glyphSeed = 1,
    overlayRects = []
} = {}) {
    const rgba = Buffer.alloc(width * height * 4);
    for (let i = 0; i < rgba.length; i += 4) {
        rgba[i]     = bgRgb[0];
        rgba[i + 1] = bgRgb[1];
        rgba[i + 2] = bgRgb[2];
        rgba[i + 3] = 255;
    }

    if (glyphRect) {
        for (let y = glyphRect.top; y < glyphRect.bottom; y++) {
            for (let x = glyphRect.left; x < glyphRect.right; x++) {
                // Deterministic stroke pattern across left, center, and right thirds of glyphRect
                const relX = x - glyphRect.left,
                      relY = y - glyphRect.top,
                      ink  = ((relX + glyphSeed * 3) % 4 < 2) && (relY >= 2 && relY < (glyphRect.bottom - glyphRect.top - 2));
                if (ink && x >= 0 && x < width && y >= 0 && y < height) {
                    const idx = (y * width + x) * 4;
                    rgba[idx]     = fgRgb[0];
                    rgba[idx + 1] = fgRgb[1];
                    rgba[idx + 2] = fgRgb[2];
                }
            }
        }
    }

    for (const overlay of overlayRects) {
        const [r, g, b] = overlay.rgb;
        for (let y = Math.max(0, overlay.top); y < Math.min(height, overlay.bottom); y++) {
            for (let x = Math.max(0, overlay.left); x < Math.min(width, overlay.right); x++) {
                const idx = (y * width + x) * 4;
                rgba[idx]     = r;
                rgba[idx + 1] = g;
                rgba[idx + 2] = b;
            }
        }
    }

    return {width, height, rgba};
}

describe('first-readable-row-helpers', () => {
    it('round-trips RGBA PNG encode/decode and nearest-neighbor upscale losslessly', () => {
        const img     = makeSyntheticImage(80, 32, {glyphRect: {left: 10, top: 8, right: 64, bottom: 24}, glyphSeed: 2}),
              encoded = encodePng(img),
              decoded = decodePng(encoded);

        assert.equal(decoded.width, 80);
        assert.equal(decoded.height, 32);
        assert.equal(Buffer.compare(decoded.rgba, img.rgba), 0);

        const upscaled = upscaleNearestRgba(img, 2);
        assert.equal(upscaled.width, 160);
        assert.equal(upscaled.height, 64);
        assert.equal(upscaled.rgba[0], img.rgba[0]);
    });

    it('rejects wrong name, empty content, hidden tab, wrong build, opaque panel, and partial cover leaving text center exposed', () => {
        const viewport   = {left: 0, top: 0, right: 360, bottom: 800, width: 360, height: 800},
              cellRect   = {left: 60, top: 30, right: 210, bottom: 62, width: 150, height: 32},
              textRect   = {left: 70, top: 38, right: 150, bottom: 54, width: 80, height: 16},
              settledImg = makeSyntheticImage(360, 800, {glyphRect: textRect, glyphSeed: 1}),
              refCell    = cropRgba(settledImg, cellRect),
              refText    = cropRgba(settledImg, textRect),
              baseInput  = {
                  buildValid       : true,
                  visibilityValid  : true,
                  expectedRecord   : {key: '1', firstname: 'Amanda'},
                  domObservation   : {text: 'Amanda'},
                  targetBounds     : textRect,
                  viewportBounds   : viewport,
                  candidateCellCrop: refCell,
                  referenceCellCrop: refCell,
                  candidateTextCrop: refText,
                  referenceTextCrop: refText
              };

        // 1. Valid unobscured readable frame passes
        const ok = evaluateReadabilityCandidate(baseInput);
        assert.equal(ok.readable, true);
        assert.deepEqual(ok.reasons, []);
        assert.equal(ok.cellComparison.exactMatch, true);
        assert.ok(ok.candidateInk.inkPixelCount > 100);

        // 2. Wrong name (different glyphs + different DOM text) is rejected
        const wrongGlyphImg = makeSyntheticImage(360, 800, {glyphRect: textRect, glyphSeed: 3});
        const wrongName = evaluateReadabilityCandidate({
            ...baseInput,
            domObservation   : {text: 'Thomas'},
            candidateCellCrop: cropRgba(wrongGlyphImg, cellRect),
            candidateTextCrop: cropRgba(wrongGlyphImg, textRect)
        });
        assert.equal(wrongName.readable, false);
        assert.ok(wrongName.reasons.some(r => r.startsWith('wrong-name:')));
        assert.ok(wrongName.reasons.some(r => r.startsWith('visual-mismatch-or-occluded:')));

        // 3. Empty content (even when candidate === reference blank crop!) is rejected
        const blankImg  = makeSyntheticImage(360, 800),
              blankCell = cropRgba(blankImg, cellRect),
              blankText = cropRgba(blankImg, textRect);
        const emptyContent = evaluateReadabilityCandidate({
            ...baseInput,
            domObservation   : {text: ''},
            candidateCellCrop: blankCell,
            referenceCellCrop: blankCell,
            candidateTextCrop: blankText,
            referenceTextCrop: blankText
        });
        assert.equal(emptyContent.readable, false);
        assert.ok(emptyContent.reasons.some(r => r.startsWith('empty-content:')));
        assert.ok(emptyContent.reasons.some(r => r.startsWith('empty-visual-content:')));
        assert.equal(analyzeCropContrast(blankCell).inkPixelCount, 0);

        // 4. Hidden tab is rejected
        const hiddenTab = evaluateReadabilityCandidate({
            ...baseInput,
            visibilityValid  : false,
            visibilityReasons: ['hidden-tab:visibilityState=hidden']
        });
        assert.equal(hiddenTab.readable, false);
        assert.ok(hiddenTab.reasons.some(r => r.startsWith('hidden-tab')));

        // 5. Wrong build (Neo development & React Vite dev) is rejected
        const neoDevBuild = validateProductionBuild('neo', {
            pathname        : '/apps/bigdata/',
            neoEnvironment  : 'development',
            appWorkerUrl    : 'http://localhost:8080/node_modules/neo.mjs/src/worker/App.mjs',
            engineProvenance: {source: 'npm-package', version: '14.3.0'}
        });
        assert.equal(neoDevBuild.valid, false);
        assert.ok(neoDevBuild.reasons.some(r => r.includes('wrong-build')));

        const reactDevBuild = validateProductionBuild('react', {
            scripts  : ['/@vite/client', '/src/main.jsx'],
            workerUrl: 'http://localhost:5174/src/data.worker.js'
        });
        assert.equal(reactDevBuild.valid, false);
        assert.ok(reactDevBuild.reasons.some(r => r.includes('wrong-build')));

        const wrongBuildRes = evaluateReadabilityCandidate({
            ...baseInput,
            buildValid  : neoDevBuild.valid,
            buildReasons: neoDevBuild.reasons
        });
        assert.equal(wrongBuildRes.readable, false);
        assert.ok(wrongBuildRes.reasons.some(r => r.startsWith('wrong-build:')));

        // 6. Opaque panel covering the cell is rejected even when DOM text matches
        const panelImg = makeSyntheticImage(360, 800, {
            glyphRect   : textRect,
            glyphSeed   : 1,
            overlayRects: [{left: 60, top: 0, right: 360, bottom: 800, rgb: [44, 44, 44]}]
        });
        const panelCheck = evaluateReadabilityCandidate({
            ...baseInput,
            candidateCellCrop: cropRgba(panelImg, cellRect),
            candidateTextCrop: cropRgba(panelImg, textRect)
        });
        assert.equal(panelCheck.readable, false);
        assert.ok(panelCheck.reasons.some(r => r.startsWith('visual-mismatch-or-occluded:')));

        // 7. Partial cover leaving the EXACT text center (x=110, y=46) completely exposed is STILL rejected
        const centerX = Math.floor((textRect.left + textRect.right) / 2), // 110
              centerY = Math.floor((textRect.top + textRect.bottom) / 2); // 46
        const partialCoverImg = makeSyntheticImage(360, 800, {
            glyphRect   : textRect,
            glyphSeed   : 1,
            overlayRects: [{left: textRect.left, top: textRect.top, right: textRect.left + 24, bottom: textRect.bottom, rgb: [200, 40, 40]}]
        });
        // Confirm center pixel itself is byte-identical (naive center hit test would pass)
        const centerIdx = (centerY * 360 + centerX) * 4;
        assert.equal(partialCoverImg.rgba[centerIdx], settledImg.rgba[centerIdx]);
        assert.equal(partialCoverImg.rgba[centerIdx + 1], settledImg.rgba[centerIdx + 1]);
        assert.equal(partialCoverImg.rgba[centerIdx + 2], settledImg.rgba[centerIdx + 2]);

        const partialCheck = evaluateReadabilityCandidate({
            ...baseInput,
            candidateCellCrop: cropRgba(partialCoverImg, cellRect),
            candidateTextCrop: cropRgba(partialCoverImg, textRect)
        });
        assert.equal(partialCheck.readable, false);
        assert.ok(partialCheck.reasons.some(r => r.startsWith('visual-mismatch-or-occluded:text')));
        // Left third occluded while center & right thirds remain untouched
        assert.ok(partialCheck.textComparison.tileMismatchRatios[0] > 0.5);
        assert.equal(partialCheck.textComparison.tileMismatchRatios[1], 0);
        assert.equal(partialCheck.textComparison.tileMismatchRatios[2], 0);
    });

    it('locates first readable frame, retains preceding nonmatching frame, and flags skipped frames', () => {
        const viewport = {left: 0, top: 0, right: 360, bottom: 800, width: 360, height: 800},
              cellRect = {left: 60, top: 30, right: 210, bottom: 62, width: 150, height: 32},
              textRect = {left: 70, top: 38, right: 150, bottom: 54, width: 80, height: 16},
              blank    = makeSyntheticImage(360, 800),
              ready    = makeSyntheticImage(360, 800, {glyphRect: textRect, glyphSeed: 4}),
              clock    = calibrateMonotonicOrigin([
                  {cdpBeforeMs: 100000.0, cdpAfterMs: 100000.4, pageNowMs: 500.0},
                  {cdpBeforeMs: 100010.0, cdpAfterMs: 100010.2, pageNowMs: 510.0}
              ]);

        assert.equal(clock.clockSource, 'cdp-monotonic-timeticks');
        assert.ok(Math.abs(clock.monotonicOriginMs - 99500.1) < 0.2);

        const found = findFirstReadableFrame({
            frames            : [
                {monotonicTimestampSec: 99.6001, decoded: blank}, // 100 ms
                {monotonicTimestampSec: 99.7801, decoded: blank}, // 280 ms (preceding nonmatching)
                {monotonicTimestampSec: 99.8134, decoded: ready}, // 313.3 ms (first matching)
                {monotonicTimestampSec: 99.8501, decoded: ready}  // 350 ms (settled)
            ],
            settledImage      : ready,
            cellRect,
            textRect,
            viewportBounds    : viewport,
            clockAnchor       : {timeOriginMs: 0, monotonicOriginMs: clock.monotonicOriginMs},
            clockUncertaintyMs: clock.clockUncertaintyMs,
            rafIntervalMs     : 16.67,
            buildValid        : true,
            visibilityValid   : true,
            expectedRecord    : {key: '1', firstname: 'David'},
            domObservation    : {text: 'David'}
        });

        assert.equal(found.readable, true);
        assert.equal(found.skippedFrame, false);
        assert.equal(found.precedingNonmatchIndex, 1);
        assert.equal(found.firstMatchIndex, 2);
        assert.ok(Math.abs(found.precedingNonmatchingMs - 280) < 0.3);
        assert.ok(Math.abs(found.firstReadableFrameMs - 313.3) < 0.3);
        assert.ok(found.uncertaintyIntervalMs.lowerMs < found.precedingNonmatchingMs);
        assert.ok(found.uncertaintyIntervalMs.upperMs > found.firstReadableFrameMs);

        // If the very first frame already matched, preceding nonmatching frame is missing => skippedFrame = true
        const skipped = findFirstReadableFrame({
            frames            : [{monotonicTimestampSec: 99.8134, decoded: ready}],
            settledImage      : ready,
            cellRect,
            textRect,
            viewportBounds    : viewport,
            clockAnchor       : {timeOriginMs: 0, monotonicOriginMs: clock.monotonicOriginMs},
            clockUncertaintyMs: clock.clockUncertaintyMs,
            rafIntervalMs     : 16.67,
            buildValid        : true,
            visibilityValid   : true,
            expectedRecord    : {key: '1', firstname: 'David'},
            domObservation    : {text: 'David'}
        });
        assert.equal(skipped.skippedFrame, true);
        assert.equal(skipped.readable, false);
        assert.ok(skipped.skippedReasons.includes('missing-preceding-nonmatching-frame'));
    });

    it('never awards a winner on skipped frame, unsupported metric, overlapping intervals, or missing planned attempts', () => {
        const fast    = {supported: true, readable: true, skippedFrame: false, firstReadableFrameMs: 220, fcpMs: 120, firstDomRowMs: 200, uncertaintyIntervalMs: {lowerMs: 200, upperMs: 225}};
        const slow    = {supported: true, readable: true, skippedFrame: false, firstReadableFrameMs: 360, fcpMs: 180, firstDomRowMs: 340, uncertaintyIntervalMs: {lowerMs: 340, upperMs: 365}};
        const overlap = {supported: true, readable: true, skippedFrame: false, firstReadableFrameMs: 240, fcpMs: 130, firstDomRowMs: 220, uncertaintyIntervalMs: {lowerMs: 220, upperMs: 245}};

        // Disjoint complete intervals => separated winner
        const separated = evaluateArmComparisonVerdict([fast, fast], [slow, slow], 'neo', 'react', {plannedAttemptsPerArm: 2});
        assert.equal(separated.verdict, 'separated');
        assert.equal(separated.winner, 'neo');
        assert.equal(separated.minGapMs, 115);
        assert.equal(separated.arms.neo.plannedCount, 2);
        assert.equal(separated.arms.react.plannedCount, 2);

        // Overlapping uncertainty intervals => inconclusive, no winner
        const overlapping = evaluateArmComparisonVerdict([fast], [overlap]);
        assert.equal(overlapping.verdict, 'inconclusive');
        assert.equal(overlapping.winner, null);
        assert.ok(overlapping.reasons[0].startsWith('overlapping-uncertainty-intervals:'));

        // Two attempts each, one React attempt with a skipped frame => inconclusive, no winner
        const withSkipped = evaluateArmComparisonVerdict(
            [slow, slow],
            [fast, {...fast, skippedFrame: true}],
            'neo',
            'react',
            {plannedAttemptsPerArm: 2}
        );
        assert.equal(withSkipped.verdict, 'inconclusive');
        assert.equal(withSkipped.winner, null);
        assert.ok(withSkipped.reasons.includes('skipped-frame:react'));

        // One missing attempt (2 Neo vs 1 faster React) => missing-attempts, never awards React a winner
        const oneMissingExplicit = evaluateArmComparisonVerdict(
            [slow, slow],
            [fast],
            'neo',
            'react',
            {plannedAttemptsPerArm: 2}
        );
        assert.equal(oneMissingExplicit.verdict, 'inconclusive');
        assert.equal(oneMissingExplicit.winner, null);
        assert.ok(oneMissingExplicit.reasons.includes('missing-attempts:react'));
        assert.equal(oneMissingExplicit.arms.react.plannedCount, 2);
        assert.equal(oneMissingExplicit.arms.react.count, 1);

        // Unbalanced arms even without explicit plannedAttemptsPerArm still refuse to award a winner
        const oneMissingImplicit = evaluateArmComparisonVerdict([slow, slow], [fast], 'neo', 'react');
        assert.equal(oneMissingImplicit.verdict, 'inconclusive');
        assert.equal(oneMissingImplicit.winner, null);
        assert.ok(oneMissingImplicit.reasons.includes('missing-attempts:react'));

        // Both arms missing their second planned attempt => both flagged as missing-attempts
        const bothMissing = evaluateArmComparisonVerdict([fast], [slow], 'neo', 'react', {plannedAttemptsPerArm: 2});
        assert.equal(bothMissing.verdict, 'inconclusive');
        assert.equal(bothMissing.winner, null);
        assert.ok(bothMissing.reasons.includes('missing-attempts:neo'));
        assert.ok(bothMissing.reasons.includes('missing-attempts:react'));

        // Unsupported metric => inconclusive, no winner
        const unsupported = evaluateArmComparisonVerdict([fast], [{...slow, supported: false}]);
        assert.equal(unsupported.verdict, 'inconclusive');
        assert.equal(unsupported.winner, null);
        assert.ok(unsupported.reasons.includes('unsupported-metric:react'));

        // Preserved failed attempt record keeps verdict inconclusive rather than dropping the failed load
        const failedAttempt = buildFailedAttemptRecord({
            attemptTag       : 'p2-react-360x800-capture-on',
            arm              : 'react',
            pair             : 2,
            armOrder         : 'react,neo',
            widthOrderIndex  : 0,
            captureMode      : 'screencast-png',
            viewport         : parseViewportSpec('360x800'),
            deviceScaleFactor: 1,
            error            : new Error('navigation timeout')
        });
        const preservedFailure = evaluateArmComparisonVerdict(
            [slow, slow],
            [fast, {
                supported            : failedAttempt.readability.supported,
                readable             : failedAttempt.readability.readable,
                skippedFrame         : failedAttempt.readability.skippedFrame,
                firstReadableFrameMs : failedAttempt.observations.firstReadableFrameMs,
                fcpMs                : failedAttempt.observations.fcpMs,
                firstDomRowMs        : failedAttempt.observations.firstDomRowMs,
                uncertaintyIntervalMs: failedAttempt.observations.uncertaintyIntervalMs
            }],
            'neo',
            'react',
            {plannedAttemptsPerArm: 2}
        );
        assert.equal(preservedFailure.verdict, 'inconclusive');
        assert.equal(preservedFailure.winner, null);
        assert.ok(preservedFailure.reasons.includes('skipped-frame:react'));
        assert.ok(preservedFailure.reasons.includes('unsupported-metric:react'));

        assert.throws(
            () => evaluateArmComparisonVerdict([fast], [slow], 'neo', 'react', {plannedAttemptsPerArm: 0}),
            /plannedAttemptsPerArm must be a positive integer/
        );
    });

    it('deletes stale arm report files before starting a run in a reused output directory', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neo-first-readable-stale-'));
        try {
            const stalePath = path.join(tmpDir, 'arm-p1-react.json');
            fs.writeFileSync(stalePath, JSON.stringify({stale: true}));
            assert.equal(fs.existsSync(stalePath), true);

            const preparedPath = prepareArmOutputFile(tmpDir, 1, 'react');
            assert.equal(preparedPath, stalePath);
            assert.equal(fs.existsSync(stalePath), false);

            // Idempotent when no prior arm file exists
            assert.equal(prepareArmOutputFile(tmpDir, 2, 'neo'), path.join(tmpDir, 'arm-p2-neo.json'));
        } finally {
            fs.rmSync(tmpDir, {recursive: true, force: true});
        }
    });

    it('validates viewport specifications and compareCrops dimension safety', () => {
        assert.deepEqual(parseViewportSpec('360x800'), {label: '360x800', width: 360, height: 800});
        assert.throws(() => parseViewportSpec('bad'), /Invalid viewport spec/);
        const mismatch = compareCrops({width: 10, height: 10, rgba: Buffer.alloc(400)}, {width: 12, height: 10, rgba: Buffer.alloc(480)});
        assert.equal(mismatch.dimensionsMatch, false);
        assert.equal(mismatch.exactMatch, false);
    });
});
