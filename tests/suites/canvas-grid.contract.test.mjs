import assert          from 'node:assert/strict';
import fs              from 'node:fs';
import fsp             from 'node:fs/promises';
import os              from 'node:os';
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
import {
    collectFrameworkVersions,
    collectHostMetadata,
    writeReceipt
} from '../utils/receipt-writer.mjs';
import {pairedComparisonSummary} from '../utils/stats.mjs';
import {
    buildCanvasGridReceipt,
    CANVAS_GRID_PUBLICATION_POLICY,
    checkCanvasGridQuietHost,
    resolveCanvasGridRunConfig
} from './canvas-grid-receipt.mjs';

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

/**
 * @summary Builds synthetic complete paired metrics for a given pair count so receipt publication checks
 * can be exercised deterministically without launching a browser.
 * @param {Number} pairs
 * @returns {Object[]}
 */
function createSyntheticCanvasGridMetrics(pairs) {
    const fpsPairs = Array.from({length: pairs}, (_, idx) => ({
        neo  : 59.5 - idx * 0.1,
        react: 41.0 - idx * 0.2
    }));
    const scrollPairs = Array.from({length: pairs}, (_, idx) => ({
        neo  : 310 + idx * 5,
        react: 520 + idx * 8
    }));

    return [
        pairedComparisonSummary(fpsPairs, {
            plannedPairs : pairs,
            lowerIsBetter: false,
            unit         : 'fps',
            label        : 'Canvas draw FPS'
        }),
        pairedComparisonSummary(scrollPairs, {
            plannedPairs : pairs,
            lowerIsBetter: true,
            unit         : 'ms',
            label        : 'Grid scroll TVS total'
        })
    ];
}

/**
 * @summary Executes the canvas-grid receipt pipeline (`resolveCanvasGridRunConfig` -> `checkCanvasGridQuietHost`
 * -> `buildCanvasGridReceipt` -> `writeReceipt`) inside a temporary directory and returns both the parsed JSON
 * receipt and the rendered Markdown text written to disk.
 * @param {Object} options
 * @param {Object} options.env
 * @param {Number[]} options.loadBefore
 * @param {Number[]} [options.loadAfter=options.loadBefore]
 * @returns {Promise<{runConfig: Object, quietCheck: Object, json: Object, markdown: String}>}
 */
async function runCanvasGridReceiptPipeline({env, loadBefore, loadAfter = loadBefore}) {
    const runConfig  = resolveCanvasGridRunConfig(env);
    const quietCheck = checkCanvasGridQuietHost({runConfig, loadavg: loadBefore});
    const versions   = collectFrameworkVersions();
    const host       = collectHostMetadata({
        browser   : 'Chromium Headless Shell 145.0.0.0',
        loadBefore,
        loadAfter,
        cwd       : repoRoot
    });
    const receipt = buildCanvasGridReceipt({
        pairs           : runConfig.pairs,
        warmup          : runConfig.warmup,
        parity          : {neoRowHeightPx: 32, reactRowHeightPx: 32, neoVisibleRows: 20, reactVisibleRows: 20},
        metrics         : createSyntheticCanvasGridMetrics(runConfig.pairs),
        host,
        quietCheck,
        versions,
        observedVersions: {
            neo  : {'neo.mjs': versions.neo['neo.mjs']},
            react: {
                react              : versions.react.react,
                'ag-grid-community': versions.react['ag-grid-community']
            }
        }
    });

    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'neo-canvas-grid-receipt-'));
    try {
        const {jsonPath, mdPath} = writeReceipt(dir, receipt, {basename: 'canvas-grid-receipt'});
        const json     = JSON.parse(await fsp.readFile(jsonPath, 'utf8'));
        const markdown = await fsp.readFile(mdPath, 'utf8');
        return {runConfig, quietCheck, json, markdown};
    } finally {
        await fsp.rm(dir, {recursive: true, force: true});
    }
}

