import {AllCommunityModule} from 'ag-grid-community';
import {memo, useEffect, useRef, useState, version as reactVersion} from 'react';
import {getDatasetContractSummary} from '../../../shared/canvasGrid/dataset.mjs';
import {SCENE_CONTRACT, createSceneState, drawDeterministicScene} from '../../../shared/canvasGrid/sceneRenderer.mjs';
import {createRendererTelemetry} from '../../../shared/canvasGrid/telemetry.mjs';

const SceneCanvas = memo(function SceneCanvas() {
    const canvasRef         = useRef(null);
    const stateRef          = useRef(null);
    const frozenRef         = useRef(false);
    const [drawn, setDrawn] = useState(false);

    useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) return undefined;

        const dpr = Math.min(2, window.devicePixelRatio || 1);
        canvas.width  = Math.round(SCENE_CONTRACT.width * dpr);
        canvas.height = Math.round(SCENE_CONTRACT.height * dpr);

        const ctx = canvas.getContext('2d');
        if (!ctx) return undefined;

        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

        const sceneState = createSceneState();
        const telemetry  = createRendererTelemetry('main-thread');
        stateRef.current = sceneState;

        let active      = true;
        let rafId       = 0;
        let markedDrawn = false;

        window.__canvasBenchmark = {
            getContract() {
                return Promise.resolve({
                    arm     : 'react-main-thread-canvas-ag-grid',
                    label   : 'React main-thread Canvas + AG Grid',
                    thread  : 'main-thread',
                    versions: {
                        react              : reactVersion,
                        'ag-grid-community': AllCommunityModule.version || null
                    },
                    dataset : getDatasetContractSummary(),
                    scene   : SCENE_CONTRACT
                });
            },
            getTelemetry() {
                return Promise.resolve(telemetry.snapshot());
            },
            resetTelemetry() {
                telemetry.reset();
                return Promise.resolve(telemetry.snapshot());
            },
            setFrozen({frozen} = {}) {
                frozenRef.current = Boolean(frozen);
                telemetry.setFrozen(frozenRef.current);
                return Promise.resolve({frozen: frozenRef.current});
            }
        };

        const tick = (rafTimestamp) => {
            if (!active) return;

            telemetry.recordRaf(rafTimestamp);

            if (!frozenRef.current) {
                const drawStart = performance.now();
                const outcome   = drawDeterministicScene(ctx, sceneState, {
                    width       : SCENE_CONTRACT.width,
                    height      : SCENE_CONTRACT.height,
                    advancePhase: true,
                    label       : 'React Main-Thread Canvas'
                });
                const completedAt = performance.now();
                telemetry.recordDraw({
                    drawDurationMs: completedAt - drawStart,
                    frameIndex    : outcome.frameIndex,
                    phase         : outcome.phase,
                    phaseAdvanced : outcome.phaseAdvanced,
                    completedAt
                });

                if (!markedDrawn) {
                    markedDrawn = true;
                    setDrawn(true);
                }
            }

            rafId = requestAnimationFrame(tick);
        };

        rafId = requestAnimationFrame(tick);

        return () => {
            active = false;
            cancelAnimationFrame(rafId);
            delete window.__canvasBenchmark;
        };
    }, []);

    return (
        <div className="cg-canvas-pane">
            <canvas
                ref={canvasRef}
                className="cg-canvas-surface"
                data-benchmark-canvas="true"
                data-drawn={drawn ? 'true' : undefined}
                width={SCENE_CONTRACT.width}
                height={SCENE_CONTRACT.height}
            />
            <div className="cg-canvas-caption">
                <span>Main-thread Canvas2D (rAF)</span>
                <span>{SCENE_CONTRACT.width}×{SCENE_CONTRACT.height} · {SCENE_CONTRACT.particleCount} particles · {SCENE_CONTRACT.waveSeries} waves</span>
            </div>
        </div>
    );
});

export default SceneCanvas;
