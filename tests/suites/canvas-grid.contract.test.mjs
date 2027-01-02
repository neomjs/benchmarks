import assert          from 'node:assert/strict';
import fs              from 'node:fs';
import path            from 'node:path';
import {describe, it}  from 'node:test';
import {fileURLToPath} from 'node:url';

import {
    COLUMNS,
    DATASET_CONTRACT,
    generateDataset,
    getDatasetContractSummary,
    getExpectedFilterResult,
    getRow
} from '../../apps/suites/shared/canvasGrid/dataset.mjs';
import {
    createSceneState,
    drawDeterministicScene,
    SCENE_CONTRACT
} from '../../apps/suites/shared/canvasGrid/sceneRenderer.mjs';
import {createRendererTelemetry} from '../../apps/suites/shared/canvasGrid/telemetry.mjs';
import {discoverSuiteInputs}     from '../../apps/suites/react/vite.config.mjs';

/**
 * @module tests/suites/canvas-grid.contract.test
 * @summary Fast Node native contract tests verifying the shared deterministic dataset, Canvas2D scene renderer,
 * telemetry accumulator, and multi-app Neo/React shared-floor workspace wiring for the canvas-grid suite.
 */

const __filename = fileURLToPath(import.meta.url);
const repoRoot   = path.resolve(path.dirname(__filename), '../..');

/**
 * @summary Minimal stub implementing the Canvas2D drawing methods exercised by `drawDeterministicScene`.
 * @returns {{ctx: Object, ops: Object}}
 */
function createMockCanvas2dContext() {
    const ops = {fillRect: 0, stroke: 0, fillText: 0, arc: 0};
    const ctx = {
        fillStyle   : '',
        strokeStyle : '',
        lineWidth   : 1,
        font        : '',
        textAlign   : 'left',
        textBaseline: 'alphabetic',
        fillRect()  { ops.fillRect++; },
        strokeRect(){ ops.stroke++; },
        beginPath() {},
        moveTo()    {},
        lineTo()    {},
        stroke()    { ops.stroke++; },
        arc()       { ops.arc++; },
        fill()      {},
        fillText()  { ops.fillText++; }
    };
    return {ctx, ops};
}

describe('canvas-grid shared dataset contract', () => {
    it('generates deterministic 100,000-row x 17-column records and stable filter targets', () => {
        assert.equal(DATASET_CONTRACT.rowCount, 100000);
        assert.equal(DATASET_CONTRACT.columnCount, 17);
        assert.equal(DATASET_CONTRACT.rowHeight, 32);
        assert.equal(COLUMNS.length, 17);

        const row0A = getRow(0);
        const row0B = getRow(0);
        assert.deepEqual(row0A, row0B);
        assert.equal(row0A.id, 1);

        const sample = generateDataset(10);
        assert.equal(sample.length, 10);
        assert.deepEqual(sample[0], row0A);
        assert.deepEqual(sample[9], getRow(9));

        const summary = getDatasetContractSummary();
        assert.equal(summary.columnFields.length, 17);
        assert.deepEqual(summary.anchors.first, getRow(0));
        assert.deepEqual(summary.anchors.last, getRow(99999));

        for (const query of DATASET_CONTRACT.filterTargets) {
            const expected = getExpectedFilterResult(query);
            assert.ok(expected.count > 500, `filter target "${query}" must have > 500 matching rows`);
            assert.ok(expected.firstMatch.firstname.toLowerCase().includes(query.toLowerCase()));
            assert.ok(expected.matchAt500.firstname.toLowerCase().includes(query.toLowerCase()));
        }
    });
});

describe('canvas-grid shared scene renderer and telemetry', () => {
    it('advances deterministic phase/frame state cleanly and supports frozen phase checks', () => {
        const stateA = createSceneState();
        const stateB = createSceneState();
        const mockA  = createMockCanvas2dContext();
        const mockB  = createMockCanvas2dContext();

        const outA1 = drawDeterministicScene(mockA.ctx, stateA, {label: 'Arm A'});
        const outB1 = drawDeterministicScene(mockB.ctx, stateB, {label: 'Arm B'});
        assert.deepEqual(outA1, outB1);
        assert.equal(outA1.frameIndex, 1);
        assert.equal(outA1.phase, SCENE_CONTRACT.phaseStep);
        assert.equal(outA1.phaseAdvanced, true);
        assert.equal(mockA.ops.fillRect, mockB.ops.fillRect);
        assert.ok(mockA.ops.fillRect >= SCENE_CONTRACT.particleCount);

        const frozenOut = drawDeterministicScene(mockA.ctx, stateA, {advancePhase: false});
        assert.equal(frozenOut.frameIndex, 1);
        assert.equal(frozenOut.phaseAdvanced, false);
    });

    it('meters rAF callbacks, draw submissions, dropped frames, and intervals via shared stats', () => {
        const telemetry = createRendererTelemetry('canvas-worker');
        telemetry.reset();

        const rafStamps = [100, 116.7, 133.4, 175.0, 191.7];
        for (let i = 0; i < rafStamps.length; i++) {
            telemetry.recordRaf(rafStamps[i]);
            telemetry.recordDraw({
                drawDurationMs: 4.5 + i,
                frameIndex    : i + 1,
                phase         : (i + 1) * SCENE_CONTRACT.phaseStep,
                phaseAdvanced : true,
                completedAt   : rafStamps[i] + 5
            });
        }

        const snap = telemetry.snapshot();
        assert.equal(snap.thread, 'canvas-worker');
        assert.equal(snap.frozen, false);
        assert.equal(snap.rafCount, 5);
        assert.equal(snap.drawCount, 5);
        assert.equal(snap.phaseAdvanceCount, 5);
        assert.equal(snap.droppedRafFrames, 1);
        assert.equal(snap.droppedDrawFrames, 1);
        assert.equal(snap.drawIntervalMs.count, 4);
        assert.equal(snap.drawIntervalMs.max, 41.6);

        telemetry.setFrozen(true);
        assert.equal(telemetry.snapshot().frozen, true);
    });
});

describe('canvas-grid shared workspace wiring', () => {
    it('registers CanvasGrid in apps/suites/neo and discovers apps/suites/react/apps/canvasGrid', () => {
        const myApps = JSON.parse(fs.readFileSync(
            path.join(repoRoot, 'apps/suites/neo/buildScripts/myApps.json'),
            'utf8'
        ));
        assert.ok(myApps.apps.includes('CanvasGrid'), 'myApps.json must register CanvasGrid');

        const neoConfig = JSON.parse(fs.readFileSync(
            path.join(repoRoot, 'apps/suites/neo/apps/canvasGrid/neo-config.json'),
            'utf8'
        ));
        assert.equal(neoConfig.appPath, '../../apps/canvasGrid/app.mjs');
        assert.equal(neoConfig.useCanvasWorker, true);

        const discovered = discoverSuiteInputs();
        assert.equal(
            discovered.canvasGrid,
            path.join(repoRoot, 'apps/suites/react/apps/canvasGrid/index.html')
        );
    });
});