describe('canvas-grid publication conditions (JSON + Markdown receipts)', () => {
    it('defines fixed publication conditions (5 pairs, warm-up enabled, maxLoad 4) and parses env overrides', () => {
        assert.deepEqual(CANVAS_GRID_PUBLICATION_POLICY, {
            minPairs     : 5,
            requireWarmup: true,
            maxLoad      : 4
        });

        assert.deepEqual(resolveCanvasGridRunConfig({}), {
            pairs        : 5,
            warmup       : true,
            maxLoad      : 4,
            allowBusyHost: false
        });

        assert.deepEqual(resolveCanvasGridRunConfig({
            CANVAS_GRID_PAIRS          : '1',
            CANVAS_GRID_WARMUP         : '0',
            CANVAS_GRID_MAX_LOAD       : '10',
            CANVAS_GRID_ALLOW_BUSY_HOST: '1'
        }), {
            pairs        : 1,
            warmup       : false,
            maxLoad      : 10,
            allowBusyHost: true
        });
    });

    it('certifies the quiet, warmed 5-pair positive control (pairs=5, warmup=true, load=1, limit=4) in JSON and Markdown', async () => {
        const {json, markdown} = await runCanvasGridReceiptPipeline({
            env       : {CANVAS_GRID_PAIRS: '5', CANVAS_GRID_WARMUP: '1', CANVAS_GRID_MAX_LOAD: '4'},
            loadBefore: [1.0, 1.0, 1.0],
            loadAfter : [1.0, 1.0, 1.0]
        });

        assert.equal(json.publishable, true);
        assert.deepEqual(json.floorFailures, []);
        assert.deepEqual(json.publicationPolicy, CANVAS_GRID_PUBLICATION_POLICY);
        assert.doesNotMatch(markdown, /NON-PUBLISHABLE/);
        assert.match(markdown, /- \*\*Publishable:\*\* yes/);
        assert.match(markdown, /- \*\*Publication policy:\*\* minPairs=5, requireWarmup=true, maxLoad=4/);
    });

    it('keeps exploratory 1-pair runs usable while withholding publication in JSON and Markdown (pairs=1, warmup=true, load=1, limit=4)', async () => {
        const {json, markdown} = await runCanvasGridReceiptPipeline({
            env       : {CANVAS_GRID_PAIRS: '1', CANVAS_GRID_WARMUP: '1', CANVAS_GRID_MAX_LOAD: '4'},
            loadBefore: [1.0, 1.0, 1.0],
            loadAfter : [1.0, 1.0, 1.0]
        });

        assert.equal(json.pairs, 1);
        assert.equal(json.publishable, false);
        assert.ok(json.floorFailures.some(reason => /pairs=1 < minPairs=5/.test(reason)));
        assert.match(markdown, /> \*\*NON-PUBLISHABLE\*\*/);
        assert.match(markdown, /pairs=1 < minPairs=5/);
        assert.match(markdown, /- \*\*Publishable:\*\* no \(.*pairs=1 < minPairs=5/);
    });

    it('keeps no-warmup runs usable while withholding publication in JSON and Markdown (pairs=5, warmup=false, load=1, limit=4)', async () => {
        const {json, markdown} = await runCanvasGridReceiptPipeline({
            env       : {CANVAS_GRID_PAIRS: '5', CANVAS_GRID_WARMUP: '0', CANVAS_GRID_MAX_LOAD: '4'},
            loadBefore: [1.0, 1.0, 1.0],
            loadAfter : [1.0, 1.0, 1.0]
        });

        assert.equal(json.warmup, false);
        assert.equal(json.publishable, false);
        assert.ok(json.floorFailures.some(reason => /warm-up disabled/i.test(reason)));
        assert.match(markdown, /> \*\*NON-PUBLISHABLE\*\*/);
        assert.match(markdown, /warm-up disabled/i);
        assert.match(markdown, /- \*\*Publishable:\*\* no \(.*warm-up disabled/i);
    });

    it('withholds publication on load 8 with limit 4 (refuses by default; exploratory allowBusyHost marks JSON and Markdown non-publishable)', async () => {
        const strictConfig = resolveCanvasGridRunConfig({
            CANVAS_GRID_PAIRS   : '5',
            CANVAS_GRID_WARMUP  : '1',
            CANVAS_GRID_MAX_LOAD: '4'
        });
        assert.throws(
            () => checkCanvasGridQuietHost({runConfig: strictConfig, loadavg: [8.0, 7.0, 6.0]}),
            /maxLoad=4/
        );

        const {json, markdown} = await runCanvasGridReceiptPipeline({
            env       : {
                CANVAS_GRID_PAIRS          : '5',
                CANVAS_GRID_WARMUP         : '1',
                CANVAS_GRID_MAX_LOAD       : '4',
                CANVAS_GRID_ALLOW_BUSY_HOST: '1'
            },
            loadBefore: [8.0, 7.0, 6.0],
            loadAfter : [8.0, 7.0, 6.0]
        });

        assert.equal(json.publishable, false);
        assert.ok(json.floorFailures.some(reason => /host busy before run.*8\.00.*maxLoad=4/.test(reason)));
        assert.ok(json.floorFailures.some(reason => /host busy after run.*8\.00.*maxLoad=4/.test(reason)));
        assert.match(markdown, /> \*\*NON-PUBLISHABLE\*\*/);
        assert.match(markdown, /host busy before run.*8\.00.*maxLoad=4/);
        assert.match(markdown, /- \*\*Publishable:\*\* no \(.*maxLoad=4/);
    });

    it('keeps raised-limit exploratory runs usable while withholding publication for load 8 with limit 10 in JSON and Markdown', async () => {
        const {quietCheck, json, markdown} = await runCanvasGridReceiptPipeline({
            env       : {CANVAS_GRID_PAIRS: '5', CANVAS_GRID_WARMUP: '1', CANVAS_GRID_MAX_LOAD: '10'},
            loadBefore: [8.0, 7.0, 6.0],
            loadAfter : [8.0, 7.0, 6.0]
        });

        // Pre-run guard accepted the exploratory run without CANVAS_GRID_ALLOW_BUSY_HOST
        assert.equal(quietCheck.maxLoad, 10);
        assert.equal(quietCheck.quiet, true);

        // Publication gate still enforces fixed protocol ceiling maxLoad=4
        assert.equal(json.publishable, false);
        assert.ok(json.floorFailures.some(reason => /host busy before run.*8\.00.*publication maxLoad=4 \(requested maxLoad=10\)/.test(reason)));
        assert.ok(json.floorFailures.some(reason => /host busy after run.*8\.00.*publication maxLoad=4 \(requested maxLoad=10\)/.test(reason)));
        assert.match(markdown, /> \*\*NON-PUBLISHABLE\*\*/);
        assert.match(markdown, /publication maxLoad=4 \(requested maxLoad=10\)/);
        assert.match(markdown, /- \*\*Publishable:\*\* no \(.*publication maxLoad=4 \(requested maxLoad=10\)/);
    });

    it('preserves stricter host limits (pairs=5, warmup=true, load=3, limit=2) in pre-run refusal, JSON, and Markdown', async () => {
        const strictConfig = resolveCanvasGridRunConfig({
            CANVAS_GRID_PAIRS   : '5',
            CANVAS_GRID_WARMUP  : '1',
            CANVAS_GRID_MAX_LOAD: '2'
        });
        assert.throws(
            () => checkCanvasGridQuietHost({runConfig: strictConfig, loadavg: [3.0, 2.5, 2.0]}),
            /maxLoad=2/
        );

        // Exploratory allowBusyHost under stricter limit=2 still withholds publication
        const preRunBusy = await runCanvasGridReceiptPipeline({
            env       : {
                CANVAS_GRID_PAIRS          : '5',
                CANVAS_GRID_WARMUP         : '1',
                CANVAS_GRID_MAX_LOAD       : '2',
                CANVAS_GRID_ALLOW_BUSY_HOST: '1'
            },
            loadBefore: [3.0, 2.5, 2.0],
            loadAfter : [3.0, 2.5, 2.0]
        });

        assert.equal(preRunBusy.json.publishable, false);
        assert.ok(preRunBusy.json.floorFailures.some(reason => /host busy before run.*3\.00.*maxLoad=2/.test(reason)));
        assert.ok(preRunBusy.json.floorFailures.some(reason => /host busy after run.*3\.00.*maxLoad=2/.test(reason)));
        assert.match(preRunBusy.markdown, /> \*\*NON-PUBLISHABLE\*\*/);
        assert.match(preRunBusy.markdown, /maxLoad=2/);
        assert.match(preRunBusy.markdown, /- \*\*Publishable:\*\* no \(.*maxLoad=2/);

        // Quiet start (load=1 <= 2) followed by post-run spike (load=3 > 2, even though 3 <= 4) still withholds publication
        const postRunSpike = await runCanvasGridReceiptPipeline({
            env       : {CANVAS_GRID_PAIRS: '5', CANVAS_GRID_WARMUP: '1', CANVAS_GRID_MAX_LOAD: '2'},
            loadBefore: [1.0, 1.0, 1.0],
            loadAfter : [3.0, 2.5, 2.0]
        });

        assert.equal(postRunSpike.json.publishable, false);
        assert.ok(postRunSpike.json.floorFailures.some(reason => /host busy after run.*3\.00.*maxLoad=2/.test(reason)));
        assert.match(postRunSpike.markdown, /> \*\*NON-PUBLISHABLE\*\*/);
        assert.match(postRunSpike.markdown, /host busy after run.*3\.00.*maxLoad=2/);
    });
});
